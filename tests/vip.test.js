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
  const send = (text, senderJid = SENDER, mentionedJids = [], admin = true) => router.handle({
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
    isGroup: true,
    isAdmin: async () => admin,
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

test('VIP equipa temas diretamente, não grava compras grátis e perde acesso ao deixar de ser VIP', async () => {
  const { db, sent, send } = createHarness();
  db.addRewards(GROUP, SENDER, { coins: 100 });
  await send('!comprar blue');
  db.addVip(SENDER);
  db.addRewards(GROUP, SENDER, { coins: 150 });

  await send('!temas');
  await send('!loja');
  await send('!comprar vinho');
  await send('!tema vinho');
  await send('!temas');

  assert.match(sent[1].message, /• padrao.*Liberado \(VIP\)/);
  assert.match(sent[1].message, /• dark.*Liberado \(VIP\)/);
  assert.match(sent[1].message, /• branco.*Liberado \(VIP\)/);
  assert.match(sent[1].message, /• red.*Liberado \(VIP\)/);
  assert.match(sent[2].message, /• \*padrao\*.*Liberado \(VIP\).*Grátis/);
  assert.match(sent[2].message, /• \*dark\*.*Liberado \(VIP\)/);
  assert.match(sent[2].message, /• \*branco\*.*Liberado \(VIP\)/);
  assert.match(sent[2].message, /• \*red\*.*Liberado \(VIP\)/);
  assert.match(sent[3].message, /todos os temas liberados.*!tema vinho/);
  assert.match(sent[4].message, /Tema \*vinho\* equipado/);
  assert.equal(db.getEquippedTheme(GROUP, SENDER), 'vinho');
  assert.equal(db.hasUserItem(GROUP, SENDER, 'vinho'), false);
  assert.equal(db.hasUserItem(GROUP, SENDER, 'blue'), true);
  assert.equal(db.getProfile(GROUP, SENDER).coins, 150);

  db.removeVip(SENDER);
  await send('!temas');
  await send('!tema vinho');
  await send('!perfil');
  await send('!tema blue');
  await send('!perfil');

  assert.match(sent[6].message, /• padrao — equipado · ✅ Grátis \/ liberado \(padrão\)/);
  assert.match(sent[6].message, /• vinho.*100 moedas/);
  assert.match(sent[7].message, /Compre por 100 moedas/);
  assert.equal(sent[8].type, 'image');
  const image = await loadImage(sent[8].image);
  const card = createCanvas(image.width, image.height);
  card.getContext('2d').drawImage(image, 0, 0);
  assert.deepEqual([...card.getContext('2d').getImageData(10, 10, 1, 1).data.slice(0, 3)], [17, 24, 39]);
  assert.match(sent[9].message, /Tema \*blue\* equipado/);
  const blueImage = await loadImage(sent[10].image);
  const blueCard = createCanvas(blueImage.width, blueImage.height);
  blueCard.getContext('2d').drawImage(blueImage, 0, 0);
  assert.deepEqual([...blueCard.getContext('2d').getImageData(10, 10, 1, 1).data.slice(0, 3)], [30, 58, 138]);
  assert.equal(db.hasUserItem(GROUP, SENDER, 'vinho'), false);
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

test('help oculta comandos do dono para usuários e admins, mas os mostra ao dono', async () => {
  const { db, sent, send } = createHarness();
  await send('!help', SENDER, [], false);
  await send('!help', '5541999999999@s.whatsapp.net');

  for (const { message } of sent.slice(0, 2)) {
    assert.match(message, /!vip/);
    assert.match(message, /!foto/);
    assert.match(message, /!bg\b/);
    assert.doesNotMatch(message, /!bgcustom/);
    assert.doesNotMatch(message, /👑 \*Dono do Bot\*/);
    assert.doesNotMatch(message, /!darvip|!remvip|!dar\b/);
  }

  await send('!help', OWNER);
  assert.match(sent[2].message, /👑 \*Dono do Bot\*/);
  assert.match(sent[2].message, /!darvip @pessoa — concede VIP/);
  assert.match(sent[2].message, /!remvip @pessoa — remove VIP/);
  assert.match(sent[2].message, /!dar @pessoa <moedas> \[xp\] — adiciona moedas e\/ou XP/);
  db.close();
});

test('help usa o prefixo configurado e descreve os comandos por seção', async () => {
  const { db, sent, send } = createHarness();
  db.setGroupPrefix(GROUP, '#');
  await send('#ajuda');

  assert.match(sent[0].message, /_Cooperativos:_\n• #gartic — acertem desenhos até o tempo acabar/);
  assert.match(sent[0].message, /#bandeira \(#bandeiras\/#flag\/#flags\) — acertem bandeiras/);
  assert.match(sent[0].message, /_Individuais:_/);
  assert.match(sent[0].message, /#showdomilhao \(#show\/#milhao\) — 16 perguntas até R\$ 1 milhão/);
  assert.match(sent[0].message, /#dica — pede uma dica · #pular — pula a rodada/);
  assert.match(sent[0].message, /#fig \[modo\] \(#s\/#sticker\) — cria figurinha/);
  assert.match(sent[0].message, /#renomear \/ #rename — muda/);
  assert.match(sent[0].message, /#perfil \[@pessoa\] — mostra seu card e estatísticas/);
  assert.match(sent[0].message, /#individuais on\/off — liga\/desliga jogos individuais/);
  assert.match(sent[0].message, /#ajuda \/ #help \/ #menu — mostra esta mensagem/);
  assert.doesNotMatch(sent[0].message, /!(?:gartic|bandeira|showdomilhao|fig)\b/);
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
    await send('!bg', RECIPIENT);
    assert.equal(db.getEquippedBg(GROUP, RECIPIENT), backgroundId);
    assert.equal(existsSync(backgroundPath), true);
    await send('!perfil', RECIPIENT);
    const card = await loadImage(sent[1].image);
    const renderedCard = createCanvas(card.width, card.height);
    const context = renderedCard.getContext('2d');
    context.drawImage(card, 0, 0);
    assert.deepEqual([...context.getImageData(850, 250, 1, 1).data.slice(0, 3)], [34, 204, 68]);
    await send('!bgcustom', RECIPIENT);
    assert.match(sent.at(-1).message, /background personalizado foi salvo e equipado/);
    assert.equal(db.getEquippedBg(GROUP, RECIPIENT), backgroundId);
  } finally {
    rmSync(backgroundPath, { force: true });
    db.close();
  }
});
