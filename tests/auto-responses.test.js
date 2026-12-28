import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createAutoResponder } from '../src/services/autoResponses.js';
import { createRouter } from '../src/core/router.js';
import { GameManager } from '../src/core/gameManager.js';
import { createDatabase } from '../src/db/database.js';

const SENDER = '5511999999999@s.whatsapp.net';

function createTestWav(filePath) {
  const result = spawnSync('ffmpeg', [
    '-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.2',
    '-ar', '8000', '-ac', '1',
    filePath,
  ]);
  assert.equal(result.status, 0, `ffmpeg falhou: ${result.stderr}`);
}

test('auto-respostas ignoram caixa e aplicam cooldown independentemente por grupo', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pisholau-auto-responses-'));
  const configPath = path.join(directory, 'auto-respostas.json');
  await writeFile(configPath, JSON.stringify([{
    gatilhos: ['grupo mole'],
    respostas: ['resposta 1', 'resposta 2'],
    cooldownMinutos: 10,
  }]));
  let timestamp = 100_000;
  const responder = createAutoResponder({
    configPath,
    now: () => timestamp,
    random: () => 0,
  });

  try {
    assert.equal(await responder.getReply('grupo-1@g.us', 'O GRUPO MOLE tá aqui'), 'resposta 1');
    assert.equal(await responder.getReply('grupo-1@g.us', 'grupo mole de novo'), null);
    assert.equal(await responder.getReply('grupo-2@g.us', 'grupo mole'), 'resposta 1');
    timestamp += 10 * 60_000;
    assert.equal(await responder.getReply('grupo-1@g.us', 'grupo mole'), 'resposta 1');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('gatilhos usam palavra/expressão inteira e não disparam em moleque, moleza ou demole', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pisholau-auto-word-'));
  const configPath = path.join(directory, 'auto-respostas.json');
  await writeFile(configPath, JSON.stringify([
    {
      gatilhos: ['mole'],
      respostas: ['mole de verdade'],
      cooldownMinutos: 10,
    },
    {
      gatilhos: ['situação hipotética'],
      respostas: ['situação de verdade'],
      cooldownMinutos: 10,
    },
  ]));
  const responder = createAutoResponder({ configPath, now: () => 100_000, random: () => 0 });

  try {
    assert.equal(await responder.getReply('g1@g.us', 'isso é mole demais'), 'mole de verdade');
    assert.equal(await responder.getReply('g2@g.us', 'mole'), 'mole de verdade');
    assert.equal(await responder.getReply('g3@g.us', 'MOLÉ!'), 'mole de verdade');
    assert.equal(await responder.getReply('g4@g.us', 'moleque'), null);
    assert.equal(await responder.getReply('g5@g.us', 'que moleza'), null);
    assert.equal(await responder.getReply('g6@g.us', 'demole isso'), null);
    assert.equal(await responder.getReply('g7@g.us', 'mole2026'), null);
    assert.equal(
      await responder.getReply('g8@g.us', 'essa SITUAÇÃO HIPOTÉTICA é tensa'),
      'situação de verdade',
    );
    assert.equal(await responder.getReply('g9@g.us', 'situações hipotéticas'), null);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('auto-respostas aceitam foto, vídeo e áudio e o router envia cada mídia corretamente', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pisholau-auto-media-'));
  const configPath = path.join(directory, 'auto-responses.json');
  const imageWithCaption = path.join(directory, 'foto-legenda.jpg');
  const imageOnly = path.join(directory, 'foto-sem-legenda.jpg');
  const videoWithCaption = path.join(directory, 'video-legenda.mp4');
  const videoOnly = path.join(directory, 'video-sem-legenda.mp4');
  const audioWav = path.join(directory, 'risada.wav');
  await writeFile(imageWithCaption, Buffer.from('imagem-1'));
  await writeFile(imageOnly, Buffer.from('imagem-2'));
  await writeFile(videoWithCaption, Buffer.from('video-1'));
  await writeFile(videoOnly, Buffer.from('video-2'));
  createTestWav(audioWav);

  await writeFile(configPath, JSON.stringify([
    {
      gatilhos: ['gatilho foto legenda'],
      respostas: [{ tipo: 'foto', arquivo: 'foto-legenda.jpg', legenda: 'legenda da foto' }],
      cooldownMinutos: 10,
    },
    {
      gatilhos: ['gatilho foto so'],
      respostas: [{ tipo: 'foto', arquivo: 'foto-sem-legenda.jpg' }],
      cooldownMinutos: 10,
    },
    {
      gatilhos: ['gatilho video legenda'],
      respostas: [{ tipo: 'video', arquivo: 'video-legenda.mp4', legenda: 'legenda do vídeo' }],
      cooldownMinutos: 10,
    },
    {
      gatilhos: ['gatilho video so'],
      respostas: [{ tipo: 'video', arquivo: 'video-sem-legenda.mp4' }],
      cooldownMinutos: 10,
    },
    {
      gatilhos: ['gatilho audio'],
      respostas: [{ tipo: 'audio', arquivo: 'risada.wav' }],
      cooldownMinutos: 10,
    },
  ]));

  const calls = [];
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const router = createRouter({
    games: [],
    gameManager,
    db,
    cooldownMs: 0,
    xpCooldownMs: 0,
    autoResponsesPath: configPath,
  });
  const transport = {
    async sendText(_jid, text) {
      calls.push({ type: 'text', text });
      return true;
    },
    async sendImage(jid, image, caption, mentions, quoted) {
      calls.push({
        type: 'image',
        jid,
        image: Buffer.isBuffer(image) ? image : await readFile(image),
        caption,
        mentions,
        quoted,
      });
      return true;
    },
    async sendVideo(jid, video, caption, options) {
      calls.push({ type: 'video', jid, video, caption, options });
      return true;
    },
    async sendAudio(jid, audio, options) {
      const audioPath = typeof audio === 'string' ? audio : null;
      const buffer = Buffer.isBuffer(audio) ? audio : await readFile(audio);
      calls.push({ type: 'audio', jid, audioPath, buffer, options });
      return true;
    },
  };
  const handle = (text) => router.handle({
    transport,
    groupJid: 'auto-media@g.us',
    senderJid: SENDER,
    senderName: 'Ana',
    text,
    msg: { key: { id: `media-${Math.random()}` }, message: { conversation: text } },
    key: { id: `media-${Math.random()}` },
    isGroup: true,
  });

  try {
    await handle('gatilho foto legenda');
    assert.equal(calls.at(-1).type, 'image');
    assert.equal(calls.at(-1).caption, 'legenda da foto');
    assert.equal(calls.at(-1).image.toString(), 'imagem-1');
    assert.deepEqual(calls.at(-1).mentions, [SENDER]);

    await handle('gatilho foto so');
    assert.equal(calls.at(-1).type, 'image');
    assert.equal(calls.at(-1).caption, '');
    assert.equal(calls.at(-1).image.toString(), 'imagem-2');

    await handle('gatilho video legenda');
    assert.equal(calls.at(-1).type, 'video');
    assert.equal(calls.at(-1).caption, 'legenda do vídeo');
    assert.equal(calls.at(-1).video, videoWithCaption);
    assert.equal(calls.at(-1).options.mimetype, 'video/mp4');

    await handle('gatilho video so');
    assert.equal(calls.at(-1).type, 'video');
    assert.equal(calls.at(-1).caption, '');
    assert.equal(calls.at(-1).video, videoOnly);

    await handle('gatilho audio');
    const audioCall = calls.at(-1);
    assert.equal(audioCall.type, 'audio');
    assert.equal(audioCall.options.ptt, true);
    assert.equal(audioCall.options.mimetype, 'audio/ogg; codecs=opus');
    assert.deepEqual([...audioCall.buffer.subarray(0, 4)], [79, 103, 103, 83]); // OggS
    assert.ok(audioCall.audioPath && audioCall.audioPath.includes('pisholau-resposta-audio-'));
    await assert.rejects(access(audioCall.audioPath), { code: 'ENOENT' });
  } finally {
    gameManager.endAll();
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('router ignora auto-respostas durante jogos, em comandos e em mensagens próprias', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pisholau-auto-router-'));
  const configPath = path.join(directory, 'auto-respostas.json');
  await writeFile(configPath, JSON.stringify([{
    gatilhos: ['palavra gatilho'],
    respostas: ['resposta automática'],
    cooldownMinutos: 10,
  }]));
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const sent = [];
  const calls = [];
  const router = createRouter({
    games: [],
    gameManager,
    db,
    cooldownMs: 0,
    autoResponsesPath: configPath,
  });
  const msg = { key: { id: 'trigger-message' }, message: { conversation: 'palavra gatilho' } };
  const context = {
    transport: {
      sendText: async (_jid, text, mentions, quoted) => {
        sent.push(text);
        calls.push({ text, mentions, quoted });
        return true;
      },
    },
    groupJid: 'auto-router@g.us',
    senderJid: SENDER,
    msg,
    isGroup: true,
  };

  try {
    await router.handle({ ...context, text: '!palavra gatilho' });
    assert.equal(sent.includes('resposta automática'), false);
    await router.handle({ ...context, text: 'palavra gatilho', fromMe: true });
    assert.equal(sent.includes('resposta automática'), false);
    gameManager.create(context.groupJid, 'termo');
    await router.handle({ ...context, text: 'palavra gatilho' });
    assert.equal(sent.includes('resposta automática'), false);
    gameManager.endAll();
    await router.handle({ ...context, text: 'palavra gatilho' });
    assert.equal(sent.at(-1), 'resposta automática');
    assert.deepEqual(calls.at(-1), {
      text: 'resposta automática',
      mentions: [SENDER],
      quoted: msg,
    });
  } finally {
    gameManager.endAll();
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
