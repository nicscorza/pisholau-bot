import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { createCanvas, loadImage } from '@napi-rs/canvas';

const OWNER = '5511999999999@s.whatsapp.net';
const SENDER = '5521888888888@s.whatsapp.net';
const RECIPIENT = '5531777777777@s.whatsapp.net';
const LID_RECIPIENT = '256740427841637@lid';
const GROUP = 'vip@g.us';
process.env.OWNER_JID = OWNER;

const { createDatabase, hasVipAccess } = await import('../src/db/database.js');
const { GameManager } = await import('../src/core/gameManager.js');
const { createRouter } = await import('../src/core/router.js');
const { games } = await import('../src/games/index.js');

function createHarness() {
  const db = createDatabase(':memory:');
  const sent = [];
  let downloadedImage = null;
  const router = createRouter({ games, gameManager: new GameManager(), db, cooldownMs: 0 });
  const send = (text, senderJid = SENDER, mentionedJids = []) => router.handle({
    transport: {
      sendText: async (_group, message, mentions = []) => sent.push({ message, mentions }),
      sendImage: async (_group, image, message, mentions = []) =>
        sent.push({ type: 'image', image, message, mentions }),
      downloadImage: async () => downloadedImage,
    },
    groupJid: GROUP,
    senderJid,
    mentionedJids,
    text,
    msg: { message: {} },
    isAdmin: async () => true,
  });
  return {
    db,
    sent,
    send,
    setDownloadedImage(image) {
      downloadedImage = image;
    },
  };
}

test('usuário comum não pode conceder VIP, moedas ou usar background customizado', async () => {
  const { db, sent, send } = createHarness();
  await send('!darvip @Bia', SENDER, [RECIPIENT]);
  await send('!dar @Bia 50 10', SENDER, [RECIPIENT]);
  await send('!bgcustom');

  assert.equal(db.isVip(RECIPIENT), false);
  assert.equal(db.getProfile(GROUP, RECIPIENT).coins, 0);
  assert.equal(db.getProfile(GROUP, RECIPIENT).xp, 0);
  assert.match(sent[0].message, /apenas o dono/i);
  assert.match(sent[1].message, /apenas o dono/i);
  assert.match(sent[2].message, /exclusivo para usuários VIP/i);
  db.close();
});

test('dono concede VIP e moedas, e o status aparece como ativo', async () => {
  const { db, sent, send } = createHarness();

  assert.equal(hasVipAccess(db, OWNER), true);
  assert.equal(db.isVip(OWNER), false);
  await send('!darvip @Bia', OWNER, [RECIPIENT]);
  await send('!dar @Bia 50 10', OWNER, [RECIPIENT]);
  await send('!vip', RECIPIENT);

  assert.equal(db.isVip(RECIPIENT), true);
  assert.equal(db.getProfile(GROUP, RECIPIENT).coins, 50);
  assert.equal(db.getProfile(GROUP, RECIPIENT).xp, 10);
  assert.match(sent[0].message, /VIP ativado/);
  assert.match(sent[2].message, /Seu VIP: \*ativo ✅\*/);
  db.close();
});

test('remvip menciona o JID LID removido, assim como darvip', async () => {
  const { db, sent, send } = createHarness();
  db.addVip(LID_RECIPIENT);

  await send('!remvip @nico', OWNER, [LID_RECIPIENT]);

  assert.deepEqual(sent[0].mentions, [LID_RECIPIENT]);
  assert.match(sent[0].message, /VIP removido de @256740427841637/);
  assert.equal(db.isVip(LID_RECIPIENT), false);
  db.close();
});

test('help lista comandos VIP mas não revela comandos exclusivos do dono', async () => {
  const { db, sent, send } = createHarness();
  await send('!help');

  assert.match(sent[0].message, /!vip/);
  assert.match(sent[0].message, /!bgcustom/);
  assert.doesNotMatch(sent[0].message, /!darvip|!dar\b/);
  db.close();
});

test('VIP salva background personalizado em PNG e o exibe no perfil', async () => {
  const { db, sent, send, setDownloadedImage } = createHarness();
  const backgroundId = `custom-${RECIPIENT.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  const backgroundPath = new URL(`../src/assets/backgrounds/${backgroundId}.png`, import.meta.url);
  const canvas = createCanvas(8, 8);
  canvas.getContext('2d').fillStyle = '#22cc44';
  canvas.getContext('2d').fillRect(0, 0, 8, 8);
  setDownloadedImage(canvas.toBuffer('image/png'));
  db.addVip(RECIPIENT);

  try {
    await send('!bgcustom', RECIPIENT);
    assert.equal(db.getEquippedBg(GROUP, RECIPIENT), backgroundId);
    assert.equal(existsSync(backgroundPath), true);
    await send('!perfil', RECIPIENT);
    const card = await loadImage(sent[1].image);
    const renderedCard = createCanvas(card.width, card.height);
    const context = renderedCard.getContext('2d');
    context.drawImage(card, 0, 0);
    assert.deepEqual([...context.getImageData(850, 250, 1, 1).data.slice(0, 3)], [34, 204, 68]);
  } finally {
    rmSync(backgroundPath, { force: true });
    db.close();
  }
});
