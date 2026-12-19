// Persistência de pontuação (SQLite via better-sqlite3, API síncrona = sem race conditions).
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS scores (
  group_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  user_name TEXT,
  points INTEGER DEFAULT 0,
  wins INTEGER DEFAULT 0,
  PRIMARY KEY (group_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_scores_group_points ON scores (group_id, points DESC);

-- Recordes do modo sobrevivência (um registro por grupo).
CREATE TABLE IF NOT EXISTS group_records (
  group_id TEXT PRIMARY KEY,
  best_rounds INTEGER NOT NULL DEFAULT 0, -- maior sequência de rodadas concluídas numa partida
  best_points INTEGER NOT NULL DEFAULT 0, -- maior pontuação total do grupo numa partida
  updated_at TEXT
);
`;

/** Cria (e migra) o banco. Use ':memory:' em testes/mock. */
export function createDatabase(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec(SCHEMA);

  // UPSERT: cria o jogador ou soma pontos/vitórias; atualiza o nome mais recente.
  const upsert = db.prepare(`
    INSERT INTO scores (group_id, user_id, user_name, points, wins)
    VALUES (@groupId, @userId, @userName, @points, @wins)
    ON CONFLICT(group_id, user_id) DO UPDATE SET
      points    = points + excluded.points,
      wins      = wins + excluded.wins,
      user_name = COALESCE(excluded.user_name, user_name)
  `);

  const ranking = db.prepare(`
    SELECT user_id, user_name, points, wins
    FROM scores
    WHERE group_id = ?
    ORDER BY points DESC, wins DESC, user_name ASC
    LIMIT ?
  `);

  const getRecordStmt = db.prepare('SELECT best_rounds, best_points, updated_at FROM group_records WHERE group_id = ?');
  const upsertRecord = db.prepare(`
    INSERT INTO group_records (group_id, best_rounds, best_points, updated_at)
    VALUES (@groupId, @rounds, @points, @now)
    ON CONFLICT(group_id) DO UPDATE SET
      updated_at  = CASE WHEN excluded.best_rounds > best_rounds OR excluded.best_points > best_points
                         THEN excluded.updated_at ELSE updated_at END,
      best_rounds = MAX(best_rounds, excluded.best_rounds),
      best_points = MAX(best_points, excluded.best_points)
  `);

  // Leitura + escrita na mesma transação: o resultado "bateu recorde?" é consistente.
  const saveMatch = db.transaction((groupId, rounds, points) => {
    const prev = getRecordStmt.get(groupId);
    const prevRounds = prev?.best_rounds ?? 0;
    const prevPoints = prev?.best_points ?? 0;
    if (rounds > 0 || points > 0) {
      upsertRecord.run({ groupId, rounds, points, now: new Date().toISOString() });
    }
    return {
      prev: { rounds: prevRounds, points: prevPoints },
      record: { rounds: Math.max(prevRounds, rounds), points: Math.max(prevPoints, points) },
      newRoundsRecord: rounds > prevRounds,
      newPointsRecord: points > prevPoints,
    };
  });

  return {
    addPoints(groupId, userId, userName, points, { win = true } = {}) {
      upsert.run({ groupId, userId, userName: userName ?? null, points, wins: win ? 1 : 0 });
    },
    getRanking(groupId, limit = 10) {
      return ranking.all(groupId, limit);
    },
    /** Registra o resultado de uma partida e informa se algum recorde foi batido. */
    saveMatchResult(groupId, rounds, points) {
      return saveMatch(groupId, rounds, points);
    },
    getRecord(groupId) {
      return getRecordStmt.get(groupId) ?? null;
    },
    close() {
      db.close();
    },
  };
}
