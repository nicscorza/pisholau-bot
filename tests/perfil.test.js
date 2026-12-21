import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadImage } from '@napi-rs/canvas';
import { createDatabase } from '../src/db/database.js';
import { GameManager } from '../src/core/gameManager.js';
import { createRouter } from '../src/core/router.js';
import { games } from '../src/games/index.js';
import { generateProfileCard } from '../src/utils/profileCard.js';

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
