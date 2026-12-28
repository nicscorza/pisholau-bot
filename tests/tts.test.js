import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_TTS_CHARS,
  normalizeTtsText,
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

test('synthesizeTtsOgg valida limite, converte para OGG/Opus e respeita idioma pt', async () => {
  assert.equal(normalizeTtsText('  olá   mundo  '), 'olá mundo');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pisholau-tts-unit-'));
  const mp3Path = path.join(directory, 'source.mp3');
  const outputDir = path.join(directory, 'out');
  createTestMp3(mp3Path);
  const mp3Base64 = (await readFile(mp3Path)).toString('base64');
  const calls = [];

  try {
    await assert.rejects(
      synthesizeTtsOgg('a'.repeat(MAX_TTS_CHARS + 1), {
        outputDir,
        fetchAudioBase64: async () => {
          throw new Error('não deveria chamar o TTS acima do limite');
        },
      }),
      (error) => error.code === 'TTS_TEXT_TOO_LONG',
    );

    await mkdir(outputDir, { recursive: true });
    const result = await synthesizeTtsOgg('olá pessoal', {
      outputDir,
      fetchAudioBase64: async (text, options) => {
        calls.push({ text, options });
        return mp3Base64;
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].text, 'olá pessoal');
    assert.equal(calls[0].options.lang, 'pt');
    assert.equal(calls[0].options.slow, false);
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
    assert.match(t.sent.at(-1).text, /!tts <texto>/);
    assert.match(t.sent.at(-1).text, /!falar <texto>/);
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
