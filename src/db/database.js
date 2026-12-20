// Persistência de vitórias e recordes (SQLite via better-sqlite3).
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS game_wins (
  group_id TEXT NOT NULL,
  game_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  user_name TEXT,
  wins INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (group_id, game_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_game_wins_group_game ON game_wins (group_id, game_id, wins DESC);

CREATE TABLE IF NOT EXISTS game_records (
  group_id TEXT NOT NULL,
  game_id TEXT NOT NULL,
  best_rounds INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT,
  PRIMARY KEY (group_id, game_id)
);

CREATE TABLE IF NOT EXISTS group_settings (
  chat_id TEXT PRIMARY KEY,
  prefix TEXT NOT NULL,
  allow_individual INTEGER NOT NULL DEFAULT 1,
  coop_admin_only INTEGER NOT NULL DEFAULT 0
);
`;

/** Cria o banco. Para começar do zero, remova o arquivo antes de iniciar o bot. */
export function createDatabase(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec(SCHEMA);

  const groupSettingsColumns = new Set(db.pragma('table_info(group_settings)').map((column) => column.name));
  if (!groupSettingsColumns.has('allow_individual')) {
    db.exec('ALTER TABLE group_settings ADD COLUMN allow_individual INTEGER NOT NULL DEFAULT 1');
  }
  if (!groupSettingsColumns.has('coop_admin_only')) {
    db.exec('ALTER TABLE group_settings ADD COLUMN coop_admin_only INTEGER NOT NULL DEFAULT 0');
  }

  const addWin = db.prepare(`
    INSERT INTO game_wins (group_id, game_id, user_id, user_name, wins)
    VALUES (@groupId, @gameId, @userId, @userName, 1)
    ON CONFLICT(group_id, game_id, user_id) DO UPDATE SET
      wins = wins + 1,
      user_name = COALESCE(excluded.user_name, user_name)
  `);

  const gameRanking = db.prepare(`
    SELECT user_id, user_name, wins
    FROM game_wins
    WHERE group_id = ? AND game_id = ?
    ORDER BY wins DESC, user_name ASC
    LIMIT ?
  `);
  const generalRanking = db.prepare(`
    SELECT user_id, MAX(user_name) AS user_name, SUM(wins) AS wins
    FROM game_wins
    WHERE group_id = ?
    GROUP BY user_id
    ORDER BY wins DESC, user_name ASC
    LIMIT ?
  `);

  const getRecordStmt = db.prepare(
    'SELECT best_rounds, updated_at FROM game_records WHERE group_id = ? AND game_id = ?',
  );
  const upsertRecord = db.prepare(`
    INSERT INTO game_records (group_id, game_id, best_rounds, updated_at)
    VALUES (@groupId, @gameId, @rounds, @now)
    ON CONFLICT(group_id, game_id) DO UPDATE SET
      updated_at = CASE WHEN excluded.best_rounds > best_rounds THEN excluded.updated_at ELSE updated_at END,
      best_rounds = MAX(best_rounds, excluded.best_rounds)
  `);
  const getGroupSettingsStmt = db.prepare(
    'SELECT prefix, allow_individual, coop_admin_only FROM group_settings WHERE chat_id = ?',
  );
  const setGroupSettingsStmt = db.prepare(`
    INSERT INTO group_settings (chat_id, prefix, allow_individual, coop_admin_only)
    VALUES (@chatId, @prefix, @allowIndividual, @coopAdminOnly)
    ON CONFLICT(chat_id) DO UPDATE SET
      prefix = excluded.prefix,
      allow_individual = excluded.allow_individual,
      coop_admin_only = excluded.coop_admin_only
  `);
  const groupPrefixCache = new Map();

  const saveMatch = db.transaction((groupId, gameId, rounds) => {
    const prev = getRecordStmt.get(groupId, gameId);
    const prevRounds = prev?.best_rounds ?? 0;
    if (rounds > 0) {
      upsertRecord.run({ groupId, gameId, rounds, now: new Date().toISOString() });
    }
    return {
      prev: { rounds: prevRounds },
      record: { rounds: Math.max(prevRounds, rounds) },
      newRoundsRecord: rounds > prevRounds,
    };
  });

  function setGroupSettings(chatId, settings, defaultPrefix = '!') {
    const current = getGroupSettingsStmt.get(chatId) ?? {
      prefix: null,
      allow_individual: 1,
      coop_admin_only: 0,
    };
    const prefix = settings.prefix ?? current.prefix ?? defaultPrefix;
    setGroupSettingsStmt.run({
      chatId,
      prefix,
      allowIndividual: settings.allow_individual ?? current.allow_individual,
      coopAdminOnly: settings.coop_admin_only ?? current.coop_admin_only,
    });
    groupPrefixCache.set(chatId, prefix);
  }

  return {
    addWin(groupId, gameId, userId, userName) {
      addWin.run({ groupId, gameId, userId, userName: userName ?? null });
    },
    getRanking(groupId, gameId = null, limit = 10) {
      return gameId
        ? gameRanking.all(groupId, gameId, limit)
        : generalRanking.all(groupId, limit);
    },
    /** Registra o recorde de sequência de um jogo e informa se foi superado. */
    saveMatchResult(groupId, gameId, rounds) {
      return saveMatch(groupId, gameId, rounds);
    },
    getRecord(groupId, gameId) {
      return getRecordStmt.get(groupId, gameId) ?? null;
    },
    getGroupPrefix(chatId) {
      if (groupPrefixCache.has(chatId)) return groupPrefixCache.get(chatId);
      const prefix = getGroupSettingsStmt.get(chatId)?.prefix ?? null;
      groupPrefixCache.set(chatId, prefix);
      return prefix;
    },
    setGroupPrefix(chatId, prefix) {
      setGroupSettings(chatId, { prefix });
    },
    getGroupSettings(chatId) {
      return getGroupSettingsStmt.get(chatId) ?? {
        prefix: null,
        allow_individual: 1,
        coop_admin_only: 0,
      };
    },
    setGroupSettings(chatId, settings, defaultPrefix = '!') {
      setGroupSettings(chatId, settings, defaultPrefix);
    },
    close() {
      db.close();
    },
  };
}
