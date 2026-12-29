import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_TTS_VOICE,
  MAX_TTS_CHARS,
  TTS_LANG,
  buildEdgeTtsConfig,
  normalizeTtsText,
  resolveTtsVoice,
  synthesizeTtsOgg,
} from '../src/services/tts.js';
import { detectAudioCodec } from '../src/utils/audio.js';
import { createRouter } from '../src/core/router.js';
import { GameManager } from '../src/core/gameManager.js';
import { createDatabase } from '../src/db/database.js';

const GROUP = 'tts-test@g.us';
const SENDER = '5511999999999@s.whatsapp.net';

function createTestMp3(filePath) {
  const result = spawnSync('ffmpeg', [
    '-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.2',
    '-c:a', 'libmp3lame', '-b:a', '64k',
    filePath,
  ]);
  assert.equal(result.status, 0, `ffmpeg falhou: ${result.stderr}`);
}

test('Edge TTS usa voz masculina pt-BR por padrão e aceita TTS_VOICE', () => {
  const originalVoice = process.env.TTS_VOICE;
  try {
    delete process.env.TTS_VOICE;
    assert.equal(DEFAULT_TTS_VOICE, 'pt-BR-AntonioNeural');
    assert.equal(TTS_LANG, 'pt-BR');
    assert.equal(resolveTtsVoice(), 'pt-BR-AntonioNeural');
    const config = buildEdgeTtsConfig({ timeoutMs: 12_345 });
    assert.equal(config.voice, 'pt-BR-AntonioNeural');
    assert.equal(config.lang, 'pt-BR');
    assert.equal(config.saveSubtitles, false);
    assert.equal(config.timeout, 12_345);
    assert.match(config.outputFormat, /^audio\/.*mp3|audio-.*mp3/);

    process.env.TTS_VOICE = 'pt-BR-FranciscaNeural';
    assert.equal(resolveTtsVoice(), 'pt-BR-FranciscaNeural');
    assert.equal(buildEdgeTtsConfig().voice, 'pt-BR-FranciscaNeural');
    assert.equal(resolveTtsVoice('pt-BR-ThalitaNeural'), 'pt-BR-ThalitaNeural');
  } finally {
    if (originalVoice === undefined) delete process.env.TTS_VOICE;
    else process.env.TTS_VOICE = originalVoice;
  }
});

