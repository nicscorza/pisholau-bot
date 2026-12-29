import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { OWNER_JID } from '../src/config.js';
import { createRouter } from '../src/core/router.js';
import { GameManager } from '../src/core/gameManager.js';
import { createDatabase } from '../src/db/database.js';

const GROUP_A = 'bot-toggle-a@g.us';
const GROUP_B = 'bot-toggle-b@g.us';
const ADMIN = 'admin@s.whatsapp.net';
const OWNER = OWNER_JID;
const MEMBER = 'member@s.whatsapp.net';

function createHarness(dbPath = ':memory:') {
  const db = createDatabase(dbPath);
  const gameManager = new GameManager();
  const sent = [];
  let gameMessageCount = 0;
  const fakeGame = {
    type: 'fake',
    name: 'Fake',
    mode: 'coop',
    startCommands: ['fake'],
    commands: [],
    async start(ctx, session) {
      session.data = {};
      await ctx.transport.sendText(ctx.groupJid, 'fake iniciado');
    },
    async onMessage() {
      gameMessageCount += 1;
    },
  };
  const transport = {
    async sendText(jid, text) {
      sent.push({ jid, text });
      return true;
    },
  };
  const router = createRouter({ games: [fakeGame], gameManager, db, cooldownMs: 0 });
  let id = 0;
  const send = (text, {
    groupJid = GROUP_A,
    senderJid = ADMIN,
    admin = senderJid === ADMIN,
    isBotMentioned = false,
  } = {}) => router.handle({
    transport,
    groupJid,
    senderJid,
    senderName: admin ? 'Admin' : 'Membro',
    text,
    key: { id: `msg-${++id}` },
    isGroup: true,
    isBotMentioned,
    isAdmin: async () => admin,
  });

  return {
    db,
    gameManager,
    sent,
    send,
    getGameMessageCount: () => gameMessageCount,
  };
}

test('bot off/on e aliases desativar/ativar exigem dono e ignoram mensagens quando desligado', async () => {
  const t = createHarness();

  await t.send('!bot off', { senderJid: MEMBER });
  assert.match(t.sent.at(-1).text, /Apenas o dono do bot/);
  assert.equal(t.db.getGroupSettings(GROUP_A).bot_enabled, 1);

  await t.send('!bot off', { senderJid: ADMIN });
  assert.match(t.sent.at(-1).text, /Apenas o dono do bot/);
  assert.equal(t.db.getGroupSettings(GROUP_A).bot_enabled, 1);

  await t.send('!fake', { senderJid: ADMIN });
  assert.equal(t.sent.at(-1).text, 'fake iniciado');

  await t.send('!bot off', { senderJid: OWNER });
  assert.match(t.sent.at(-1).text, /Bot desativado/);
  assert.equal(t.db.getGroupSettings(GROUP_A).bot_enabled, 0);

  const countWhenOff = t.sent.length;
  await t.send('!ajuda', { senderJid: ADMIN });
  await t.send('!config', { senderJid: ADMIN });
  await t.send('!fake', { senderJid: ADMIN });
  await t.send('palpite no jogo', { senderJid: MEMBER });
  await t.send('oi bot', { senderJid: MEMBER, isBotMentioned: true });
  assert.equal(t.sent.length, countWhenOff);
  assert.equal(t.getGameMessageCount(), 0);

  // Outro grupo continua funcionando normalmente.
  await t.send('!fake', { groupJid: GROUP_B, senderJid: MEMBER, admin: false });
  assert.equal(t.sent.at(-1).jid, GROUP_B);
  assert.equal(t.sent.at(-1).text, 'fake iniciado');

  // Apenas !bot on / !ativar passam pelo filtro quando desligado.
  await t.send('!ativar', { senderJid: MEMBER });
  assert.match(t.sent.at(-1).text, /Apenas o dono do bot/);
  assert.equal(t.db.getGroupSettings(GROUP_A).bot_enabled, 0);

  await t.send('!ativar', { senderJid: ADMIN });
  assert.match(t.sent.at(-1).text, /Apenas o dono do bot/);
  assert.equal(t.db.getGroupSettings(GROUP_A).bot_enabled, 0);

  await t.send('!ativar', { senderJid: OWNER });
  assert.match(t.sent.at(-1).text, /Bot ativado/);
  assert.equal(t.db.getGroupSettings(GROUP_A).bot_enabled, 1);

  await t.send('!ajuda dono', { senderJid: OWNER });
  assert.match(t.sent.at(-1).text, /!bot — liga ou desliga o bot neste grupo/);

  await t.send('!desativar', { senderJid: OWNER });
  assert.equal(t.db.getGroupSettings(GROUP_A).bot_enabled, 0);
  await t.send('!bot on', { senderJid: OWNER });
  assert.equal(t.db.getGroupSettings(GROUP_A).bot_enabled, 1);

  t.db.close();
});

test('bot_enabled persiste no banco SQLite entre reinicializacoes', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pisholau-bot-toggle-'));
  const dbPath = path.join(dir, 'bot.db');
  try {
    const t1 = createHarness(dbPath);
    await t1.send('!desativar', { senderJid: OWNER });
    assert.equal(t1.db.getGroupSettings(GROUP_A).bot_enabled, 0);
    t1.db.close();

    const t2 = createHarness(dbPath);
    assert.equal(t2.db.getGroupSettings(GROUP_A).bot_enabled, 0);
    await t2.send('!ajuda', { senderJid: ADMIN });
    assert.equal(t2.sent.length, 0);

    await t2.send('!bot on', { senderJid: OWNER });
    assert.equal(t2.db.getGroupSettings(GROUP_A).bot_enabled, 1);
    assert.match(t2.sent.at(-1).text, /Bot ativado/);
    t2.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
