import test from 'node:test';
import assert from 'node:assert/strict';
import { loadImage } from '@napi-rs/canvas';
import { createDatabase } from '../src/db/database.js';
import { GameManager } from '../src/core/gameManager.js';
import { createRouter, MESSAGE_XP_COOLDOWN_MS } from '../src/core/router.js';
import { generateLevelUpCard } from '../src/utils/profileCard.js';
import { games } from '../src/games/index.js';

const GROUP = 'xp-test@g.us';
const GROUP_B = 'xp-test-b@g.us';
const USER = '5511999999999@s.whatsapp.net';
const OTHER = '5521888888888@s.whatsapp.net';
const ADMIN = '5531777777777@s.whatsapp.net';

function createHarness({ xpCooldownMs = 0, groupMetadata = null, pictureError = false, gameList = [] } = {}) {
  const db = createDatabase(':memory:');
  const sent = [];
  const router = createRouter({
    games: gameList,
    gameManager: new GameManager(),
    db,
    cooldownMs: 0,
    xpCooldownMs,
  });
  const transport = {
    isConnected: () => true,
    async sendText(_jid, text, mentions = [], quoted = null) {
      sent.push({ type: 'text', text, mentions, quoted });
      return true;
    },
    async sendImage(_jid, image, caption, mentions = []) {
      sent.push({ type: 'image', image, caption, mentions });
      return true;
    },
    async getProfilePictureUrl() {
      if (pictureError) throw new Error('sem foto');
      return null;
    },
    async getGroupMetadata(jid) {
      if (typeof groupMetadata === 'function') return groupMetadata(jid);
      return groupMetadata ?? { subject: 'Grupo Teste', participants: [] };
    },
  };
  let messageId = 0;
  const send = (text, {
    groupJid = GROUP,
    senderJid = USER,
    senderName = 'Ana',
    admin = false,
    fromMe = false,
  } = {}) => router.handle({
    transport,
    groupJid,
    senderJid,
    senderName,
    text,
    key: { id: `xp-${++messageId}` },
    isGroup: true,
    fromMe,
    isAdmin: async () => admin,
  });
  return { db, sent, send };
}

test('XP por mensagem vale 1, ignora comandos/fromMe e respeita cooldown global de 5 a 10s por usuário', async () => {
  assert.ok(MESSAGE_XP_COOLDOWN_MS >= 5_000 && MESSAGE_XP_COOLDOWN_MS <= 10_000);
  const t = createHarness({ xpCooldownMs: 30 });

  await t.send('oi pessoal');
  assert.equal(t.db.getProfile(GROUP, USER).xp, 1);

  await t.send('mensagem no cooldown');
  assert.equal(t.db.getProfile(GROUP, USER).xp, 1);

  // O mesmo usuário não ganha XP em outro grupo enquanto o cooldown global não passa.
  await t.send('mensagem em outro grupo no cooldown', { groupJid: GROUP_B });
  assert.equal(t.db.getProfile(GROUP_B, USER).xp, 1);

  await t.send('!config');
  await t.send('mensagem do proprio bot', { fromMe: true });
  assert.equal(t.db.getProfile(GROUP, USER).xp, 1);

  await t.send('outra pessoa fala', { senderJid: OTHER, senderName: 'Bia' });
  assert.equal(t.db.getProfile(GROUP, OTHER).xp, 1);

  await new Promise((resolve) => setTimeout(resolve, 40));
  await t.send('passou o cooldown em outro grupo', { groupJid: GROUP_B });
  assert.equal(t.db.getProfile(GROUP, USER).xp, 2);
  t.db.close();
});

test('admin liga e desliga o XP por mensagem no grupo via !xp on/off', async () => {
  const t = createHarness({ xpCooldownMs: 0 });

  await t.send('!xp off', { senderJid: USER, admin: false });
  assert.match(t.sent.at(-1).text, /Apenas administradores/);
  assert.equal(t.db.getGroupSettings(GROUP).xp_enabled, 1);

  await t.send('!xp off', { senderJid: ADMIN, admin: true });
  assert.match(t.sent.at(-1).text, /XP por mensagem desativado/);
  assert.equal(t.db.getGroupSettings(GROUP).xp_enabled, 0);

  await t.send('mensagem sem ganhar xp');
  assert.equal(t.db.getProfile(GROUP, USER).xp, 0);

  await t.send('!xp on', { senderJid: ADMIN, admin: true });
  assert.equal(t.db.getGroupSettings(GROUP).xp_enabled, 1);
  await t.send('mensagem com xp');
  assert.equal(t.db.getProfile(GROUP, USER).xp, 1);

  await t.send('!config');
  assert.match(t.sent.at(-1).text, /XP por mensagem: \*ativado\*/);
  await t.send('!xp');
  assert.match(t.sent.at(-1).text, /XP por mensagem neste grupo: \*ativado\*/);
  t.db.close();
});

