import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAutoResponder } from '../src/services/autoResponses.js';
import { createRouter } from '../src/core/router.js';
import { GameManager } from '../src/core/gameManager.js';
import { createDatabase } from '../src/db/database.js';

const SENDER = '5511999999999@s.whatsapp.net';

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
