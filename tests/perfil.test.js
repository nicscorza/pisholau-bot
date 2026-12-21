import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { createDatabase } from '../src/db/database.js';
import { GameManager } from '../src/core/gameManager.js';
import { createRouter } from '../src/core/router.js';
import { games } from '../src/games/index.js';
import { CARD_THEMES, generateProfileCard } from '../src/utils/profileCard.js';

const GROUP = 'perfil@g.us';
const OWNER = '5511999999999@s.whatsapp.net';
const OTHER = '5521888888888@s.whatsapp.net';

function createHarness({ getProfilePictureUrl = async () => null } = {}) {
  const db = createDatabase(':memory:');
  const sent = [];
  const router = createRouter({
    games,
    gameManager: new GameManager(),
    db,
    cooldownMs: 0,
  });
  const send = (text, mentionedJids = []) => router.handle({
    transport: {
      sendText: async (_group, message, mentions = []) => sent.push({ message, mentions }),
      sendImage: async (_group, image, message, mentions = []) =>
        sent.push({ type: 'image', image, message, mentions }),
      getProfilePictureUrl,
    },
    groupJid: GROUP,
    senderJid: OWNER,
    senderName: 'Ana',
    mentionedJids,
    text,
  });
  return { db, sent, send };
}

test('perfil sem registros mostra valores zerados e incentivo para jogar', async () => {
  const { db, sent, send } = createHarness();
  await send('!perfil');

  assert.match(sent[0].message, /\*Ana\*/);
  assert.match(sent[0].message, /Nível 1 — Novato/);
  assert.match(sent[0].message, /▱{10} 0% • 0\/50 XP/);
  assert.match(sent[0].message, /🪙 Moedas: 0/);
  assert.match(sent[0].message, /Total de vitórias: 0/);
  assert.match(sent[0].message, /Ainda não há partidas registradas/);
  assert.deepEqual(sent[0].mentions, [OWNER]);
  db.close();
});

test('perfil separa vitórias individuais de acertos em jogos de grupo', async () => {
  const { db, sent, send } = createHarness();
  db.addWin(GROUP, 'gartic', OWNER, 'Ana');
  db.addWin(GROUP, 'gartic', OWNER, 'Ana');
  db.addWin(GROUP, 'bandeira', OWNER, 'Ana');
  db.addWin(GROUP, 'forca', OWNER, 'Ana');
  db.addWin(GROUP, 'termo', OWNER, 'Ana');
  db.addWin(GROUP, 'milhao', OWNER, 'Ana');

  await send('!profile');

  assert.match(sent[0].message, /🪙 Moedas: 0/);
  assert.match(sent[0].message, /Total de vitórias: 3/);
  assert.match(sent[0].message, /Forca: 1 vitória/);
  assert.match(sent[0].message, /Termo: 1 vitória/);
  assert.match(sent[0].message, /Show do Milhão: 1 vitória/);
  assert.match(sent[0].message, /Gartic: 2 acertos/);
  assert.match(sent[0].message, /Bandeiras: 1 acerto/);
  assert.doesNotMatch(sent[0].message, /Ainda não há partidas registradas/);
  db.close();
});

test('perfil consulta o JID mencionado e só menciona a pessoa consultada', async () => {
  const { db, sent, send } = createHarness();
  db.addWin(GROUP, 'termo', OTHER, 'Bia');

  await send('!perfil @Bia', [OTHER]);

  assert.match(sent[0].message, /Perfil: @5521888888888\n\n/);
  assert.match(sent[0].message, /\*Bia\*/);
  assert.match(sent[0].message, /Total de vitórias: 1/);
  assert.deepEqual(sent[0].mentions, [OTHER]);
  db.close();
});

test('perfil mostra nível, XP, moedas e recordes do grupo', async () => {
  const { db, sent, send } = createHarness();
  db.addRewards(GROUP, OWNER, { coins: 12, xp: 70 });
  db.saveMatchResult(GROUP, 'gartic', 4);

  await send('!perfil');

  assert.match(sent[0].message, /Nível 2 — Novato/);
  assert.match(sent[0].message, /▰▰▰▰▱▱▱▱▱▱ 40% • 20\/50 XP/);
  assert.match(sent[0].message, /🪙 Moedas: 12/);
  assert.match(sent[0].message, /🎖️ \*Recordes do grupo\*\n· Gartic: 4 rodadas/);
  db.close();
});

