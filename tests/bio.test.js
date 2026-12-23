import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDatabase } from '../src/db/database.js';
import { createRouter } from '../src/core/router.js';
import { GameManager } from '../src/core/gameManager.js';
import { games } from '../src/games/index.js';

const GROUP = 'bio@g.us';
const USER = '5511999999999@s.whatsapp.net';

function createHarness() {
  const db = createDatabase(':memory:');
  const sent = [];
  const router = createRouter({ games, gameManager: new GameManager(), db, cooldownMs: 0 });
  const send = (text) => router.handle({
    transport: {
      sendText: async (_group, message) => sent.push(message),
      sendImage: async () => {},
    },
    groupJid: GROUP,
    senderJid: USER,
    senderName: 'Ana',
    text,
  });
  return { db, sent, send };
}

test('bio preserva quebras de linha, limita a 60 caracteres, consulta e limpa', async () => {
  const { db, sent, send } = createHarness();
  try {
    await send('!bio  Minha primeira\nbio ');
    assert.equal(db.getBio(GROUP, USER), 'Minha primeira\nbio');
    assert.match(sent.at(-1), /Bio salva/);

    await send('!bio dois  espaços   seguidos');
    assert.equal(db.getBio(GROUP, USER), 'dois  espaços   seguidos');

    await send(`!bio ${'á'.repeat(65)}`);
    assert.equal(Array.from(db.getBio(GROUP, USER)).length, 60);
    assert.equal(db.getBio(GROUP, USER), 'á'.repeat(60));
    assert.match(sent.at(-1), /limite de 60 caracteres/);

    const emoji = '👩🏽‍🚀';
    await send(`!bio ${emoji.repeat(65)}`);
    assert.equal(db.getBio(GROUP, USER), emoji.repeat(60));
    assert.match(sent.at(-1), /limite de 60 caracteres/);

    await send('!bio');
    assert.match(sent.at(-1), new RegExp(`Sua bio: ${emoji.repeat(60)}`));
    assert.match(sent.at(-1), /!bio limpar/);

    await send('!bio limpar');
    assert.equal(db.getBio(GROUP, USER), '');
    assert.match(sent.at(-1), /bio foi removida/);
  } finally {
    db.close();
  }
});

test('bio preserva símbolos Unicode, emojis e acentos combinantes', async () => {
  const { db, send } = createHarness();
  const bio = 'ྀི ݂ ᣟ ✿ं ๑ 👩🏽‍🚀 e\u0301';
  try {
    await send(`!bio ${bio}`);
    assert.equal(db.getBio(GROUP, USER), bio);
  } finally {
    db.close();
  }
});

test('migra user_profiles existente com os valores padrão das camadas', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'pisholau-bio-migration-'));
  const dbPath = path.join(directory, 'legacy.db');
  const legacyDb = new Database(dbPath);
  legacyDb.exec(`
    CREATE TABLE user_profiles (
      group_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      user_name TEXT,
      coins INTEGER NOT NULL DEFAULT 0,
      xp INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (group_id, user_id)
    );
    INSERT INTO user_profiles (group_id, user_id, user_name, coins)
    VALUES ('${GROUP}', '${USER}', 'Ana', 7);
  `);
  legacyDb.close();

  try {
    const db = createDatabase(dbPath);
    assert.equal(db.getBio(GROUP, USER), '');
    assert.equal(db.getEquippedBg(GROUP, USER), 'default');
    assert.equal(db.getEquippedFrame(GROUP, USER), null);
    assert.equal(db.getEquippedTheme(GROUP, USER), 'padrao');
    assert.equal(db.getProfile(GROUP, USER).coins, 7);
    db.setEquippedBg(GROUP, USER, 'noite');
    db.setEquippedFrame(GROUP, USER, 'ouro');
    db.setEquippedTheme(GROUP, USER, 'purple');
    assert.equal(db.getProfile(GROUP, USER).equipped_bg, 'noite');
    assert.equal(db.getProfile(GROUP, USER).equipped_frame, 'ouro');
    assert.equal(db.getProfile(GROUP, USER).equipped_theme, 'purple');
    db.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
