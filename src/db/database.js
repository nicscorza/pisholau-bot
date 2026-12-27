// Persistência de vitórias e recordes (SQLite via better-sqlite3).
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { getOwnerJids } from '../config.js';
import { createIdentityStore } from './identity.js';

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
CREATE INDEX IF NOT EXISTS idx_game_wins_user ON game_wins (user_id);

CREATE TABLE IF NOT EXISTS game_records (
  group_id TEXT NOT NULL,
  game_id TEXT NOT NULL,
  best_rounds INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT,
  PRIMARY KEY (group_id, game_id)
);

CREATE TABLE IF NOT EXISTS user_profiles (
  user_jid TEXT PRIMARY KEY NOT NULL,
  user_name TEXT,
  coins INTEGER NOT NULL DEFAULT 0,
  hints INTEGER NOT NULL DEFAULT 0,
  skips INTEGER NOT NULL DEFAULT 0,
  last_daily_at TEXT DEFAULT NULL,
  daily_streak INTEGER NOT NULL DEFAULT 0,
  xp INTEGER NOT NULL DEFAULT 0,
  bio TEXT NOT NULL DEFAULT '',
  equipped_bg TEXT NOT NULL DEFAULT 'default',
  equipped_frame TEXT DEFAULT NULL,
  equipped_theme TEXT NOT NULL DEFAULT 'padrao'
);

CREATE TABLE IF NOT EXISTS user_items (
  user_jid TEXT NOT NULL,
  item_id TEXT NOT NULL,
  purchased_at TEXT NOT NULL,
  PRIMARY KEY (user_jid, item_id)
);

CREATE TABLE IF NOT EXISTS vip_users (
  user_jid TEXT PRIMARY KEY,
  granted_at TEXT
);

CREATE TABLE IF NOT EXISTS user_links (
  lid_jid TEXT PRIMARY KEY,
  pn_jid TEXT NOT NULL UNIQUE,
  canonical_jid TEXT
);

