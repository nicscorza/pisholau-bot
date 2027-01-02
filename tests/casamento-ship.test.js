import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDatabase } from '../src/db/database.js';
import { GameManager } from '../src/core/gameManager.js';
import { createRouter, DIVORCE_COST, MARRIAGE_COST } from '../src/core/router.js';
import { calculateShipPercent, generateShipCard, getShipTier } from '../src/utils/shipCard.js';
import { generateProfileCard } from '../src/utils/profileCard.js';

const OWNER = '5511999990000@s.whatsapp.net';
const BOT = '5511999999999@s.whatsapp.net';
const ALICE = '5511999990001@s.whatsapp.net';
const BOB = '5511999990002@s.whatsapp.net';
const CAROL = '5511999990003@s.whatsapp.net';
const GROUP_A = 'grupo-a@g.us';
const GROUP_B = 'grupo-b@g.us';

async function createHarness(routerOptions = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pisholau-casamento-'));
  process.env.OWNER_JID = OWNER;
  process.env.OWNER_NAME = 'Nícolas';
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const sent = [];
  let msgSeq = 1;
  const transport = {
    async sendText(jid, text, mentions = [], quoted = null) {
      sent.push({ type: 'text', jid, text, mentions, quoted });
      return true;
    },
    async sendTextAndGetKey(jid, text, mentions = []) {
      const id = `msg-${msgSeq++}`;
      sent.push({ type: 'text', jid, text, mentions, keyId: id });
      return { remoteJid: jid, id, fromMe: true };
    },
    async sendImage(jid, image, caption, mentions = []) {
      sent.push({ type: 'image', jid, image, caption, mentions });
      return true;
    },
    async getProfilePictureUrl() {
      return null;
    },
    async getGroupMetadata() {
      return {
        subject: 'Grupo Teste',
        participants: [
          { id: ALICE, name: 'Alice', notify: 'Alice' },
          { id: BOB, name: 'Bob', notify: 'Bob' },
        ],
      };
    },
    getBotIds: () => [BOT],
    isConnected: () => true,
  };
  const router = createRouter({
    games: [],
    gameManager,
    db,
    cooldownMs: 0,
    xpCooldownMs: 0,
    pendingAiMentionsPath: path.join(dir, 'pending.json'),
    autoResponsesPath: path.join(dir, 'auto.json'),
    vipPhotosDir: path.join(dir, 'perfil_vip'),
    ...routerOptions,
  });
  const handle = (text, overrides = {}) => router.handle({
    transport,
    groupJid: GROUP_A,
    senderJid: ALICE,
    senderName: 'Alice',
    text,
    key: { id: `k-${msgSeq++}` },
    msg: { message: { conversation: text } },
    isGroup: true,
    ...overrides,
  });
  return {
    db,
    router,
    transport,
    sent,
    handle,
    async cleanup() {
      gameManager.endAll();
      db.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test('banco de dados impede casamento múltiplo e gerencia casamento/divórcio global', () => {
  const db = createDatabase(':memory:');
  try {
    db.addRewards(GROUP_A, ALICE, { coins: 2000, xp: 0 });
    db.addRewards(GROUP_A, BOB, { coins: 2000, xp: 0 });
    db.addRewards(GROUP_A, CAROL, { coins: 2000, xp: 0 });

    const r1 = db.marryUsers(ALICE, BOB, MARRIAGE_COST);
    assert.equal(r1.ok, true);
    assert.equal(db.areMarried(ALICE, BOB), true);
    assert.equal(db.areMarried(BOB, ALICE), true);
    assert.equal(db.getProfile(GROUP_B, ALICE).married_to, BOB);
    assert.equal(db.getProfile(GROUP_B, ALICE).coins, 1000);
    assert.equal(db.getProfile(GROUP_B, BOB).coins, 1000);

    // Impede segundo casamento
    const r2 = db.marryUsers(ALICE, CAROL, MARRIAGE_COST);
    assert.equal(r2.ok, false);
    assert.equal(r2.reason, 'already_married');

    // Divórcio sem saldo suficiente falha
    db.transferCoins(GROUP_A, ALICE, CAROL, 900);
    const dFail = db.divorceUser(ALICE, DIVORCE_COST);
    assert.equal(dFail.ok, false);
    assert.equal(dFail.reason, 'insufficient_funds');
    assert.equal(db.areMarried(ALICE, BOB), true);

    // Bob tem 1000 moedas e divorcia (-150)
    const dOk = db.divorceUser(BOB, DIVORCE_COST);
    assert.equal(dOk.ok, true);
    assert.equal(dOk.partner_jid, ALICE);
    assert.equal(db.areMarried(ALICE, BOB), false);
    assert.equal(db.getProfile(GROUP_B, BOB).coins, 850);
  } finally {
    db.close();
  }
});

test('!casar recusa o próprio bot citando o nome resolvido do dono pelo ID e valida saldo de ambos', async () => {
  const t = await createHarness();
  try {
    t.db.setUserAlias(OWNER, 'Nícolas');
    await t.handle('!casar @bot', { mentionedJids: [BOT] });
    assert.match(t.sent.at(-1).text, /fiel ao meu dono/i);
    assert.match(t.sent.at(-1).text, /Nícolas/);

    t.db.addRewards(GROUP_A, ALICE, { coins: 500, xp: 0 });
    t.db.addRewards(GROUP_A, BOB, { coins: 100, xp: 0 });
    await t.handle('!casar @bob', { mentionedJids: [BOB] });
    assert.match(t.sent.at(-1).text, /Saldo insuficiente/);
    assert.match(t.sent.at(-1).text, /100/);
  } finally {
    await t.cleanup();
  }
});

test('!casar aceito via !aceitar e via reação desconta 1000 de cada e gera arte festiva', async () => {
  const t = await createHarness();
  try {
    t.db.addRewards(GROUP_A, ALICE, { coins: 1200, xp: 0 });
    t.db.addRewards(GROUP_A, BOB, { coins: 1200, xp: 0 });
    t.db.setUserName(ALICE, 'Alice');
    t.db.setUserName(BOB, 'Bob');

    await t.handle('!casar @bob', { mentionedJids: [BOB] });
    assert.match(t.sent.at(-1).text, /PEDIDO DE CASAMENTO/);

    await t.handle('!aceitar @alice', {
      senderJid: BOB,
      senderName: 'Bob',
      mentionedJids: [ALICE],
    });
    assert.equal(t.db.areMarried(ALICE, BOB), true);
    assert.equal(t.db.getProfile(GROUP_A, ALICE).coins, 200);
    assert.equal(t.db.getProfile(GROUP_A, BOB).coins, 200);
    const celebration = t.sent.at(-1);
    assert.equal(celebration.type, 'image');
    assert.match(celebration.caption, /CASAMENTO REALIZADO!/);

    // Divórcio via comando
    await t.handle('!divorcio', { senderJid: ALICE });
    assert.equal(t.db.areMarried(ALICE, BOB), false);
    assert.equal(t.db.getProfile(GROUP_A, ALICE).coins, 50);
    assert.match(t.sent.at(-1).text, /DIVÓRCIO REALIZADO!/);

    // Segundo teste: aceitar por reação 👍
    t.db.addRewards(GROUP_A, ALICE, { coins: 1000, xp: 0 });
    t.db.addRewards(GROUP_A, BOB, { coins: 1000, xp: 0 });
    await t.handle('!casar @bob', { mentionedJids: [BOB] });
    const proposal = t.sent.at(-1);
    await t.router.handleReaction({
      transport: t.transport,
      groupJid: GROUP_A,
      targetMessageId: proposal.keyId,
      emoji: '💍',
      senderJid: BOB,
      senderAltJids: [],
    });
    assert.equal(t.db.areMarried(ALICE, BOB), true);
  } finally {
    await t.cleanup();
  }
});

test('!casar expira após timeout sem resposta', async () => {
  const t = await createHarness({ marriageTimeoutMs: 40 });
  try {
    t.db.addRewards(GROUP_A, ALICE, { coins: 1000, xp: 0 });
    t.db.addRewards(GROUP_A, BOB, { coins: 1000, xp: 0 });
    await t.handle('!casar @bob', { mentionedJids: [BOB] });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(t.db.areMarried(ALICE, BOB), false);
    assert.match(t.sent.at(-1).text, /expirou/);
  } finally {
    await t.cleanup();
  }
});

test('casal recebe bônus de +10% de XP interagindo no mesmo grupo', async () => {
  const t = await createHarness();
  try {
    t.db.addRewards(GROUP_A, ALICE, { coins: 1000, xp: 0 });
    t.db.addRewards(GROUP_A, BOB, { coins: 1000, xp: 0 });
    t.db.marryUsers(ALICE, BOB, MARRIAGE_COST);

    // Bob interage no grupo para registrar presença no mesmo grupo
    await t.handle('oi gente', { senderJid: BOB, senderName: 'Bob' });
    // Alice envia 10 mensagens -> 10 base + 1 bônus (+10%) = 11 XP
    for (let i = 0; i < 10; i++) {
      await t.handle(`msg ${i}`, { senderJid: ALICE, senderName: 'Alice' });
    }
    assert.equal(t.db.getProfile(GROUP_A, ALICE).xp, 11);
  } finally {
    await t.cleanup();
  }
});

test('!ship é determinístico, 100% para casados e gera cards temáticos', async () => {
  const p1 = calculateShipPercent(ALICE, BOB);
  const p2 = calculateShipPercent(BOB, ALICE);
  assert.equal(p1, p2);
  assert.ok(p1 >= 0 && p1 <= 100);
  assert.equal(calculateShipPercent(ALICE, BOB, { married: true }), 100);

  assert.equal(getShipTier(10).label, 'Gelo');
  assert.equal(getShipTier(35).label, 'Amizade');
  assert.equal(getShipTier(60).label, 'Interesse');
  assert.equal(getShipTier(85).label, 'Paixão');
  assert.equal(getShipTier(100).label, 'Almas Gêmeas!');

  const cardPng = await generateShipCard({
    nameA: 'Alice',
    nameB: 'Bob',
    percent: 100,
    married: true,
  });
  assert.ok(Buffer.isBuffer(cardPng) && cardPng.length > 1000);

  const profilePng = await generateProfileCard({
    name: 'Alice',
    level: 5,
    title: 'Veterano',
    xp: 500,
    xpPercent: 50,
    coins: 200,
    wins: 10,
    isMarried: true,
    partnerName: 'Bob',
  });
  assert.ok(Buffer.isBuffer(profilePng) && profilePng.length > 1000);

  const t = await createHarness();
  try {
    t.db.addRewards(GROUP_A, ALICE, { coins: 1000, xp: 0 });
    t.db.addRewards(GROUP_A, BOB, { coins: 1000, xp: 0 });
    t.db.marryUsers(ALICE, BOB, MARRIAGE_COST);

    await t.handle('!ship @bob', { mentionedJids: [BOB] });
    const shipMsg = t.sent.at(-1);
    assert.equal(shipMsg.type, 'image');
    assert.match(shipMsg.caption, /100%/);
    assert.match(shipMsg.caption, /Almas Gêmeas!/);

    await t.handle('!perfil', { senderJid: ALICE, senderName: 'Alice' });
    const perfilMsg = t.sent.at(-1);
    assert.equal(perfilMsg.type, 'image');
    assert.match(perfilMsg.caption, /Casado\(a\) com/);
  } finally {
    await t.cleanup();
  }
});

test('!aviso cancela envio quando dono reage com 👎 ou quando expira o tempo limite', async () => {
  const t = await createHarness({
    avisoDelayMs: 0,
    avisoConfirmTimeoutMs: 40,
    getActiveGroups: async () => ['g1@g.us', 'g2@g.us'],
  });
  try {
    await t.handle('!aviso teste cancel', { senderJid: OWNER });
    const preview1 = t.sent.at(-1);
    await t.router.handleReaction({
      transport: t.transport,
      groupJid: GROUP_A,
      targetMessageId: preview1.keyId,
      emoji: '👎',
      senderJid: OWNER,
      senderAltJids: [],
    });
    assert.match(t.sent.at(-1).text, /cancelado/i);
    assert.equal(t.sent.filter((i) => i.jid === 'g1@g.us').length, 0);

    await t.handle('!aviso teste timeout', { senderJid: OWNER });
    await new Promise((r) => setTimeout(r, 80));
    assert.match(t.sent.at(-1).text, /Tempo limite esgotado/);
    assert.equal(t.sent.filter((i) => i.jid === 'g1@g.us').length, 0);
  } finally {
    await t.cleanup();
  }
});


test('!ship aceita dois nomes em texto, separador |, nome único (autor + nome) e não repete nome', async () => {
  const t = await createHarness();
  try {
    t.db.setUserName(ALICE, 'Alice');
    t.db.setUserName(BOB, 'Bob');

    await t.handle('!ship João e Maria', { senderJid: ALICE, senderName: 'Alice' });
    let msg = t.sent.at(-1);
    assert.equal(msg.type, 'image');
    assert.match(msg.caption, /João \+ Maria/);
    assert.match(msg.caption, /%\*\n/);

    await t.handle('!ship Ana | Pedro', { senderJid: ALICE, senderName: 'Alice' });
    msg = t.sent.at(-1);
    assert.equal(msg.type, 'image');
    assert.match(msg.caption, /Ana \+ Pedro/);

    await t.handle('!ship Maria', { senderJid: ALICE, senderName: 'Alice' });
    msg = t.sent.at(-1);
    assert.equal(msg.type, 'image');
    assert.match(msg.caption, /Alice \+ Maria/);

    // Nome de membro do grupo é resolvido para o JID (menção e avatar reais).
    await t.handle('!ship Bob', { senderJid: ALICE, senderName: 'Alice' });
    msg = t.sent.at(-1);
    assert.equal(msg.type, 'image');
    assert.match(msg.caption, /Alice \+ Bob/);
    assert.ok(msg.mentions.includes(BOB));

    // Mesma pessoa duas vezes (menção duplicada) não gera card com nome repetido.
    await t.handle('!ship @bob', {
      senderJid: BOB,
      senderName: 'Bob',
      mentionedJids: [BOB, BOB, ALICE],
    });
    // Duas menções únicas (Bob e Alice) formam um casal normal, sem repetir Bob.
    msg = t.sent.at(-1);
    assert.equal(msg.type, 'image');
    assert.doesNotMatch(msg.caption, /Bob \+ Bob/);

    await t.handle('!ship @alice', {
      senderJid: ALICE,
      senderName: 'Alice',
      mentionedJids: [ALICE],
    });
    assert.match(t.sent.at(-1).text, /mesma pessoa duas vezes/);

    // Duas pessoas diferentes com o mesmo nome de exibição são diferenciadas no card.
    t.db.setUserName(BOB, 'Alice');
    await t.handle('!ship @alice @bob', {
      senderJid: ALICE,
      senderName: 'Alice',
      mentionedJids: [ALICE, BOB],
    });
    msg = t.sent.at(-1);
    assert.equal(msg.type, 'image');
    assert.doesNotMatch(msg.caption, /Alice \+ Alice(?:\n|$)/);
    assert.match(msg.caption, /Alice \(@5511999990002\)/);
  } finally {
    await t.cleanup();
  }
});

test('VIP casa de graça com qualquer pessoa e só o lado VIP divorcia sem taxa', async () => {
  const t = await createHarness();
  try {
    t.db.addVip(ALICE);
    await t.handle('!casar @bob', { senderJid: ALICE, senderName: 'Alice', mentionedJids: [BOB] });
    assert.match(t.sent.at(-1).text, /Casamento VIP/i);
    assert.match(t.sent.at(-1).text, /grátis/i);

    await t.handle('!aceitar @alice', {
      senderJid: BOB,
      senderName: 'Bob',
      mentionedJids: [ALICE],
    });
    assert.equal(t.db.areMarried(ALICE, BOB), true);
    assert.equal(t.db.getProfile(GROUP_A, ALICE).coins, 0);
    assert.equal(t.db.getProfile(GROUP_A, BOB).coins, 0);
    assert.match(t.sent.at(-1).caption, /Casamento VIP/i);

    // Não-VIP sem saldo não consegue divorciar (precisa pagar 150).
    await t.handle('!divorcio', { senderJid: BOB, senderName: 'Bob' });
    assert.match(t.sent.at(-1).text, /150 moedas/);
    assert.match(t.sent.at(-1).text, /VIP/);
    assert.equal(t.db.areMarried(ALICE, BOB), true);

    // O lado VIP divorcia de graça.
    await t.handle('!divorcio', { senderJid: ALICE, senderName: 'Alice' });
    assert.equal(t.db.areMarried(ALICE, BOB), false);
    assert.match(t.sent.at(-1).text, /DIVÓRCIO REALIZADO/);
    assert.match(t.sent.at(-1).text, /grátis \(benefício VIP/i);
    assert.equal(t.db.getProfile(GROUP_A, ALICE).coins, 0);
  } finally {
    await t.cleanup();
  }
});

test('não-VIP com saldo continua pagando 150 ao divorciar de alguém VIP', async () => {
  const t = await createHarness();
  try {
    t.db.addVip(BOB);
    t.db.addRewards(GROUP_A, ALICE, { coins: 500, xp: 0 });
    t.db.addRewards(GROUP_A, BOB, { coins: 0, xp: 0 });
    await t.handle('!casar @bob', { senderJid: ALICE, senderName: 'Alice', mentionedJids: [BOB] });
    assert.match(t.sent.at(-1).text, /Casamento VIP/i);
    await t.handle('!aceitar @alice', {
      senderJid: BOB,
      senderName: 'Bob',
      mentionedJids: [ALICE],
    });
    assert.equal(t.db.areMarried(ALICE, BOB), true);
    assert.equal(t.db.getProfile(GROUP_A, ALICE).coins, 500);

    await t.handle('!divorcio', { senderJid: ALICE, senderName: 'Alice' });
    assert.equal(t.db.areMarried(ALICE, BOB), false);
    assert.equal(t.db.getProfile(GROUP_A, ALICE).coins, 350);
    assert.match(t.sent.at(-1).text, /150 moedas/);
  } finally {
    await t.cleanup();
  }
});