test('perfil gera PNG válido com avatar e usa o avatar padrão no fallback', async () => {
  const avatar = await readFile(new URL('../src/assets/default-avatar.png', import.meta.url));
  const options = {
    name: 'Ana',
    level: 2,
    title: 'Novato',
    xp: 70,
    xpPercent: 40,
    coins: 12,
    wins: 3,
    bio: 'Jogadora de minigames',
    backgroundId: 'nao-existe',
    frameId: 'nao-existe',
  };
  for (const avatarBufferOrUrl of [avatar, Buffer.from('imagem inválida')]) {
    const card = await generateProfileCard({ ...options, avatarBufferOrUrl });
    const cardWithoutBio = await generateProfileCard({
      ...options,
      avatarBufferOrUrl,
      bio: '',
    });
    assert.ok(Buffer.isBuffer(card));
    assert.notDeepEqual(card, cardWithoutBio);
    assert.deepEqual([...card.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    const decoded = await loadImage(card);
    assert.equal(decoded.width, 900);
    assert.equal(decoded.height, 520);
  }
});

test('perfil aceita background e moldura locais com bio', async () => {
  const assetPath = fileURLToPath(new URL('../src/assets/default-avatar.png', import.meta.url));
  const avatar = await readFile(assetPath);
  const card = await generateProfileCard({
    name: 'Ana',
    avatarBufferOrUrl: avatar,
    level: 2,
    title: 'Novato',
    xp: 70,
    xpPercent: 40,
    coins: 12,
    wins: 3,
    bio: 'Jogadora de minigames',
    backgroundPath: assetPath,
    framePath: assetPath,
  });

  assert.ok(Buffer.isBuffer(card));
  assert.deepEqual([...card.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  const decoded = await loadImage(card);
  assert.equal(decoded.width, 900);
  assert.equal(decoded.height, 520);
  const sourceImage = await loadImage(avatar);
  const sourceCanvas = createCanvas(sourceImage.width, sourceImage.height);
  const sourceContext = sourceCanvas.getContext('2d');
  sourceContext.drawImage(sourceImage, 0, 0);
  const cardCanvas = createCanvas(decoded.width, decoded.height);
  const cardContext = cardCanvas.getContext('2d');
  cardContext.drawImage(decoded, 0, 0);
  assert.deepEqual(
    [...cardContext.getImageData(450, 260, 1, 1).data],
    [
      ...sourceContext.getImageData(
        Math.floor(sourceImage.width / 2),
        Math.floor(sourceImage.height / 2),
        1,
        1,
      ).data,
    ],
  );
});

test('perfil aplica tema configurado no header e aceita alias com fallback escuro', async () => {
  const { db, sent, send } = createHarness();
  const profile = db.getProfile(GROUP, OWNER);
  assert.equal(profile.equipped_theme, 'dark');
  db.setEquippedTheme(GROUP, OWNER, 'red');

  try {
    await send('!perfil');
    const renderPixel = async (card) => {
      const image = await loadImage(card);
      const canvas = createCanvas(image.width, image.height);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(image, 0, 0);
      return [...ctx.getImageData(10, 10, 1, 1).data].slice(0, 3);
    };

    assert.deepEqual(await renderPixel(sent[0].image), [0xa7, 0x19, 0x30]);
    assert.equal(db.getProfile(GROUP, OWNER).equipped_theme, 'red');

    const card = await generateProfileCard({
      name: 'Ana',
      level: 1,
      title: 'Novata',
      xp: 0,
      xpPercent: 0,
      coins: 0,
      wins: 0,
      theme: 'blue',
    });
    assert.deepEqual(
      await renderPixel(card),
      CARD_THEMES.blue.primary.match(/[0-9a-f]{2}/gi).map((channel) => Number.parseInt(channel, 16)),
    );

    const unknownTheme = await generateProfileCard({
      name: 'Ana',
      level: 1,
      title: 'Novata',
      xp: 0,
      xpPercent: 0,
      coins: 0,
      wins: 0,
      themeId: 'inexistente',
    });
    assert.deepEqual(
      await renderPixel(unknownTheme),
      CARD_THEMES.dark.primary.match(/[0-9a-f]{2}/gi).map((channel) => Number.parseInt(channel, 16)),
    );
  } finally {
    db.close();
  }
});

test('perfil renderiza a foto buscada no card e mantém a legenda com menção', async () => {
  const pictureUrl = 'https://example.test/profile.jpg';
  const picture = await readFile(new URL('../src/assets/default-avatar.png', import.meta.url));
  const { db, sent, send } = createHarness({
    getProfilePictureUrl: async (jid) => {
      assert.equal(jid, OWNER);
      return pictureUrl;
    },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.equal(url, pictureUrl);
    return {
      ok: true,
      arrayBuffer: async () => picture.buffer.slice(
        picture.byteOffset,
        picture.byteOffset + picture.byteLength,
      ),
    };
  };

  try {
    await send('!perfil');
    assert.equal(sent[0].type, 'image');
    assert.ok(Buffer.isBuffer(sent[0].image));
    assert.deepEqual([...sent[0].image.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    await loadImage(sent[0].image);
    assert.match(sent[0].message, /^👤 Perfil: @5511999999999\n\n/);
    assert.deepEqual(sent[0].mentions, [OWNER]);
  } finally {
    globalThis.fetch = originalFetch;
    db.close();
  }
});

test('perfil usa avatar padrão quando não há foto ou a consulta falha', async () => {
  for (const getProfilePictureUrl of [
    async () => null,
    async () => { throw new Error('privacidade'); },
  ]) {
    const { db, sent, send } = createHarness({ getProfilePictureUrl });
    try {
      await send('!perfil');
      assert.equal(sent[0].type, 'image');
      assert.ok(Buffer.isBuffer(sent[0].image));
      assert.deepEqual([...sent[0].image.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
      await loadImage(sent[0].image);
      assert.match(sent[0].message, /^👤 Perfil: @5511999999999\n\n/);
    } finally {
      db.close();
    }
  }
});