CREATE TABLE IF NOT EXISTS merged_profiles_archive (
  user_jid TEXT NOT NULL,
  data TEXT NOT NULL,
  merged_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_aliases (
  jid TEXT PRIMARY KEY NOT NULL,
  alias TEXT NOT NULL,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS group_settings (
  chat_id TEXT PRIMARY KEY,
  prefix TEXT NOT NULL,
  allow_individual INTEGER NOT NULL DEFAULT 1,
  coop_admin_only INTEGER NOT NULL DEFAULT 0,
  coop_enabled INTEGER NOT NULL DEFAULT 1,
  xp_enabled INTEGER NOT NULL DEFAULT 1,
  games_enabled INTEGER NOT NULL DEFAULT 1,
  ai_enabled INTEGER NOT NULL DEFAULT 1,
  bot_enabled INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS group_message_xp (
  group_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  user_name TEXT,
  xp INTEGER NOT NULL DEFAULT 0,
  messages INTEGER NOT NULL DEFAULT 0,
  last_message_at TEXT,
  updated_at TEXT,
  PRIMARY KEY (group_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_group_message_xp_group ON group_message_xp (group_id, xp DESC);
CREATE INDEX IF NOT EXISTS idx_group_message_xp_user ON group_message_xp (user_id);

CREATE TABLE IF NOT EXISTS group_warnings (
  group_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  warning_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (group_id, user_id)
);

CREATE TABLE IF NOT EXISTS group_rules (
  group_id TEXT PRIMARY KEY NOT NULL,
  rules TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS group_tip_progress (
  group_id TEXT PRIMARY KEY NOT NULL,
  group_rounds INTEGER NOT NULL DEFAULT 0,
  solo_games INTEGER NOT NULL DEFAULT 0,
  next_tip_index INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS marriages (
  user_a TEXT NOT NULL,
  user_b TEXT NOT NULL,
  married_at TEXT NOT NULL,
  PRIMARY KEY (user_a, user_b),
  UNIQUE (user_a),
  UNIQUE (user_b)
);
`;

/** Cria o banco. Para começar do zero, remova o arquivo antes de iniciar o bot. */
export function createDatabase(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec(SCHEMA);
  const themeMigrationPending = db.pragma('user_version', { simple: true }) < 1;

  const migrateProfiles = db.transaction(() => {
    const profileColumns = new Set(db.pragma('table_info(user_profiles)').map((column) => column.name));
    const missingColumns = [
      ['coins', 'INTEGER NOT NULL DEFAULT 0'],
      ['hints', 'INTEGER NOT NULL DEFAULT 0'],
      ['skips', 'INTEGER NOT NULL DEFAULT 0'],
      ['last_daily_at', 'TEXT DEFAULT NULL'],
      ['daily_streak', 'INTEGER NOT NULL DEFAULT 0'],
      ['xp', 'INTEGER NOT NULL DEFAULT 0'],
      ['bio', "TEXT NOT NULL DEFAULT ''"],
      ['equipped_bg', "TEXT NOT NULL DEFAULT 'default'"],
      ['equipped_frame', 'TEXT DEFAULT NULL'],
      ['equipped_theme', "TEXT NOT NULL DEFAULT 'padrao'"],
    ];
    for (const [column, definition] of missingColumns) {
      if (!profileColumns.has(column)) {
        db.exec(`ALTER TABLE user_profiles ADD COLUMN ${column} ${definition}`);
      }
    }
    if (themeMigrationPending) {
      db.exec("UPDATE user_profiles SET equipped_theme = 'padrao' WHERE equipped_theme = 'dark'");
    }

    const userColumn = profileColumns.has('user_jid') ? 'user_jid' : 'user_id';
    const groupColumn = profileColumns.has('group_jid')
      ? 'group_jid'
      : profileColumns.has('group_id') ? 'group_id' : null;
    if (!profileColumns.has(userColumn)) {
      throw new Error('user_profiles não contém uma coluna de identificação do usuário');
    }
    if (!groupColumn && profileColumns.has('user_jid')) {
      if (themeMigrationPending) db.pragma('user_version = 1');
      return;
    }

    const rows = db.prepare(`
      SELECT ${userColumn} AS user_jid, user_name, coins, hints, skips, last_daily_at,
        daily_streak, xp, bio, equipped_bg, equipped_frame, equipped_theme
      FROM user_profiles
      WHERE ${userColumn} IS NOT NULL
    `).all();
    const profiles = new Map();
    for (const row of rows) {
      let profile = profiles.get(row.user_jid);
      if (!profile) {
        profile = {
          user_jid: row.user_jid,
          user_name: null,
          coins: 0,
          hints: 0,
          skips: 0,
          last_daily_at: null,
          daily_streak: 0,
          xp: 0,
          bio: '',
          equipped_bg: 'default',
          equipped_frame: null,
          equipped_theme: 'padrao',
        };
        profiles.set(row.user_jid, profile);
      }
      for (const field of ['coins', 'hints', 'skips', 'xp']) {
        profile[field] += Number(row[field] ?? 0);
      }
      profile.daily_streak = Math.max(profile.daily_streak, Number(row.daily_streak ?? 0));
      if (row.last_daily_at) {
        const rowTimestamp = Date.parse(row.last_daily_at);
        const previousTimestamp = profile.last_daily_at ? Date.parse(profile.last_daily_at) : NaN;
        if (
          !profile.last_daily_at
          || (Number.isFinite(rowTimestamp) && (
            !Number.isFinite(previousTimestamp) || rowTimestamp > previousTimestamp
          ))
          || (!Number.isFinite(rowTimestamp) && !Number.isFinite(previousTimestamp)
            && row.last_daily_at > profile.last_daily_at)
        ) {
          profile.last_daily_at = row.last_daily_at;
        }
      }
      for (const field of ['user_name', 'bio', 'equipped_frame']) {
        if (!profile[field] && row[field]) profile[field] = row[field];
      }
      if (row.equipped_bg && row.equipped_bg !== 'default') profile.equipped_bg = row.equipped_bg;
      if (row.equipped_theme && row.equipped_theme !== 'padrao') profile.equipped_theme = row.equipped_theme;
    }

    db.exec(`
      CREATE TABLE user_profiles_global (
        user_jid TEXT PRIMARY KEY NOT NULL,
        user_name TEXT,
        coins INTEGER NOT NULL DEFAULT 0,
        hints INTEGER NOT NULL DEFAULT 0,
        skips INTEGER NOT NULL DEFAULT 0,
        last_daily_at TEXT DEFAULT NULL,
        daily_streak INTEGER NOT NULL DEFAULT 0,
        xp INTEGER NOT NULL DEFAULT 0,
        bio TEXT NOT NULL DEFAULT '',
        equipped_bg TEXT NOT NULL DEFAULT 'default',
        equipped_frame TEXT DEFAULT NULL,
        equipped_theme TEXT NOT NULL DEFAULT 'padrao'
      )
    `);
    const insertProfile = db.prepare(`
      INSERT INTO user_profiles_global (
        user_jid, user_name, coins, hints, skips, last_daily_at, daily_streak, xp,
        bio, equipped_bg, equipped_frame, equipped_theme
      ) VALUES (
        @user_jid, @user_name, @coins, @hints, @skips, @last_daily_at, @daily_streak, @xp,
        @bio, @equipped_bg, @equipped_frame, @equipped_theme
      )
    `);
    for (const profile of profiles.values()) insertProfile.run(profile);
    db.exec('DROP TABLE user_profiles; ALTER TABLE user_profiles_global RENAME TO user_profiles');
    if (themeMigrationPending) db.pragma('user_version = 1');
  });
  migrateProfiles();

  const itemColumns = db.pragma('table_info(user_items)');
  if (itemColumns.some(({ name }) => name === 'group_jid' || name === 'group_id')) {
    const migrateItems = db.transaction(() => {
      db.exec(`
        CREATE TABLE user_items_global (
          user_jid TEXT NOT NULL,
          item_id TEXT NOT NULL,
          purchased_at TEXT NOT NULL,
          PRIMARY KEY (user_jid, item_id)
        )
      `);
      db.exec(`
        INSERT INTO user_items_global (user_jid, item_id, purchased_at)
        SELECT user_jid, item_id, MIN(purchased_at)
        FROM user_items
        WHERE user_jid IS NOT NULL AND item_id IS NOT NULL
        GROUP BY user_jid, item_id
      `);
      db.exec('DROP TABLE user_items; ALTER TABLE user_items_global RENAME TO user_items');
    });
    migrateItems();
  }

  const groupSettingsColumns = new Set(db.pragma('table_info(group_settings)').map((column) => column.name));
  if (!groupSettingsColumns.has('allow_individual')) {
    db.exec('ALTER TABLE group_settings ADD COLUMN allow_individual INTEGER NOT NULL DEFAULT 1');
  }
  if (!groupSettingsColumns.has('coop_admin_only')) {
    db.exec('ALTER TABLE group_settings ADD COLUMN coop_admin_only INTEGER NOT NULL DEFAULT 0');
  }
  for (const column of ['xp_enabled', 'coop_enabled', 'games_enabled', 'ai_enabled', 'bot_enabled']) {
    if (!groupSettingsColumns.has(column)) {
      db.exec(`ALTER TABLE group_settings ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 1`);
    }
  }

  const addWin = db.prepare(`
    INSERT INTO game_wins (group_id, game_id, user_id, user_name, wins)
    VALUES (@groupId, @gameId, @userId, @userName, 1)
    ON CONFLICT(group_id, game_id, user_id) DO UPDATE SET
      wins = wins + 1,
      user_name = COALESCE(excluded.user_name, user_name)
  `);
  const recordGroupMessageStmt = db.prepare(`
    INSERT INTO group_message_xp (
      group_id, user_id, user_name, xp, messages, last_message_at, updated_at
    ) VALUES (
      @groupId, @userId, @userName, @xp, 1, @now, @now
    )
    ON CONFLICT(group_id, user_id) DO UPDATE SET
      xp = xp + excluded.xp,
      messages = messages + 1,
      user_name = COALESCE(excluded.user_name, group_message_xp.user_name),
      last_message_at = excluded.last_message_at,
      updated_at = excluded.updated_at
  `);
  const upsertProfile = db.prepare(`
    INSERT INTO user_profiles (user_jid, user_name)
    VALUES (@userId, @userName)
    ON CONFLICT(user_jid) DO UPDATE SET
      user_name = COALESCE(excluded.user_name, user_profiles.user_name)
    WHERE excluded.user_name IS NOT NULL
      AND excluded.user_name IS NOT user_profiles.user_name
  `);
  const addRewardsStmt = db.prepare(`
    INSERT INTO user_profiles (user_jid, coins, xp)
    VALUES (@userId, @coins, @xp)
    ON CONFLICT(user_jid) DO UPDATE SET
      coins = user_profiles.coins + excluded.coins,
      xp = user_profiles.xp + excluded.xp
  `);
  const addGroupXpStmt = db.prepare(`
    INSERT INTO group_message_xp (group_id, user_id, user_name, xp, updated_at)
    VALUES (@groupId, @userId, @userName, @xp, @now)
    ON CONFLICT(group_id, user_id) DO UPDATE SET
      xp = xp + excluded.xp,
      user_name = COALESCE(excluded.user_name, group_message_xp.user_name),
      updated_at = excluded.updated_at
  `);
  const getGroupUserXpStmt = db.prepare(
    'SELECT xp FROM group_message_xp WHERE group_id = ? AND user_id = ?',
  );
  // Mesma fonte do ranking de XP: soma do usuário em todos os grupos.
  const getUserTotalXpStmt = db.prepare(
    'SELECT COALESCE(SUM(xp), 0) AS xp FROM group_message_xp WHERE user_id = ?',
  );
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
    upsertProfile.run({ userId, userName: userName ?? null });
    if (rewards) {
      addRewardsStmt.run({ userId, ...rewards });
    }
  });
  const getProfileStmt = db.prepare(`
    SELECT game_id, SUM(wins) AS wins, MAX(user_name) AS user_name
    FROM game_wins
    WHERE user_id = ?
    GROUP BY game_id
  `);
  const getUserProfileStmt = db.prepare(`
    SELECT user_name, coins, hints, skips, last_daily_at, daily_streak, xp, bio,
      equipped_bg, equipped_frame, equipped_theme
    FROM user_profiles
    WHERE user_jid = ?
  `);
  const recordGroupMessage = db.transaction((groupId, userId, userName, xp, nowMs) => {
    if (!Number.isSafeInteger(xp) || xp < 0) {
      throw new RangeError('XP deve ser um inteiro não negativo');
    }
    if (!Number.isSafeInteger(nowMs)) {
      throw new TypeError('o horário da mensagem deve ser um timestamp inteiro');
    }
    const now = new Date(nowMs).toISOString();
    const previousXp = getUserTotalXpStmt.get(userId).xp;
    recordGroupMessageStmt.run({
      groupId,
      userId,
      userName: userName ?? null,
      xp,
      now,
    });
    if (xp > 0) {
      upsertProfile.run({ userId, userName: userName ?? null });
      addRewardsStmt.run({ userId, coins: 0, xp });
    }
    return {
      previousXp,
      totalXp: previousXp + xp,
      xpAdded: xp,
      groupXp: getGroupUserXpStmt.get(groupId, userId)?.xp ?? 0,
    };
  });
  const getCoinsStmt = db.prepare(
    'SELECT coins FROM user_profiles WHERE user_jid = ?',
  );
  const getMarriageStmt = db.prepare(
    'SELECT user_a, user_b, married_at FROM marriages WHERE user_a = ? OR user_b = ? LIMIT 1',
  );
  const insertMarriageStmt = db.prepare(
    'INSERT INTO marriages (user_a, user_b, married_at) VALUES (?, ?, ?)',
  );
  const deleteMarriageStmt = db.prepare(
    'DELETE FROM marriages WHERE user_a = ? AND user_b = ?',
  );
  function getMarriage(userJid) {
    if (!userJid) return null;
    const row = getMarriageStmt.get(userJid, userJid);
    if (!row) return null;
    return {
      user_a: row.user_a,
      user_b: row.user_b,
      partner_jid: row.user_a === userJid ? row.user_b : row.user_a,
      married_at: row.married_at,
    };
  }
  const marryUsers = db.transaction((userA, userB, cost = 300, nowMs = Date.now()) => {
    if (!userA || !userB || userA === userB) {
      return { ok: false, reason: 'invalid_pair' };
    }
    const existingA = getMarriage(userA);
    if (existingA) return { ok: false, reason: 'already_married', user: userA, partner: existingA.partner_jid };
    const existingB = getMarriage(userB);
    if (existingB) return { ok: false, reason: 'already_married', user: userB, partner: existingB.partner_jid };
    if (cost > 0) {
      const balanceA = getCoinsStmt.get(userA)?.coins ?? 0;
      const balanceB = getCoinsStmt.get(userB)?.coins ?? 0;
      const missing = [];
      if (balanceA < cost) missing.push({ jid: userA, balance: balanceA });
      if (balanceB < cost) missing.push({ jid: userB, balance: balanceB });
      if (missing.length) {
        return { ok: false, reason: 'insufficient_funds', missing };
      }
      debitCoinsStmt.run(cost, userA);
      debitCoinsStmt.run(cost, userB);
    }
    const [first, second] = userA < userB ? [userA, userB] : [userB, userA];
    const marriedAt = new Date(nowMs).toISOString();
    insertMarriageStmt.run(first, second, marriedAt);
    return { ok: true, user_a: first, user_b: second, married_at: marriedAt, cost };
  });
  let knownBotJids = new Set();
  const isProtectedBotMarriage = (marriage) => {
    if (!marriage) return false;
    return knownBotJids.has(marriage.user_a) || knownBotJids.has(marriage.user_b);
  };
  const divorceUser = db.transaction((userJid, cost = 150) => {
    const marriage = getMarriage(userJid);
    if (!marriage) return { ok: false, reason: 'not_married' };
    if (isProtectedBotMarriage(marriage)) {
      return { ok: false, reason: 'cannot_divorce_bot', partner_jid: marriage.partner_jid };
    }
    if (cost > 0) {
      const balance = getCoinsStmt.get(userJid)?.coins ?? 0;
      if (balance < cost) {
        return { ok: false, reason: 'insufficient_funds', balance, cost };
      }
      debitCoinsStmt.run(cost, userJid);
    }
    deleteMarriageStmt.run(marriage.user_a, marriage.user_b);
    return { ok: true, partner_jid: marriage.partner_jid, cost };
  });
  const ensureOwnerBotMarriageTx = db.transaction((rawBotJid, rawOwnerJid = null) => {
    const configuredOwner = (rawOwnerJid || getOwnerJids()[0] || '').trim();
    const botJid = identity.resolve((rawBotJid || process.env.BOT_JID?.trim() || '').trim());
    const ownerJid = identity.resolve(configuredOwner);
    if (!botJid || !ownerJid || botJid === ownerJid) {
      return { ok: false, reason: 'missing_jids' };
    }
    knownBotJids.add(botJid);
    if (rawBotJid) knownBotJids.add(rawBotJid.trim());

    const existingOwner = getMarriage(ownerJid);
    if (existingOwner && existingOwner.partner_jid === botJid) {
      upsertProfile.run({ userId: botJid, userName: 'Pisholau' });
      return { ok: true, alreadyMarried: true, user_a: existingOwner.user_a, user_b: existingOwner.user_b };
    }
    if (existingOwner) {
      deleteMarriageStmt.run(existingOwner.user_a, existingOwner.user_b);
    }
    const existingBot = getMarriage(botJid);
    if (existingBot) {
      deleteMarriageStmt.run(existingBot.user_a, existingBot.user_b);
    }
    upsertProfile.run({ userId: botJid, userName: 'Pisholau' });
    const [first, second] = ownerJid < botJid ? [ownerJid, botJid] : [botJid, ownerJid];
    const marriedAt = new Date().toISOString();
    insertMarriageStmt.run(first, second, marriedAt);
    return { ok: true, alreadyMarried: false, user_a: first, user_b: second, married_at: marriedAt };
  });
  const listUserItemsStmt = db.prepare(`
    SELECT item_id, purchased_at
    FROM user_items
    WHERE user_jid = ?
    ORDER BY purchased_at, item_id
  `);
  const hasUserItemStmt = db.prepare(
    'SELECT 1 FROM user_items WHERE user_jid = ? AND item_id = ?',
  );
  const addUserItemStmt = db.prepare(`
    INSERT INTO user_items (user_jid, item_id, purchased_at)
    VALUES (@userJid, @itemId, @purchasedAt)
  `);
  const debitCoinsStmt = db.prepare(
    'UPDATE user_profiles SET coins = coins - ? WHERE user_jid = ?',
  );
  const purchaseItem = db.transaction((userJid, itemId, price) => {
    if (hasUserItemStmt.get(userJid, itemId)) {
      return { purchased: false, reason: 'already_owned' };
    }

    const balance = getCoinsStmt.get(userJid)?.coins ?? 0;
    if (balance < price) return { purchased: false, reason: 'insufficient_funds' };

    debitCoinsStmt.run(price, userJid);
    addUserItemStmt.run({
      userJid,
      itemId,
      purchasedAt: new Date().toISOString(),
    });
    return { purchased: true };
  });
  const consumableColumns = { dica: 'hints', pulo: 'skips' };
  function getConsumableColumn(type) {
    if (!Object.hasOwn(consumableColumns, type)) throw new TypeError('tipo de consumível inválido');
    return consumableColumns[type];
  }
  const purchaseConsumable = db.transaction((userJid, type, price) => {
    const column = getConsumableColumn(type);
    const balance = getCoinsStmt.get(userJid)?.coins ?? 0;
    if (balance < price) return { purchased: false, reason: 'insufficient_funds' };

    db.prepare(`
      UPDATE user_profiles
      SET coins = coins - ?, ${column} = ${column} + 1
      WHERE user_jid = ?
    `).run(price, userJid);
    return { purchased: true };
  });
  const consumeItem = db.transaction((userJid, type) => {
    const column = getConsumableColumn(type);
    const result = db.prepare(`
      UPDATE user_profiles
      SET ${column} = ${column} - 1
      WHERE user_jid = ? AND ${column} > 0
    `).run(userJid);
    return result.changes === 1;
  });
  const refundItem = db.transaction((userJid, type) => {
    const column = getConsumableColumn(type);
    const result = db.prepare(`
      UPDATE user_profiles
      SET ${column} = ${column} + 1
      WHERE user_jid = ?
    `).run(userJid);
    if (result.changes !== 1) throw new Error('não foi possível devolver a ficha consumida');
  });
  const creditCoinsStmt = db.prepare(`
    INSERT INTO user_profiles (user_jid, coins)
    VALUES (?, ?)
    ON CONFLICT(user_jid) DO UPDATE SET coins = user_profiles.coins + excluded.coins
  `);
  const claimDailyStmt = db.prepare(`
    INSERT INTO user_profiles (user_jid, coins, last_daily_at, daily_streak)
    VALUES (@userId, @reward, @lastDailyAt, @dailyStreak)
    ON CONFLICT(user_jid) DO UPDATE SET
      coins = user_profiles.coins + excluded.coins,
      last_daily_at = excluded.last_daily_at,
      daily_streak = excluded.daily_streak
  `);
  const transferCoins = db.transaction((fromJid, toJid, amount) => {
    const balance = getCoinsStmt.get(fromJid)?.coins ?? 0;
    if (balance < amount) return false;
    debitCoinsStmt.run(amount, fromJid);
    creditCoinsStmt.run(toJid, amount);
    return true;
  });
  const claimDaily = db.transaction((userId, nowMs) => {
    const profile = getUserProfileStmt.get(userId);
    const previousAt = profile?.last_daily_at ? Date.parse(profile.last_daily_at) : null;
    if (previousAt !== null && !Number.isFinite(previousAt)) {
      throw new Error('last_daily_at contém uma data inválida');
    }

    const elapsedMs = previousAt === null ? null : nowMs - previousAt;
    const cooldownMs = 24 * 60 * 60 * 1000;
    if (elapsedMs !== null && elapsedMs < cooldownMs) {
      return { claimed: false, remainingMs: cooldownMs - elapsedMs };
    }

    const dailyStreak = elapsedMs !== null && elapsedMs <= 48 * 60 * 60 * 1000
      ? profile.daily_streak + 1
      : 1;
    const reward = 20 + Math.min((dailyStreak - 1) * 5, 30);
    claimDailyStmt.run({
      userId,
      reward,
      lastDailyAt: new Date(nowMs).toISOString(),
      dailyStreak,
    });
    return { claimed: true, reward, dailyStreak };
  });
  const setBioStmt = db.prepare(`
    INSERT INTO user_profiles (user_jid, bio, equipped_theme)
    VALUES (@userId, @value, 'padrao')
    ON CONFLICT(user_jid) DO UPDATE SET bio = excluded.bio
  `);
  const setEquippedBgStmt = db.prepare(`
    INSERT INTO user_profiles (user_jid, equipped_bg, equipped_theme)
    VALUES (@userId, @value, 'padrao')
    ON CONFLICT(user_jid) DO UPDATE SET equipped_bg = excluded.equipped_bg
  `);
  const setEquippedFrameStmt = db.prepare(`
    INSERT INTO user_profiles (user_jid, equipped_frame, equipped_theme)
    VALUES (@userId, @value, 'padrao')
    ON CONFLICT(user_jid) DO UPDATE SET equipped_frame = excluded.equipped_frame
  `);
  const setEquippedThemeStmt = db.prepare(`
    INSERT INTO user_profiles (user_jid, equipped_theme)
    VALUES (@userId, @value)
    ON CONFLICT(user_jid) DO UPDATE SET equipped_theme = excluded.equipped_theme
  `);
  const isVipStmt = db.prepare('SELECT 1 FROM vip_users WHERE user_jid = ?');
  const addVipStmt = db.prepare(`
    INSERT INTO vip_users (user_jid, granted_at)
    VALUES (?, ?)
    ON CONFLICT(user_jid) DO NOTHING
  `);
  const removeVipStmt = db.prepare('DELETE FROM vip_users WHERE user_jid = ?');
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
  const globalGameRanking = db.prepare(`
    SELECT user_id, MAX(user_name) AS user_name, SUM(wins) AS wins
    FROM game_wins
    WHERE game_id = ?
    GROUP BY user_id
    ORDER BY wins DESC, user_name ASC
    LIMIT ?
  `);
  const globalAllGamesRanking = db.prepare(`
    SELECT user_id, MAX(user_name) AS user_name, SUM(wins) AS wins
    FROM game_wins
    GROUP BY user_id
    ORDER BY wins DESC, user_name ASC
    LIMIT ?
  `);
  const groupXpRanking = db.prepare(`
    SELECT user_id, MAX(user_name) AS user_name, SUM(xp) AS xp
    FROM group_message_xp
    WHERE group_id = ? AND xp > 0
    GROUP BY user_id
    ORDER BY xp DESC, user_name ASC
    LIMIT ?
  `);
  const globalXpRanking = db.prepare(`
    SELECT user_id, MAX(user_name) AS user_name, SUM(xp) AS xp
    FROM group_message_xp
    GROUP BY user_id
    HAVING SUM(xp) > 0
    ORDER BY xp DESC, user_name ASC
    LIMIT ?
  `);
  const groupCoinsRanking = db.prepare(`
    SELECT
      p.user_jid AS user_id,
      COALESCE(p.user_name, g.user_name) AS user_name,
      p.coins AS coins
    FROM user_profiles p
    INNER JOIN (
      SELECT user_id, MAX(user_name) AS user_name
      FROM (
        SELECT user_id, user_name FROM group_message_xp WHERE group_id = ?
        UNION
        SELECT user_id, user_name FROM game_wins WHERE group_id = ?
      )
      GROUP BY user_id
    ) g ON g.user_id = p.user_jid
    WHERE p.coins > 0
    ORDER BY p.coins DESC, user_name ASC
    LIMIT ?
  `);
  const globalCoinsRanking = db.prepare(`
    SELECT user_jid AS user_id, user_name, coins
    FROM user_profiles
    WHERE coins > 0
    ORDER BY coins DESC, user_name ASC
    LIMIT ?
  `);
  const groupActivity = db.prepare(`
    SELECT
      user_id,
      MAX(user_name) AS user_name,
      SUM(xp) AS xp,
      SUM(messages) AS messages,
      MAX(last_message_at) AS last_message_at
    FROM group_message_xp
    WHERE group_id = ?
    GROUP BY user_id
    ORDER BY messages DESC, last_message_at DESC, xp DESC, user_name ASC
    LIMIT ?
  `);
  const bestRecordGroup = db.prepare(`
    SELECT group_id, best_rounds, updated_at
    FROM game_records
    WHERE game_id = ? AND best_rounds > 0
    ORDER BY best_rounds DESC, updated_at ASC
    LIMIT 1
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
    `SELECT prefix, allow_individual, coop_admin_only, coop_enabled, xp_enabled, games_enabled, ai_enabled, bot_enabled
    FROM group_settings WHERE chat_id = ?`,
  );
  const setGroupSettingsStmt = db.prepare(`
    INSERT INTO group_settings (
      chat_id, prefix, allow_individual, coop_admin_only, coop_enabled, xp_enabled, games_enabled, ai_enabled, bot_enabled
    )
    VALUES (@chatId, @prefix, @allowIndividual, @coopAdminOnly, @coopEnabled, @xpEnabled, @gamesEnabled, @aiEnabled, @botEnabled)
    ON CONFLICT(chat_id) DO UPDATE SET
      prefix = excluded.prefix,
      allow_individual = excluded.allow_individual,
      coop_admin_only = excluded.coop_admin_only,
      coop_enabled = excluded.coop_enabled,
      xp_enabled = excluded.xp_enabled,
      games_enabled = excluded.games_enabled,
      ai_enabled = excluded.ai_enabled,
      bot_enabled = excluded.bot_enabled
  `);
  const addWarningStmt = db.prepare(`
    INSERT INTO group_warnings (group_id, user_id, warning_count)
    VALUES (?, ?, 1)
    ON CONFLICT(group_id, user_id) DO UPDATE SET warning_count = MIN(warning_count + 1, 3)
  `);
  const getWarningCountStmt = db.prepare(
    'SELECT warning_count FROM group_warnings WHERE group_id = ? AND user_id = ?',
  );
  const clearWarningsStmt = db.prepare(
    'DELETE FROM group_warnings WHERE group_id = ? AND user_id = ?',
  );
  const getGroupRulesStmt = db.prepare('SELECT rules FROM group_rules WHERE group_id = ?');
  const setGroupRulesStmt = db.prepare(`
    INSERT INTO group_rules (group_id, rules)
    VALUES (?, ?)
    ON CONFLICT(group_id) DO UPDATE SET rules = excluded.rules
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

  const recordTipProgressTransaction = db.transaction((groupId, kind, threshold, tipCount) => {
    db.prepare('INSERT OR IGNORE INTO group_tip_progress (group_id) VALUES (?)').run(groupId);
    const column = kind === 'group_round' ? 'group_rounds' : 'solo_games';
    db.prepare(`UPDATE group_tip_progress SET ${column} = ${column} + 1 WHERE group_id = ?`).run(groupId);
    const progress = db.prepare(`
      SELECT ${column} AS count, next_tip_index
      FROM group_tip_progress WHERE group_id = ?
    `).get(groupId);
    if (progress.count % threshold !== 0) return null;

    const tipIndex = progress.next_tip_index % tipCount;
    db.prepare('UPDATE group_tip_progress SET next_tip_index = ? WHERE group_id = ?')
      .run((tipIndex + 1) % tipCount, groupId);
    return { count: progress.count, tipIndex };
  });

  function recordTipProgress(groupId, kind, threshold, tipCount) {
    if (!['group_round', 'solo_game'].includes(kind)) {
      throw new TypeError('tipo de progresso de dica inválido');
    }
    if (!Number.isSafeInteger(threshold) || threshold < 1) {
      throw new RangeError('o intervalo da dica deve ser um inteiro positivo');
    }
    if (!Number.isSafeInteger(tipCount) || tipCount < 1) {
      throw new RangeError('a quantidade de dicas deve ser um inteiro positivo');
    }
    return recordTipProgressTransaction(groupId, kind, threshold, tipCount);
  }

  function setGroupSettings(chatId, settings, defaultPrefix = '!') {
    const current = getGroupSettingsStmt.get(chatId) ?? {
      prefix: null,
      allow_individual: 1,
      coop_admin_only: 0,
      coop_enabled: 1,
      xp_enabled: 1,
      games_enabled: 1,
      ai_enabled: 1,
      bot_enabled: 1,
    };
    const prefix = settings.prefix ?? current.prefix ?? defaultPrefix;
    setGroupSettingsStmt.run({
      chatId,
      prefix,
      allowIndividual: settings.allow_individual ?? current.allow_individual,
      coopAdminOnly: settings.coop_admin_only ?? current.coop_admin_only,
      coopEnabled: settings.coop_enabled ?? current.coop_enabled,
      xpEnabled: settings.xp_enabled ?? current.xp_enabled,
      gamesEnabled: settings.games_enabled ?? current.games_enabled,
      aiEnabled: settings.ai_enabled ?? current.ai_enabled,
      botEnabled: settings.bot_enabled ?? current.bot_enabled,
    });
    groupPrefixCache.set(chatId, prefix);
  }

  const identity = createIdentityStore(db);
  const ownerLinkStmt = db.prepare(`
    SELECT 1 FROM user_links
    WHERE (lid_jid = ? AND pn_jid = ?) OR (lid_jid = ? AND pn_jid = ?)
  `);
  function isOwnerJid(jid) {
    if (!jid) return false;
    const candidate = String(jid).trim();
    if (!candidate) return false;
    const resolvedCandidate = identity.resolve(candidate);
    for (const configuredOwner of getOwnerJids()) {
      if (!configuredOwner) continue;
      if (candidate === configuredOwner) return true;
      if (resolvedCandidate === identity.resolve(configuredOwner)) return true;
      if (ownerLinkStmt.get(candidate, configuredOwner, configuredOwner, candidate)) return true;
    }
    return false;
  }

  const setUserAliasStmt = db.prepare(`
    INSERT INTO user_aliases (jid, alias, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(jid) DO UPDATE SET
      alias = excluded.alias,
      updated_at = excluded.updated_at
  `);
  const getUserAliasStmt = db.prepare('SELECT alias FROM user_aliases WHERE jid = ?');
  const listUserAliasesStmt = db.prepare(
    'SELECT jid, alias, updated_at FROM user_aliases ORDER BY updated_at DESC, jid',
  );
  function setUserAlias(jid, alias) {
    if (typeof jid !== 'string' || !jid.trim()) return false;
    const value = String(alias ?? '').trim();
    if (!value) return false;
    const now = new Date().toISOString();
    const ids = new Set([jid.trim(), identity.resolve(jid.trim())]);
    for (const id of ids) {
      if (id) setUserAliasStmt.run(id, value, now);
    }
    return true;
  }
  function getUserAlias(jid) {
    if (typeof jid !== 'string' || !jid.trim()) return null;
    const candidates = [identity.resolve(jid.trim()), jid.trim()];
    for (const candidate of candidates) {
      const row = getUserAliasStmt.get(candidate);
      if (row?.alias) return row.alias;
    }
    return null;
  }
  function getUserAliases(jids) {
    if (!Array.isArray(jids)) {
      return listUserAliasesStmt.all();
    }
    const result = {};
    for (const jid of jids) {
      const alias = getUserAlias(jid);
      if (alias) result[jid] = alias;
    }
    return result;
  }
  if (process.env.BOT_JID?.trim()) {
    ensureOwnerBotMarriageTx(process.env.BOT_JID.trim());
  }

  const api = {
    linkIdentity: identity.link,
    resolveUserId: identity.resolve,
    pendingLinks: identity.pending,
    mergeLinkedProfiles: identity.mergePending,
    isOwner: isOwnerJid,
    setUserAlias,
    getUserAlias,
    getUserAliases,
    learnUserAlias: setUserAlias,
    getUserKnownName: getUserAlias,
    listUserAliases: getUserAliases,
    recordTipProgress,
    addWarning(groupId, userId) {
      addWarningStmt.run(groupId, userId);
      return getWarningCountStmt.get(groupId, userId).warning_count;
    },
    getWarningCount(groupId, userId) {
      return getWarningCountStmt.get(groupId, userId)?.warning_count ?? 0;
    },
    clearWarnings(groupId, userId) {
      return clearWarningsStmt.run(groupId, userId).changes > 0;
    },
    getGroupRules(groupId) {
      return getGroupRulesStmt.get(groupId)?.rules ?? null;
    },
    setGroupRules(groupId, rules) {
      setGroupRulesStmt.run(groupId, rules);
    },
    addWin(groupId, gameId, userId, userName, reward = null) {
      const rewards = reward === null ? null : normalizeRewards(reward);
      addWinAndProfile(groupId, gameId, userId, userName, rewards);
    },
    setUserName(userId, userName) {
      upsertProfile.run({ userId, userName });
    },
    recordGroupMessage(groupId, userId, userName, xp = 0, nowMs = Date.now()) {
      if (!Number.isSafeInteger(xp) || xp < 0) {
        throw new RangeError('XP deve ser um inteiro não negativo');
      }
      return recordGroupMessage(groupId, userId, userName, xp, nowMs);
    },
    recordGroupActivity(groupId, userId, userName, nowMs = Date.now()) {
      return recordGroupMessage(groupId, userId, userName, 0, nowMs);
    },
    addMessageXp(groupId, userId, userName, amount = 1, nowMs = Date.now()) {
      if (!Number.isSafeInteger(amount) || amount <= 0) {
        throw new RangeError('a quantidade de XP deve ser um inteiro positivo');
      }
      return recordGroupMessage(groupId, userId, userName, amount, nowMs);
    },
    addRewards(groupId, userId, rewards) {
      const normalized = normalizeRewards(rewards);
      addRewardsStmt.run({ userId, ...normalized });
      if (normalized.xp > 0 && typeof groupId === 'string' && groupId) {
        addGroupXpStmt.run({
          groupId,
          userId,
          userName: getUserProfileStmt.get(userId)?.user_name ?? null,
          xp: normalized.xp,
          now: new Date().toISOString(),
        });
      }
    },
    listUserItems(_groupJid, userJid) {
      return listUserItemsStmt.all(userJid);
    },
    hasUserItem(_groupJid, userJid, itemId) {
      return Boolean(hasUserItemStmt.get(userJid, itemId));
    },
    purchaseItem(_groupJid, userJid, itemId, price) {
      if (!Number.isSafeInteger(price) || price < 0) {
        throw new RangeError('o preço do item deve ser um inteiro não negativo');
      }
      return purchaseItem(userJid, itemId, price);
    },
    purchaseConsumable(_groupJid, userJid, type, price) {
      if (!Number.isSafeInteger(price) || price < 0) {
        throw new RangeError('o preço do item deve ser um inteiro não negativo');
      }
      return purchaseConsumable(userJid, type, price);
    },
    getInventory(_groupJid, userJid) {
      const profile = getUserProfileStmt.get(userJid);
      return { hints: profile?.hints ?? 0, skips: profile?.skips ?? 0 };
    },
    consumeItem(_groupJid, userJid, type) {
      return consumeItem(userJid, type);
    },
    refundItem(_groupJid, userJid, type) {
      return refundItem(userJid, type);
    },
    transferCoins(_groupId, fromJid, toJid, amount) {
      if (!Number.isSafeInteger(amount) || amount <= 0) {
        throw new RangeError('o valor da transferência deve ser um inteiro positivo');
      }
      return transferCoins(fromJid, toJid, amount);
    },
    claimDaily(_groupId, userId, nowMs = Date.now()) {
      if (!Number.isSafeInteger(nowMs)) {
        throw new TypeError('o horário do resgate deve ser um timestamp inteiro');
      }
      return claimDaily(userId, nowMs);
    },
    getProfile(groupId, userId) {
      const profile = getUserProfileStmt.get(userId);
      const rows = getProfileStmt.all(userId);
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
      const marriage = getMarriage(userId);
      return {
        user_id: userId,
        user_name: userName,
        coins: profile?.coins ?? 0,
        hints: profile?.hints ?? 0,
        skips: profile?.skips ?? 0,
        last_daily_at: profile?.last_daily_at ?? null,
        daily_streak: profile?.daily_streak ?? 0,
        xp: getUserTotalXpStmt.get(userId).xp,
        bio: profile?.bio ?? '',
        equipped_bg: profile?.equipped_bg ?? 'default',
        equipped_frame: profile?.equipped_frame ?? null,
        equipped_theme: profile?.equipped_theme ?? 'padrao',
        married_to: marriage?.partner_jid ?? null,
        married_at: marriage?.married_at ?? null,
        wins,
        totalWins: wins.forca + wins.termo + wins.milhao,
        records,
      };
    },
    getMarriage,
    areMarried(userA, userB) {
      if (!userA || !userB || userA === userB) return false;
      const marriage = getMarriage(userA);
      return Boolean(marriage && marriage.partner_jid === userB);
    },
    marryUsers(userA, userB, cost = 300, nowMs = Date.now()) {
      if (!Number.isSafeInteger(cost) || cost < 0) {
        throw new RangeError('o custo do casamento deve ser um inteiro não negativo');
      }
      if (!Number.isSafeInteger(nowMs)) {
        throw new TypeError('o horário do casamento deve ser um timestamp inteiro');
      }
      return marryUsers(userA, userB, cost, nowMs);
    },
    divorceUser(userJid, cost = 150) {
      if (!Number.isSafeInteger(cost) || cost < 0) {
        throw new RangeError('o custo do divórcio deve ser um inteiro não negativo');
      }
      return divorceUser(userJid, cost);
    },
    ensureOwnerBotMarriage(botJid, ownerJid = null) {
      return ensureOwnerBotMarriageTx(botJid, ownerJid);
    },
    isBotJid(jid) {
      if (!jid) return false;
      return knownBotJids.has(jid) || knownBotJids.has(identity.resolve(jid));
    },
    getBio(_groupId, userId) {
      return getUserProfileStmt.get(userId)?.bio ?? '';
    },
    setBio(_groupId, userId, bio) {
      setBioStmt.run({ userId, value: bio });
    },
    getEquippedBg(_groupId, userId) {
      return getUserProfileStmt.get(userId)?.equipped_bg ?? 'default';
    },
    setEquippedBg(_groupId, userId, backgroundId) {
      setEquippedBgStmt.run({ userId, value: backgroundId });
    },
    getEquippedFrame(_groupId, userId) {
      return getUserProfileStmt.get(userId)?.equipped_frame ?? null;
    },
    setEquippedFrame(_groupId, userId, frameId) {
      setEquippedFrameStmt.run({ userId, value: frameId });
    },
    getEquippedTheme(_groupId, userId) {
      return getUserProfileStmt.get(userId)?.equipped_theme ?? 'padrao';
    },
    setEquippedTheme(_groupId, userId, themeId) {
      setEquippedThemeStmt.run({ userId, value: themeId });
    },
    isVip(userJid) {
      return Boolean(isVipStmt.get(userJid));
    },
    addVip(userJid) {
      addVipStmt.run(userJid, new Date().toISOString());
      return true;
    },
    removeVip(userJid) {
      return removeVipStmt.run(userJid).changes > 0;
    },
    getRanking(groupId, gameId = null, limit = 10) {
      return gameId
        ? gameRanking.all(groupId, gameId, limit)
        : generalRanking.all(groupId, limit);
    },
    getGlobalRanking(gameId = null, limit = 10) {
      return gameId
        ? globalGameRanking.all(gameId, limit)
        : globalAllGamesRanking.all(limit);
    },
    getXpRanking(groupId, limit = 10) {
      return groupXpRanking.all(groupId, limit);
    },
    getXpRankingGlobal(limit = 10) {
      return globalXpRanking.all(limit);
    },
    getGlobalXpRanking(limit = 10) {
      return globalXpRanking.all(limit);
    },
    getCoinsRanking(groupId, limit = 10) {
      return groupCoinsRanking.all(groupId, groupId, limit);
    },
    getCoinsRankingGlobal(limit = 10) {
      return globalCoinsRanking.all(limit);
    },
    getGroupActivity(groupId, limit = 50) {
      return groupActivity.all(groupId, limit);
    },
    getActiveGroupMembers(groupId, limit = 50) {
      return groupActivity.all(groupId, limit);
    },
    getBestRecordGroup(gameId) {
      return bestRecordGroup.get(gameId) ?? null;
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
        coop_enabled: 1,
        xp_enabled: 1,
        games_enabled: 1,
        ai_enabled: 1,
        bot_enabled: 1,
      };
    },
    setGroupSettings(chatId, settings, defaultPrefix = '!') {
      setGroupSettings(chatId, settings, defaultPrefix);
    },
    getDatabasePath() {
      return dbPath;
    },
    /** Cópia consistente do SQLite (segura com WAL) para o caminho informado. */
    async backup(destinationPath) {
      if (!destinationPath) throw new Error('caminho de destino do backup é obrigatório');
      fs.mkdirSync(path.dirname(path.resolve(destinationPath)), { recursive: true });
      await db.backup(destinationPath);
      return destinationPath;
    },
    close() {
      db.close();
    },
  };

  // Posições dos argumentos que são IDs de usuário: passam pelo ID canônico.
  const userArgs = {
    addWin: [2], recordGroupMessage: [1], recordGroupActivity: [1], addMessageXp: [1],
    setUserName: [0], addRewards: [1], listUserItems: [1], hasUserItem: [1],
    addWarning: [1], getWarningCount: [1], clearWarnings: [1],
    purchaseItem: [1], purchaseConsumable: [1], getInventory: [1], consumeItem: [1], refundItem: [1],
    transferCoins: [1, 2], claimDaily: [1], getProfile: [1], getBio: [1], setBio: [1],
    getEquippedBg: [1], setEquippedBg: [1], getEquippedFrame: [1], setEquippedFrame: [1],
    getEquippedTheme: [1], setEquippedTheme: [1], isVip: [0], addVip: [0], removeVip: [0],
    getMarriage: [0], areMarried: [0, 1], marryUsers: [0, 1], divorceUser: [0],
  };
  for (const [name, positions] of Object.entries(userArgs)) {
    const original = api[name];
    api[name] = (...args) => {
      for (const position of positions) args[position] = identity.resolve(args[position]);
      return original(...args);
    };
  }
  return api;
}

export function hasVipAccess(db, jid) {
  const isOwner = typeof db.isOwner === 'function'
    ? db.isOwner(jid)
    : getOwnerJids().includes(jid);
  return Boolean(isOwner || db.isVip(jid));
}
