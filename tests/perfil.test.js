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
  const send = (text, mentionedJids = [], groupJid = GROUP, senderJid = OWNER, senderName = 'Ana') => router.handle({
    transport: {
      sendText: async (_group, message, mentions = []) => sent.push({ message, mentions }),
      sendImage: async (_group, image, message, mentions = []) =>
        sent.push({ type: 'image', image, message, mentions }),
      getProfilePictureUrl,
    },
    groupJid,
    senderJid,
    senderName,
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
  assert.match(sent[0].message, /░{10} 0% • 0\/100 XP/);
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
  db.addWin('outro@g.us', 'termo', OWNER, 'Ana');

  await send('!profile');

  assert.match(sent[0].message, /🪙 Moedas: 0/);
  assert.match(sent[0].message, /Total de vitórias: 4/);
  assert.match(sent[0].message, /Forca: 1 vitória/);
  assert.match(sent[0].message, /Termo: 2 vitórias/);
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

test('perfil usa Jogador para LID sem nome salvo e persiste o pushName do remetente', async () => {
  const { db, sent, send } = createHarness();
  const lid = '256740427841637@lid';

  await send('!perfil @LID', [lid]);
  assert.match(sent[0].message, /\n\n\*Jogador\*/);
  assert.doesNotMatch(sent[0].message, /\*256740427841637\*/);

  await send('!perfil', [], GROUP, lid, '  Nico  ');
  assert.equal(db.getProfile(GROUP, lid).user_name, 'Nico');
  assert.match(sent[1].message, /\*Nico\*/);
  db.close();
});

test('perfil preserva caracteres Unicode especiais no nome salvo e renderizado', async () => {
  const { db, sent, send } = createHarness();
  const name = 'ྀི݂ᣟ✿ं๑e\u0301👩🏽‍🚀';
  try {
    await send('!perfil', [], GROUP, OWNER, name);

    assert.equal(db.getProfile(GROUP, OWNER).user_name, name);
    assert.ok(sent[0].message.includes(`*${name}*`));
    assert.ok(Buffer.isBuffer(sent[0].image));
    await loadImage(sent[0].image);
  } finally {
    db.close();
  }
});

test('perfil mostra nível, XP, moedas e recordes do grupo', async () => {
  const { db, sent, send } = createHarness();
  db.addRewards(GROUP, OWNER, { coins: 12, xp: 70 });
  db.saveMatchResult(GROUP, 'gartic', 4);

  await send('!perfil');

  assert.match(sent[0].message, /Nível 1 — Novato/);
  assert.match(sent[0].message, /█{7}░{3} 70% • 70\/100 XP/);
  assert.match(sent[0].message, /🪙 Moedas: 12/);
  assert.match(sent[0].message, /🎖️ \*Recordes do grupo\*\n· Gartic: 4 rodadas/);
  db.close();
});

test('perfil, economia, bio e loja são compartilhados entre grupos pelo usuário', async () => {
  const groupA = 'grupo-a@g.us';
  const groupB = 'grupo-b@g.us';
  const { db, sent, send } = createHarness();
  try {
    db.addRewards(groupA, OWNER, { coins: 2000, xp: 70 });
    db.saveMatchResult(groupA, 'gartic', 4);
    db.addWin(groupA, 'forca', OWNER, 'Ana');
    await send('!bio Perfil global', [], groupA);
    await send('!comprar blue', [], groupA);
    await send('!comprar dica', [], groupA);

    await send('!perfil', [], groupB);
    const profile = db.getProfile(groupB, OWNER);
    assert.equal(profile.coins, 470);
    assert.equal(profile.xp, 70);
    assert.equal(profile.bio, 'Perfil global');
    assert.equal(profile.equipped_theme, 'blue');
    assert.equal(profile.equipped_bg, 'default');
    assert.equal(profile.wins.forca, 1);
    assert.equal(profile.records.gartic, undefined);
    assert.equal(db.getRanking(groupA, 'forca').length, 1);
    assert.equal(db.getRanking(groupB, 'forca').length, 0);
    assert.equal(db.getBio(groupB, OWNER), 'Perfil global');
    assert.equal(db.getEquippedTheme(groupB, OWNER), 'blue');
    assert.equal(db.hasUserItem(groupB, OWNER, 'blue'), true);
    assert.equal(db.hasUserItem(groupB, OWNER, 'noite-neon'), false);
    assert.deepEqual(db.getInventory(groupB, OWNER), { hints: 1, skips: 0 });
    assert.match(sent[3].message, /Nível 1 — Novato/);
    assert.match(sent[3].message, /🪙 Moedas: 470/);
    await send('!loja', [], groupB);
    assert.match(sent[4].message, /blue.*✅ Comprado/);
  } finally {
    db.close();
  }
});

test('temas identifica o padrão, temas pagos e o tema já adquirido/equipado', async () => {
  const { db, sent, send } = createHarness();
  try {
    db.addRewards(GROUP, OWNER, { coins: 1500 });
    db.purchaseItem(GROUP, OWNER, 'purple', 1500);
    db.setEquippedTheme(GROUP, OWNER, 'purple');
    await send('!temas');

    for (const theme of Object.keys(CARD_THEMES)) {
      assert.match(sent[0].message, new RegExp(`• ${theme}`));
    }
    assert.match(sent[0].message, /• padrao.*Grátis \/ liberado \(padrão\)/);
    assert.match(sent[0].message, /• purple — equipado · ✅ Já possui/);
    assert.match(sent[0].message, /• blue.*1500 moedas/);
    assert.match(sent[0].message, /!ver <tema>/);
    assert.match(sent[0].message, /!comprar <id>/);
  } finally {
    db.close();
  }
});

test('temas novos mantêm suas cores e podem ser listados e equipados por ID', async () => {
  const expectedThemes = {
    padrao: {
      primary: '#111827',
      secondary: '#334155',
      text: '#f8fafc',
      accent: '#a78bfa',
    },
    dark: {
      primary: '#000000',
      secondary: '#27272A',
      text: '#FFFFFF',
      accent: '#A1A1AA',
    },
    branco: {
      primary: '#FFFFFF',
      secondary: '#E4E4E7',
      text: '#000000',
      accent: '#52525B',
    },
    rosa_bebe: {
      primary: '#FCE4EC',
      secondary: '#F48FB1',
      text: '#4A2333',
      accent: '#885469',
    },
    lilas: {
      primary: '#EFE7FA',
      secondary: '#B39DDB',
      text: '#31214F',
      accent: '#69568C',
    },
    azul_bebe: {
      primary: '#E3F2FD',
      secondary: '#81D4FA',
      text: '#16364D',
      accent: '#4B6E87',
    },
    vinho: {
      primary: '#2B0D16',
      secondary: '#8E244D',
      text: '#FDF2F5',
      accent: '#D4A5B5',
    },
    bordo: {
      primary: '#3B0A14',
      secondary: '#A31637',
      text: '#FFF1F2',
      accent: '#E0B1B8',
    },
    noite: {
      primary: '#0F172A',
      secondary: '#38BDF8',
      text: '#F1F5F9',
      accent: '#94A3B8',
    },
  };
  const { db, sent, send } = createHarness();
  try {
    for (const [themeId, colors] of Object.entries(expectedThemes)) {
      assert.deepEqual(CARD_THEMES[themeId], colors);
    }

    db.addRewards(GROUP, OWNER, { coins: 1800 });
    await send('!temas');
    for (const themeId of Object.keys(expectedThemes)) {
      assert.match(sent[0].message, new RegExp(`• ${themeId}`));
    }

    await send('!comprar rosa_bebe');
    await send('!tema rosa_bebe');
    assert.equal(db.getEquippedTheme(GROUP, OWNER), 'rosa_bebe');
    assert.match(sent[2].message, /Tema \*rosa_bebe\* equipado/);
  } finally {
    db.close();
  }
});

test('tema equipa um tema válido para o usuário no grupo', async () => {
  const { db, sent, send } = createHarness();
  try {
    db.addRewards(GROUP, OWNER, { coins: 1500 });
    await send('!comprar blue');
    await send('!tema blue');

    assert.equal(db.getEquippedTheme(GROUP, OWNER), 'blue');
    assert.match(sent[1].message, /Tema \*blue\* equipado/);
  } finally {
    db.close();
  }
});

test('tema padrão equipa gratuitamente e tema bloqueado não pode ser equipado', async () => {
  const { db, sent, send } = createHarness();
  try {
    await send('!tema default');
    assert.equal(db.getEquippedTheme(GROUP, OWNER), 'padrao');
    assert.match(sent[0].message, /Tema \*padrao\* equipado/);

    await send('!tema vinho');
    assert.equal(db.getEquippedTheme(GROUP, OWNER), 'padrao');
    assert.match(sent[1].message, /Compre por 2200 moedas/);
  } finally {
    db.close();
  }
});

test('prévia aceita o nome de exibição do tema além do ID', async () => {
  const { db, sent, send } = createHarness();
  try {
    await send('!ver vermelho');
    assert.equal(sent[0].type, 'image');
    assert.match(sent[0].message, /Vermelho \(\*red\*\)/);
  } finally {
    db.close();
  }
});

test('tema inválido ou ausente mostra o uso correto e não altera o tema', async () => {
  const { db, sent, send } = createHarness();
  try {
    await send('!tema gold');

    assert.equal(db.getEquippedTheme(GROUP, OWNER), 'padrao');
    assert.match(sent[0].message, /Uso correto: \*!tema <id>\*/);
    assert.match(sent[0].message, /\*!temas\*/);

    await send('!tema');
    assert.match(sent[1].message, /Uso correto: \*!tema <id>\*/);
    assert.match(sent[1].message, /\*!temas\*/);
  } finally {
    db.close();
  }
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
    backgroundId: 'noite-neon',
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

test('card usa texto escuro em temas claros e texto claro em temas escuros', async () => {
  const options = {
    name: 'Teste',
    avatarBufferOrUrl: await readFile(new URL('../src/assets/default-avatar.png', import.meta.url)),
    level: 2,
    title: 'Novato',
    xp: 70,
    xpPercent: 40,
    coins: 12,
    wins: 3,
    bio: 'Bio com ✿ं e acento e\u0301',
  };
  const hasTextColorInRegion = async (card, region, isDark) => {
    const image = await loadImage(card);
    const canvas = createCanvas(image.width, image.height);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0);
    const { x, y, width, height } = region;
    const pixels = ctx.getImageData(x, y, width, height).data;
    for (let index = 0; index < pixels.length; index += 4) {
      const [red, green, blue] = pixels.slice(index, index + 3);
      if (isDark ? red < 100 && green < 100 && blue < 100 : red > 220 && green > 220 && blue > 220) {
        return true;
      }
    }
    return false;
  };
  const regions = [
    { x: 175, y: 20, width: 440, height: 45 },
    { x: 175, y: 65, width: 440, height: 40 },
    { x: 650, y: 25, width: 112, height: 30 },
    { x: 30, y: 410, width: 840, height: 60 },
    { x: 30, y: 480, width: 840, height: 20 },
  ];

  for (const themeId of ['rosa_bebe', 'lilas', 'azul_bebe']) {
    const card = await generateProfileCard({ ...options, themeId });
    for (const region of regions) {
      assert.equal(await hasTextColorInRegion(card, region, true), true, `${themeId}: ${JSON.stringify(region)}`);
    }
  }

  const darkCard = await generateProfileCard({ ...options, themeId: 'dark' });
  for (const region of regions) {
    assert.equal(await hasTextColorInRegion(darkCard, region, false), true, `dark: ${JSON.stringify(region)}`);
  }
});

test('card mantém os espaços seguidos na bio ao renderizar', async () => {
  const options = {
    name: 'Teste',
    avatarBufferOrUrl: await readFile(new URL('../src/assets/default-avatar.png', import.meta.url)),
    level: 2,
    title: 'Novato',
    xp: 70,
    xpPercent: 40,
    coins: 12,
    wins: 3,
    themeId: 'padrao',
  };
  const singleSpace = await generateProfileCard({ ...options, bio: 'dois espaços' });
  const repeatedSpaces = await generateProfileCard({ ...options, bio: 'dois  espaços' });
  assert.notDeepEqual(repeatedSpaces, singleSpace);
});

test('perfil aplica tema configurado no header e aceita alias com fallback escuro', async () => {
  const { db, sent, send } = createHarness();
  const profile = db.getProfile(GROUP, OWNER);
  assert.equal(profile.equipped_theme, 'padrao');
  db.addRewards(GROUP, OWNER, { coins: 100 });
  assert.deepEqual(db.purchaseItem(GROUP, OWNER, 'red', 100), { purchased: true });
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
      CARD_THEMES.padrao.primary.match(/[0-9a-f]{2}/gi).map((channel) => Number.parseInt(channel, 16)),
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