test('synthesizeTtsOgg valida limite, chama Edge TTS e converte para OGG/Opus', async () => {
  assert.equal(normalizeTtsText('  olá   mundo  '), 'olá mundo');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pisholau-tts-unit-'));
  const sourceMp3 = path.join(directory, 'source.mp3');
  const outputDir = path.join(directory, 'out');
  createTestMp3(sourceMp3);
  const mp3Base64 = (await readFile(sourceMp3)).toString('base64');
  const calls = [];

  try {
    await assert.rejects(
      synthesizeTtsOgg('a'.repeat(MAX_TTS_CHARS + 1), {
        outputDir,
        synthesizeAudio: async () => {
          throw new Error('não deveria chamar o TTS acima do limite');
        },
      }),
      (error) => error.code === 'TTS_TEXT_TOO_LONG',
    );
    await assert.rejects(
      synthesizeTtsOgg('   ', { outputDir }),
      (error) => error.code === 'TTS_EMPTY_TEXT',
    );

    await mkdir(outputDir, { recursive: true });
    const result = await synthesizeTtsOgg('olá pessoal', {
      outputDir,
      synthesizeAudio: async (text, outputPath, options) => {
        calls.push({ text, outputPath, options });
        await writeFile(outputPath, Buffer.from(mp3Base64, 'base64'));
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].text, 'olá pessoal');
    assert.equal(calls[0].outputPath, path.join(outputDir, 'tts.mp3'));
    assert.equal(calls[0].options.voice, 'pt-BR-AntonioNeural');
    assert.equal(calls[0].options.lang, 'pt-BR');
    assert.equal(calls[0].options.timeoutMs, 15_000);
    assert.equal(result.mimetype, 'audio/ogg; codecs=opus');
    assert.deepEqual([...result.buffer.subarray(0, 4)], [79, 103, 103, 83]); // OggS
    assert.equal(await detectAudioCodec(result.filePath), 'opus');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function createRouterHarness({ heavyCommandCooldownMs } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pisholau-tts-router-'));
  const autoConfig = path.join(directory, 'auto.json');
  await writeFile(autoConfig, '[]');
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const sent = [];
  const synthCalls = [];
  const router = createRouter({
    games: [],
    gameManager,
    db,
    cooldownMs: 0,
    ...(heavyCommandCooldownMs === undefined ? {} : { heavyCommandCooldownMs }),
    pendingAiMentionsPath: path.join(directory, 'pending.json'),
    autoResponsesPath: autoConfig,
    ttsSynthesize: async (text, { outputDir }) => {
      synthCalls.push({ text, outputDir });
      const buffer = Buffer.from(`OggS-${text}`);
      await writeFile(path.join(outputDir, 'tts.ogg'), buffer);
      return { buffer, mimetype: 'audio/ogg; codecs=opus', filePath: path.join(outputDir, 'tts.ogg') };
    },
  });
  const transport = {
    async sendText(jid, text, mentions = [], quoted = null) {
      sent.push({ type: 'text', jid, text, mentions, quoted });
      return true;
    },
    async sendAudio(jid, audio, options = {}) {
      sent.push({ type: 'audio', jid, audio, options });
      return true;
    },
  };
  let id = 0;
  const handle = (text, overrides = {}) => router.handle({
    transport,
    groupJid: GROUP,
    senderJid: SENDER,
    senderName: 'Ana',
    text,
    key: { id: `tts-${++id}` },
    msg: { key: { id: `tts-msg-${id}` }, message: { conversation: text } },
    isGroup: true,
    ...overrides,
  });
  return {
    sent,
    synthCalls,
    handle,
    async cleanup() {
      gameManager.endAll();
      db.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test('!tts e !falar enviam áudio como nota de voz, aceitam resposta e limpam o temporário', async () => {
  const t = await createRouterHarness();
  try {
    const message = { key: { id: 'tts-original' }, message: { conversation: '!tts olá mundo' } };
    await t.handle('!tts olá mundo', { msg: message });
    assert.equal(t.synthCalls.at(-1).text, 'olá mundo');
    const audioCall = t.sent.at(-1);
    assert.equal(audioCall.type, 'audio');
    assert.equal(audioCall.options.ptt, true);
    assert.equal(audioCall.options.mimetype, 'audio/ogg; codecs=opus');
    assert.equal(audioCall.options.quoted, message);
    assert.equal(audioCall.audio.toString(), 'OggS-olá mundo');
    await assert.rejects(access(t.synthCalls.at(-1).outputDir), { code: 'ENOENT' });

    await t.handle('!falar', { quotedText: 'texto citado na resposta' });
    assert.equal(t.synthCalls.at(-1).text, 'texto citado na resposta');
    assert.equal(t.sent.at(-1).type, 'audio');

    const beforeInvalid = t.synthCalls.length;
    await t.handle(`!tts ${'a'.repeat(MAX_TTS_CHARS + 1)}`);
    assert.equal(t.sent.at(-1).type, 'text');
    assert.match(t.sent.at(-1).text, /muito longo/i);
    assert.equal(t.synthCalls.length, beforeInvalid);

    await t.handle('!tts');
    assert.equal(t.sent.at(-1).type, 'text');
    assert.match(t.sent.at(-1).text, /!tts <texto>/);

    await t.handle('!ajuda');
    assert.equal(t.sent.at(-1).type, 'text');
    assert.match(t.sent.at(-1).text, /!tts — converte texto em áudio\/voz/);
    assert.doesNotMatch(t.sent.at(-1).text, /!falar/);
  } finally {
    await t.cleanup();
  }
});

test('!tts respeita o cooldown de comandos pesados existente', async () => {
  const t = await createRouterHarness({ heavyCommandCooldownMs: 5_000 });
  try {
    await t.handle('!tts primeira vez');
    assert.equal(t.sent.at(-1).type, 'audio');
    assert.equal(t.synthCalls.length, 1);

    await t.handle('!falar segunda vez');
    assert.equal(t.sent.at(-1).type, 'text');
    assert.match(t.sent.at(-1).text, /Calma aí/i);
    assert.equal(t.synthCalls.length, 1);
  } finally {
    await t.cleanup();
  }
});
