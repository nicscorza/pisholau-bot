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

CREATE TABLE IF NOT EXISTS user_profiles (
  group_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  user_name TEXT,
  coins INTEGER NOT NULL DEFAULT 0,
  xp INTEGER NOT NULL DEFAULT 0,
  bio TEXT NOT NULL DEFAULT '',
  equipped_bg TEXT NOT NULL DEFAULT 'default',
  equipped_frame TEXT DEFAULT NULL,
  equipped_theme TEXT NOT NULL DEFAULT 'dark',
  PRIMARY KEY (group_id, user_id)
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

  const profileColumns = new Set(db.pragma('table_info(user_profiles)').map((column) => column.name));
  if (!profileColumns.has('coins')) {
    db.exec('ALTER TABLE user_profiles ADD COLUMN coins INTEGER NOT NULL DEFAULT 0');
  }
  if (!profileColumns.has('xp')) {
    db.exec('ALTER TABLE user_profiles ADD COLUMN xp INTEGER NOT NULL DEFAULT 0');
  }
  if (!profileColumns.has('bio')) {
    db.exec("ALTER TABLE user_profiles ADD COLUMN bio TEXT NOT NULL DEFAULT ''");
  }
  if (!profileColumns.has('equipped_bg')) {
    db.exec("ALTER TABLE user_profiles ADD COLUMN equipped_bg TEXT NOT NULL DEFAULT 'default'");
  }
  if (!profileColumns.has('equipped_frame')) {
    db.exec('ALTER TABLE user_profiles ADD COLUMN equipped_frame TEXT DEFAULT NULL');
  }
  if (!profileColumns.has('equipped_theme')) {
    db.exec("ALTER TABLE user_profiles ADD COLUMN equipped_theme TEXT NOT NULL DEFAULT 'dark'");
  }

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
  const upsertProfile = db.prepare(`
    INSERT INTO user_profiles (group_id, user_id, user_name)
    VALUES (@groupId, @userId, @userName)
    ON CONFLICT(group_id, user_id) DO UPDATE SET
      user_name = COALESCE(excluded.user_name, user_profiles.user_name)
  `);
  const addRewardsStmt = db.prepare(`
    INSERT INTO user_profiles (group_id, user_id, coins, xp)
    VALUES (@groupId, @userId, @coins, @xp)
    ON CONFLICT(group_id, user_id) DO UPDATE SET
      coins = user_profiles.coins + excluded.coins,
      xp = user_profiles.xp + excluded.xp
  `);
  function normalizeRewards(rewards = {}) {
    if (!rewards || typeof rewards !== 'object' || Array.isArray(rewards)) {
      throw new TypeError('rewards deve ser um objeto com moedas e XP');
    }
    const coins = rewards.coins ?? 0;
    const xp = rewards.xp ?? 0;
    if (!Number.isSafeInteger(coins) || coins < 0 || !Number.isSafeInteger(xp) || xp < 0) {
      throw new RangeError('moedas e XP devem ser inteiros não negativos');
    }
    return { coins, xp };
  }
  const addWinAndProfile = db.transaction((groupId, gameId, userId, userName, rewards) => {
    addWin.run({ groupId, gameId, userId, userName: userName ?? null });
    upsertProfile.run({ groupId, userId, userName: userName ?? null });
    if (rewards) {
      addRewardsStmt.run({ groupId, userId, ...rewards });
    }
  });
  const getProfileStmt = db.prepare(`
    SELECT game_id, SUM(wins) AS wins, MAX(user_name) AS user_name
    FROM game_wins
    WHERE group_id = ? AND user_id = ?
    GROUP BY game_id
  `);
  const getUserProfileStmt = db.prepare(`
    SELECT user_name, coins, xp, bio, equipped_bg, equipped_frame, equipped_theme
    FROM user_profiles
    WHERE group_id = ? AND user_id = ?
  `);
  const setBioStmt = db.prepare(`
    INSERT INTO user_profiles (group_id, user_id, bio)
    VALUES (@groupId, @userId, @value)
    ON CONFLICT(group_id, user_id) DO UPDATE SET bio = excluded.bio
  `);
  const setEquippedBgStmt = db.prepare(`
    INSERT INTO user_profiles (group_id, user_id, equipped_bg)
    VALUES (@groupId, @userId, @value)
    ON CONFLICT(group_id, user_id) DO UPDATE SET equipped_bg = excluded.equipped_bg
  `);
  const setEquippedFrameStmt = db.prepare(`
    INSERT INTO user_profiles (group_id, user_id, equipped_frame)
    VALUES (@groupId, @userId, @value)
    ON CONFLICT(group_id, user_id) DO UPDATE SET equipped_frame = excluded.equipped_frame
  `);
  const setEquippedThemeStmt = db.prepare(`
    INSERT INTO user_profiles (group_id, user_id, equipped_theme)
    VALUES (@groupId, @userId, @value)
    ON CONFLICT(group_id, user_id) DO UPDATE SET equipped_theme = excluded.equipped_theme
  `);
  const getProfileRecordsStmt = db.prepare(`
    SELECT game_id, best_rounds
    FROM game_records
    WHERE group_id = ?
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
    addWin(groupId, gameId, userId, userName, reward = null) {
      const rewards = reward === null ? null : normalizeRewards(reward);
      addWinAndProfile(groupId, gameId, userId, userName, rewards);
    },
    addRewards(groupId, userId, rewards) {
      addRewardsStmt.run({ groupId, userId, ...normalizeRewards(rewards) });
    },
    getProfile(groupId, userId) {
      const profile = getUserProfileStmt.get(groupId, userId);
      const rows = getProfileStmt.all(groupId, userId);
      const wins = {
        gartic: 0,
        bandeira: 0,
        forca: 0,
        termo: 0,
        milhao: 0,
      };
      let userName = profile?.user_name ?? null;
      for (const row of rows) {
        if (Object.hasOwn(wins, row.game_id)) wins[row.game_id] = row.wins;
        userName ??= row.user_name;
      }
      const records = Object.fromEntries(
        getProfileRecordsStmt.all(groupId).map(({ game_id, best_rounds }) => [game_id, best_rounds]),
      );
      return {
        user_id: userId,
        user_name: userName,
        coins: profile?.coins ?? 0,
        xp: profile?.xp ?? 0,
        bio: profile?.bio ?? '',
        equipped_bg: profile?.equipped_bg ?? 'default',
        equipped_frame: profile?.equipped_frame ?? null,
        equipped_theme: profile?.equipped_theme ?? 'dark',
        wins,
        totalWins: wins.forca + wins.termo + wins.milhao,
        records,
      };
    },
    getBio(groupId, userId) {
      return getUserProfileStmt.get(groupId, userId)?.bio ?? '';
    },
    setBio(groupId, userId, bio) {
      setBioStmt.run({ groupId, userId, value: bio });
    },
    getEquippedBg(groupId, userId) {
      return getUserProfileStmt.get(groupId, userId)?.equipped_bg ?? 'default';
    },
    setEquippedBg(groupId, userId, backgroundId) {
      setEquippedBgStmt.run({ groupId, userId, value: backgroundId });
    },
    getEquippedFrame(groupId, userId) {
      return getUserProfileStmt.get(groupId, userId)?.equipped_frame ?? null;
    },
    setEquippedFrame(groupId, userId, frameId) {
      setEquippedFrameStmt.run({ groupId, userId, value: frameId });
    },
    getEquippedTheme(groupId, userId) {
      return getUserProfileStmt.get(groupId, userId)?.equipped_theme ?? 'dark';
    },
    setEquippedTheme(groupId, userId, themeId) {
      setEquippedThemeStmt.run({ groupId, userId, value: themeId });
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
