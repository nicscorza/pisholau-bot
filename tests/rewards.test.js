import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDatabase } from '../src/db/database.js';

const require = createRequire(import.meta.url);
const termoRespostas = require('../data/termo-respostas.json');

process.env.GARTIC_TIME_SCALE = '0.001';
process.env.BANDEIRA_TIME_SCALE = '0.001';

const [{ forcaGame }, { termoGame }, { milhaoGame }, { garticGame }, { bandeiraGame }] = await Promise.all([
  import('../src/games/forca.js'),
  import('../src/games/termo.js'),
  import('../src/games/milhao.js'),
  import('../src/games/gartic/index.js'),
  import('../src/games/bandeira.js'),
]);

const GROUP = 'rewards@g.us';
const PLAYER = '5511999999999@s.whatsapp.net';

function createSession(type, mode = 'solo') {
  return {
    groupJid: GROUP,
    type,
    mode,
    ownerId: PLAYER,
    data: null,
    state: null,
    ended: false,
    deliver(send) {
      return Promise.resolve(send()).then((result) => result === false ? 'failed' : 'sent');
    },
    startTurn() {},
    stopTurn() {},
    setTimeout(fn, ms) {
      return { fn, ms };
    },
    clearTimer() {},
    end() {
      if (this.ended) return null;
      this.ended = true;
      return this;
    },
  };
}

function createContext(db) {
  const sent = [];
  let imageId = 0;
  return {
    sent,
    ctx: {
      db,
      groupJid: GROUP,
      senderJid: PLAYER,
      senderName: 'Ana',
      prefix: '!',
      key: { remoteJid: GROUP, participant: PLAYER },
      transport: {
        sendText: async (_group, text, mentions = []) => sent.push({ type: 'text', text, mentions }),
        sendImage: async (_group, _image, text, mentions = []) => sent.push({ type: 'image', text, mentions }),
        sendImageAndGetKey: async (_group, _image, text, mentions = []) => {
          sent.push({ type: 'image', text, mentions });
          return { id: `gartic-image-${++imageId}`, fromMe: true };
        },
        react: async () => true,
      },
    },
  };
}

function assertRewards(db, game, coins, xp = 0) {
  const profile = db.getProfile(GROUP, PLAYER);
  assert.equal(profile.coins, coins);
  assert.equal(profile.xp, xp);
  assert.equal(profile.wins[game], 1);
}

test('migra perfil antigo preservando moedas e inicializando XP', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'pisholau-migration-'));
  const dbPath = path.join(directory, 'legacy.db');
  const legacyDb = new Database(dbPath);
  legacyDb.exec(`
    CREATE TABLE user_profiles (
      group_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      user_name TEXT,
      coins INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (group_id, user_id)
    );
    INSERT INTO user_profiles (group_id, user_id, user_name, coins)
    VALUES ('${GROUP}', '${PLAYER}', 'Ana', 37);
  `);
  legacyDb.close();

  try {
    const db = createDatabase(dbPath);
    const profile = db.getProfile(GROUP, PLAYER);
    assert.equal(profile.coins, 37);
    assert.equal(profile.xp, 0);
    db.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('addRewards soma moedas e XP independentemente entre grupos', () => {
  const db = createDatabase(':memory:');
  db.addRewards(GROUP, PLAYER, { coins: 5, xp: 20 });
  db.addRewards(GROUP, PLAYER, { coins: 3, xp: 10 });

  assert.equal(db.getProfile(GROUP, PLAYER).coins, 8);
  assert.equal(db.getProfile(GROUP, PLAYER).xp, 30);
  assert.equal(db.getProfile('outro@g.us', PLAYER).coins, 8);
  assert.equal(db.getProfile('outro@g.us', PLAYER).xp, 30);
  assert.throws(() => db.addRewards(GROUP, PLAYER, { coins: -1 }), RangeError);
  db.close();
});

test('vitórias em Forca e Termo concedem de 75 a 100 moedas e nenhum XP', async () => {
  const db = createDatabase(':memory:');
  const { ctx, sent } = createContext(db);
  const originalRandom = Math.random;
  Math.random = () => 0;
  try {
    const forca = createSession('forca');
    await forcaGame.start(ctx, forca);
    await forcaGame.handleGuess(ctx, forca, forca.state.word, true);
    assertRewards(db, 'forca', 75);
    assert.match(sent.at(-1).text, /🪙 \+75 moedas/);
    assert.doesNotMatch(sent.at(-1).text, /XP/);
    forca.end();

    const termo = createSession('termo');
    await termoGame.start(ctx, termo);
    await termoGame.onMessage({ ...ctx, text: termoRespostas[0] }, termo);
    assertRewards(db, 'termo', 150);
    assert.match(sent.at(-1).text, /🪙 \+75 moedas/);
    assert.doesNotMatch(sent.at(-1).text, /XP/);
    termo.end();
  } finally {
    Math.random = originalRandom;
    db.close();
  }
});

test('Show do Milhão concede 20 a 300 moedas conforme o progresso e nenhum XP', async () => {
  const db = createDatabase(':memory:');
  const { ctx } = createContext(db);
  const session = createSession('milhao');
  const originalTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (callback, ...args) => {
    queueMicrotask(() => callback(...args));
    return 0;
  };
  try {
    await milhaoGame.start(ctx, session);
    for (let question = 0; question < 16; question++) {
      const state = session.data;
      await milhaoGame.onMessage(
        { ...ctx, text: String.fromCharCode(65 + state.question.correctIndex) },
        session,
      );
    }
    assertRewards(db, 'milhao', 300, 0);
  } finally {
    globalThis.setTimeout = originalTimeout;
    session.end();
    db.close();
  }
});

test('cada acerto em Gartic e Bandeiras concede 15 moedas e nenhum XP', async () => {
  const db = createDatabase(':memory:');
  const { ctx, sent } = createContext(db);
  try {
    const gartic = createSession('gartic', 'coop');
    await garticGame.start(ctx, gartic);
    await garticGame.onMessage(
      { ...ctx, text: gartic.data.round.entry.resposta, key: ctx.key },
      gartic,
    );
    assertRewards(db, 'gartic', 15);
    assert.match(sent.at(-2).text, /🪙 \+15 moedas/);
    assert.doesNotMatch(sent.at(-2).text, /XP/);
    gartic.end();

    const bandeira = createSession('bandeira', 'coop');
    await bandeiraGame.start(ctx, bandeira);
    await bandeiraGame.onMessage(
      { ...ctx, text: bandeira.data.round.entry.name, key: ctx.key },
      bandeira,
    );
    assertRewards(db, 'bandeira', 30);
    assert.match(sent.findLast(({ text }) => text?.includes('🪙 +15 moedas')).text, /🪙 \+15 moedas/);
    assert.doesNotMatch(sent.findLast(({ text }) => text?.includes('🪙 +15 moedas')).text, /XP/);
    bandeira.end();
  } finally {
    db.close();
  }
});