test('level-up ao atingir 100 XP envia card com fallback de avatar sem foto', async () => {
  const t = createHarness({ xpCooldownMs: 0, pictureError: true });
  t.db.addRewards(GROUP, USER, { coins: 0, xp: 99 });

  await t.send('mensagem que sobe de nivel', { senderName: 'Ana' });

  const imageMessage = t.sent.find((message) => message.type === 'image');
  assert.ok(imageMessage, 'deveria enviar card de level up');
  assert.match(imageMessage.caption, /nível 2/);
  assert.match(imageMessage.caption, /@5511999999999/);
  assert.match(imageMessage.caption, /\+700 moedas/);
  assert.equal(t.db.getProfile(GROUP, USER).coins, 700);
  assert.deepEqual([...imageMessage.image.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  const decoded = await loadImage(imageMessage.image);
  assert.equal(decoded.width, 900);
  assert.equal(decoded.height, 520);
  assert.equal(t.db.getProfile(GROUP, USER).xp, 100);

  const directCard = await generateLevelUpCard({
    name: 'Ana',
    avatarBufferOrUrl: null,
    level: 2,
    xp: 100,
    xpPercent: 0,
    xpToNextLevel: 500,
    backgroundId: 'noite-neon',
    themeId: 'blue',
  });
  assert.deepEqual([...directCard.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  t.db.close();
});

test('rankings de XP separam grupo e geral e destacam recorde de Gartic entre grupos', async () => {
  const names = new Map([
    [GROUP, 'Turma A'],
    [GROUP_B, 'Turma B'],
  ]);
  const t = createHarness({
    gameList: games,
    groupMetadata: (jid) => ({ subject: names.get(jid) ?? 'Grupo', participants: [] }),
  });

  t.db.addMessageXp(GROUP, USER, 'Ana', 5);
  t.db.addMessageXp(GROUP, OTHER, 'Bia', 3);
  t.db.addMessageXp(GROUP_B, USER, 'Ana', 4);
  t.db.addMessageXp(GROUP_B, ADMIN, 'Caio', 10);

  await t.send('!ranking xp', { groupJid: GROUP });
  assert.match(t.sent.at(-1).text, /Ranking de XP do grupo/);
  assert.match(t.sent.at(-1).text, /Ana — 5 XP/);
  assert.match(t.sent.at(-1).text, /Bia — 3 XP/);
  assert.doesNotMatch(t.sent.at(-1).text, /Caio/);

  await t.send('!ranking xp geral', { groupJid: GROUP });
  assert.match(t.sent.at(-1).text, /Ranking geral de XP \(todos os grupos\)/);
  assert.match(t.sent.at(-1).text, /Caio — 10 XP/);
  assert.match(t.sent.at(-1).text, /Ana — 9 XP/);

  t.db.addWin(GROUP, 'gartic', USER, 'Ana');
  t.db.addWin(GROUP_B, 'gartic', OTHER, 'Bia');
  t.db.addWin(GROUP_B, 'gartic', OTHER, 'Bia');

  await t.send('!ranking gartic geral', { groupJid: GROUP });
  assert.match(t.sent.at(-1).text, /Ranking geral de Gartic \(todos os grupos\)/);
  assert.match(t.sent.at(-1).text, /Bia — 2 acertos/);
  assert.match(t.sent.at(-1).text, /Ana — 1 acerto/);

  t.db.saveMatchResult(GROUP, 'gartic', 5);
  t.db.saveMatchResult(GROUP_B, 'gartic', 9);
  await t.send('!ranking gartic', { groupJid: GROUP });
  assert.match(t.sent.at(-1).text, /Ranking de Gartic/);
  assert.match(t.sent.at(-1).text, /Maior recorde do Gartic entre grupos:\* Turma B — 9 rodadas/);
  assert.match(t.sent.at(-1).text, /Recorde deste grupo: 5 rodadas/);

  await t.send('!ranking geral', { groupJid: GROUP });
  assert.match(t.sent.at(-1).text, /Ranking geral de vitórias \(todos os grupos\)/);
  assert.match(t.sent.at(-1).text, /Bia — 2 vitórias/);
  t.db.close();
});


test('subir de nível via !dar também paga a recompensa por nível e informa', async () => {
  const t = createHarness({ xpCooldownMs: 0 });
  const owner = process.env.OWNER_JID || '5511999990000@s.whatsapp.net';
  process.env.OWNER_JID = owner;
  // Cria router novo para reconhecer o dono definido acima.
  const db = createDatabase(':memory:');
  const sent = [];
  const router = createRouter({ games: [], gameManager: new GameManager(), db, cooldownMs: 0 });
  const transport = {
    isConnected: () => true,
    async sendText(_jid, text, mentions = []) {
      sent.push({ text, mentions });
      return true;
    },
  };
  await router.handle({
    transport,
    groupJid: GROUP,
    senderJid: owner,
    senderName: 'Dono',
    text: `!dar @alvo 50 150`,
    mentionedJids: [USER],
    key: { id: 'dar-1' },
    isGroup: true,
  });
  assert.equal(db.getProfile(GROUP, USER).xp, 150);
  assert.equal(db.getProfile(GROUP, USER).coins, 750);
  assert.match(sent.at(-1).text, /Subiu de nível/);
  assert.match(sent.at(-1).text, /\+700 moedas/);
  db.close();
  t.db.close();
});
