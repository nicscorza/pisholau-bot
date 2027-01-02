// Persistência de vitórias e recordes (SQLite via better-sqlite3).
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { getOwnerJids } from '../config.js';
import { createIdentityStore } from './identity.js';
import {
  DEFAULT_JOB_ID,
  JOBS,
  MARKET_ASSETS,
  MARKET_INTERVAL_MS,
  jobByIdOrNumber,
  marketAssetByCode,
  randomInt,
  rollMarketVariation,
} from '../data/economy.js';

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
  equipped_theme TEXT NOT NULL DEFAULT 'padrao',
  bank_balance INTEGER NOT NULL DEFAULT 0,
  job_id TEXT NOT NULL DEFAULT 'panfleteiro',
  last_work_at TEXT DEFAULT NULL,
  last_crime_at TEXT DEFAULT NULL
);

CREATE TABLE IF NOT EXISTS rob_cooldowns (
  robber_id TEXT NOT NULL,
  victim_id TEXT NOT NULL,
  last_rob_at TEXT NOT NULL,
  PRIMARY KEY (robber_id, victim_id)
);

CREATE TABLE IF NOT EXISTS market_assets (
  code TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  price REAL NOT NULL,
  variation REAL NOT NULL DEFAULT 0,
  news TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_investments (
  user_id TEXT NOT NULL,
  asset_code TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 0,
  avg_cost REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, asset_code)
);

CREATE TABLE IF NOT EXISTS user_items (
  user_jid TEXT NOT NULL,
  item_id TEXT NOT NULL,
  purchased_at TEXT NOT NULL,
  PRIMARY KEY (user_jid, item_id)
);

CREATE TABLE IF NOT EXISTS vip_users (
  user_jid TEXT PRIMARY KEY,
  granted_at TEXT,
  tier TEXT NOT NULL DEFAULT 'vip',
  expires_at TEXT DEFAULT NULL,
  daily_budget_brl REAL NOT NULL DEFAULT 0,
  granted_by TEXT
);

CREATE TABLE IF NOT EXISTS vip_groups (
  group_jid TEXT PRIMARY KEY NOT NULL,
  group_name TEXT,
  owner_jid TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ativo',
  expires_at TEXT DEFAULT NULL,
  max_slots INTEGER NOT NULL DEFAULT 5,
  daily_budget_brl REAL NOT NULL DEFAULT 0.25,
  user_cooldown_sec INTEGER NOT NULL DEFAULT 5,
  group_cooldown_sec INTEGER NOT NULL DEFAULT 2,
  bot_name TEXT,
  system_prompt TEXT,
  created_at TEXT,
  granted_by TEXT
);

CREATE TABLE IF NOT EXISTS vip_slots (
  group_jid TEXT NOT NULL,
  user_jid TEXT NOT NULL,
  granted_by TEXT,
  granted_at TEXT,
  PRIMARY KEY (group_jid, user_jid)
);
CREATE INDEX IF NOT EXISTS idx_vip_slots_user ON vip_slots (user_jid);

CREATE TABLE IF NOT EXISTS ai_usage_daily (
  date TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  cost_brl REAL NOT NULL DEFAULT 0,
  msg_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (date, scope_type, scope_id, provider)
);
CREATE INDEX IF NOT EXISTS idx_ai_usage_scope ON ai_usage_daily (date, scope_type, scope_id);

CREATE TABLE IF NOT EXISTS ai_free_usage (
  date TEXT NOT NULL,
  hour_key TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (date, hour_key, scope_type, scope_id)
);
CREATE INDEX IF NOT EXISTS idx_ai_free_usage_scope ON ai_free_usage (date, scope_type, scope_id);

CREATE TABLE IF NOT EXISTS ai_model_usage (
  date TEXT NOT NULL,
  hour_key TEXT NOT NULL,
  model TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT '',
  requests INTEGER NOT NULL DEFAULT 0,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (date, hour_key, model)
);
CREATE INDEX IF NOT EXISTS idx_ai_model_usage_date ON ai_model_usage (date, model);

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

-- Casamento extra exclusivo do dono do bot. O casamento oficial com o Pisholau
-- continua em "marriages"; esta tabela guarda apenas a pessoa extra escolhida.
CREATE TABLE IF NOT EXISTS owner_extra_marriages (
  owner_jid TEXT PRIMARY KEY NOT NULL,
  partner_jid TEXT NOT NULL UNIQUE,
  married_at TEXT NOT NULL
);
`;

/** Cria o banco. Para começar do zero, remova o arquivo antes de iniciar o bot. */
export function createDatabase(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec(SCHEMA);

  // Migração dos VIPs legados: todos viram tier "vip", sem DeepSeek e sem expiração.
  const vipUserColumns = new Set(db.pragma('table_info(vip_users)').map((column) => column.name));
  const vipUserMigrations = [
    ['tier', "TEXT NOT NULL DEFAULT 'vip'"],
    ['expires_at', 'TEXT DEFAULT NULL'],
    ['daily_budget_brl', 'REAL NOT NULL DEFAULT 0'],
    ['granted_by', 'TEXT'],
  ];
  for (const [column, definition] of vipUserMigrations) {
    if (!vipUserColumns.has(column)) {
      db.exec(`ALTER TABLE vip_users ADD COLUMN ${column} ${definition}`);
    }
  }
  db.exec("UPDATE vip_users SET tier = 'vip' WHERE tier IS NULL OR tier = '' OR tier NOT IN ('vip', 'vip+')");
  db.exec('UPDATE vip_users SET daily_budget_brl = 0 WHERE tier = \'vip\' AND (daily_budget_brl IS NULL OR daily_budget_brl < 0)');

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
      ['bank_balance', 'INTEGER NOT NULL DEFAULT 0'],
      ['job_id', "TEXT NOT NULL DEFAULT 'panfleteiro'"],
      ['last_work_at', 'TEXT DEFAULT NULL'],
      ['last_crime_at', 'TEXT DEFAULT NULL'],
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
        daily_streak, xp, bio, equipped_bg, equipped_frame, equipped_theme,
        bank_balance, job_id, last_work_at, last_crime_at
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
          bank_balance: 0,
          job_id: DEFAULT_JOB_ID,
          last_work_at: null,
          last_crime_at: null,
        };
        profiles.set(row.user_jid, profile);
      }
      for (const field of ['coins', 'hints', 'skips', 'xp', 'bank_balance']) {
        profile[field] += Number(row[field] ?? 0);
      }
      if (row.job_id) profile.job_id = row.job_id;
      for (const field of ['last_work_at', 'last_crime_at']) {
        if (row[field] && (!profile[field] || row[field] > profile[field])) profile[field] = row[field];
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

    // Preserva o XP legado quando ele ainda não existe em group_message_xp.
    if (groupColumn) {
      const legacyXpRows = db.prepare(`
        SELECT ${groupColumn} AS group_id, ${userColumn} AS user_id, user_name, xp
        FROM user_profiles
        WHERE xp > 0 AND ${groupColumn} IS NOT NULL
      `).all();
      const nowIso = new Date().toISOString();
      const preserveLegacyXp = db.prepare(`
        INSERT INTO group_message_xp (group_id, user_id, user_name, xp, updated_at)
        VALUES (@groupId, @userId, @userName, @xp, @now)
        ON CONFLICT(group_id, user_id) DO UPDATE SET
          xp = CASE WHEN group_message_xp.xp = 0 THEN excluded.xp ELSE group_message_xp.xp END,
          user_name = COALESCE(group_message_xp.user_name, excluded.user_name)
      `);
      for (const row of legacyXpRows) {
        if (!row.group_id || !row.user_id) continue;
        preserveLegacyXp.run({
          groupId: row.group_id,
          userId: row.user_id,
          userName: row.user_name ?? null,
          xp: Number(row.xp) || 0,
          now: nowIso,
        });
      }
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
        equipped_theme TEXT NOT NULL DEFAULT 'padrao',
        bank_balance INTEGER NOT NULL DEFAULT 0,
        job_id TEXT NOT NULL DEFAULT 'panfleteiro',
        last_work_at TEXT DEFAULT NULL,
        last_crime_at TEXT DEFAULT NULL
      )
    `);
    const insertProfile = db.prepare(`
      INSERT INTO user_profiles_global (
        user_jid, user_name, coins, hints, skips, last_daily_at, daily_streak, xp,
        bio, equipped_bg, equipped_frame, equipped_theme,
        bank_balance, job_id, last_work_at, last_crime_at
      ) VALUES (
        @user_jid, @user_name, @coins, @hints, @skips, @last_daily_at, @daily_streak, @xp,
        @bio, @equipped_bg, @equipped_frame, @equipped_theme,
        @bank_balance, @job_id, @last_work_at, @last_crime_at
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
  const subtractRewardsStmt = db.prepare(`
    UPDATE user_profiles
    SET coins = MAX(0, coins - @coins),
        xp = MAX(0, xp - @xp)
    WHERE user_jid = @userId
  `);
  const getProfileRewardsStmt = db.prepare(
    'SELECT coins, xp FROM user_profiles WHERE user_jid = ?',
  );
  const getGroupXpRowsStmt = db.prepare(`
    SELECT group_id, xp
    FROM group_message_xp
    WHERE user_id = @userId AND xp > 0
    ORDER BY CASE WHEN group_id = @groupId THEN 0 ELSE 1 END, xp DESC, group_id ASC
  `);
  const setGroupXpStmt = db.prepare(`
    UPDATE group_message_xp
    SET xp = @xp, updated_at = @now
    WHERE group_id = @groupId AND user_id = @userId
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
      equipped_bg, equipped_frame, equipped_theme,
      bank_balance, job_id, last_work_at, last_crime_at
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
  const getExtraByOwnerStmt = db.prepare(
    'SELECT owner_jid, partner_jid, married_at FROM owner_extra_marriages WHERE owner_jid = ?',
  );
  const getExtraByPartnerStmt = db.prepare(
    'SELECT owner_jid, partner_jid, married_at FROM owner_extra_marriages WHERE partner_jid = ?',
  );
  const insertExtraMarriageStmt = db.prepare(
    'INSERT INTO owner_extra_marriages (owner_jid, partner_jid, married_at) VALUES (?, ?, ?)',
  );
  const deleteExtraMarriageStmt = db.prepare(
    'DELETE FROM owner_extra_marriages WHERE owner_jid = ? AND partner_jid = ?',
  );
  function getExtraMarriage(userJid) {
    if (!userJid) return null;
    const row = getExtraByOwnerStmt.get(userJid) ?? getExtraByPartnerStmt.get(userJid);
    if (!row) return null;
    return {
      user_a: row.owner_jid,
      user_b: row.partner_jid,
      owner_jid: row.owner_jid,
      partner_jid: row.owner_jid === userJid ? row.partner_jid : row.owner_jid,
      married_at: row.married_at,
      extra: true,
    };
  }
  function getMarriage(userJid) {
    if (!userJid) return null;
    const row = getMarriageStmt.get(userJid, userJid);
    if (!row) return getExtraMarriage(userJid);
    return {
      user_a: row.user_a,
      user_b: row.user_b,
      partner_jid: row.user_a === userJid ? row.user_b : row.user_a,
      married_at: row.married_at,
    };
  }
  function getDisplayMarriage(userJid) {
    if (!userJid) return null;
    // Para o dono, o casamento extra tem prioridade na exibição; Pisholau continua
    // guardado em "marriages" como casamento oficial interno.
    const extra = getExtraMarriage(userJid);
    if (extra) return extra;
    return getMarriage(userJid);
  }
  const debitPairMarriageCost = (userA, userB, cost) => {
    if (cost <= 0) return null;
    const balanceA = getCoinsStmt.get(userA)?.coins ?? 0;
    const balanceB = getCoinsStmt.get(userB)?.coins ?? 0;
    const missing = [];
    if (balanceA < cost) missing.push({ jid: userA, balance: balanceA });
    if (balanceB < cost) missing.push({ jid: userB, balance: balanceB });
    if (missing.length) return missing;
    debitCoinsStmt.run(cost, userA);
    debitCoinsStmt.run(cost, userB);
    return null;
  };
  const marryUsers = db.transaction((userA, userB, cost = 1000, nowMs = Date.now()) => {
    if (!userA || !userB || userA === userB) {
      return { ok: false, reason: 'invalid_pair' };
    }
    const existingA = getMarriage(userA);
    const existingB = getMarriage(userB);
    const ownerA = isOwnerJid(userA);
    const ownerB = isOwnerJid(userB);
    if (ownerA || ownerB) {
      // Exclusivo do dono: um único casamento extra, sem tocar no casamento com o Pisholau.
      const ownerJid = ownerA ? userA : userB;
      const partnerJid = ownerA ? userB : userA;
      const extraExisting = getExtraMarriage(ownerJid);
      if (extraExisting) {
        return { ok: false, reason: 'already_married', user: ownerJid, partner: extraExisting.partner_jid };
      }
      const partnerExisting = ownerA ? existingB : existingA;
      if (partnerExisting) {
        return { ok: false, reason: 'already_married', user: partnerJid, partner: partnerExisting.partner_jid };
      }
      const ownerExisting = ownerA ? existingA : existingB;
      const ownerBaseIsBot = Boolean(ownerExisting && (
        knownBotJids.has(ownerExisting.partner_jid)
        || knownBotJids.has(identity.resolve(ownerExisting.partner_jid))
      ));
      if (ownerExisting && !ownerBaseIsBot) {
        return { ok: false, reason: 'already_married', user: ownerJid, partner: ownerExisting.partner_jid };
      }
      const missing = debitPairMarriageCost(userA, userB, cost);
      if (missing) return { ok: false, reason: 'insufficient_funds', missing };
      const marriedAt = new Date(nowMs).toISOString();
      insertExtraMarriageStmt.run(ownerJid, partnerJid, marriedAt);
      return {
        ok: true,
        user_a: ownerJid,
        user_b: partnerJid,
        married_at: marriedAt,
        cost,
        extra: true,
      };
    }
    if (existingA) return { ok: false, reason: 'already_married', user: userA, partner: existingA.partner_jid };
    if (existingB) return { ok: false, reason: 'already_married', user: userB, partner: existingB.partner_jid };
    const missing = debitPairMarriageCost(userA, userB, cost);
    if (missing) return { ok: false, reason: 'insufficient_funds', missing };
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
    const extra = getExtraMarriage(userJid);
    if (extra) {
      if (cost > 0) {
        const balance = getCoinsStmt.get(userJid)?.coins ?? 0;
        if (balance < cost) {
          return { ok: false, reason: 'insufficient_funds', balance, cost };
        }
        debitCoinsStmt.run(cost, userJid);
      }
      deleteExtraMarriageStmt.run(extra.owner_jid, extra.partner_jid);
      return { ok: true, partner_jid: extra.partner_jid, cost, extra: true };
    }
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
    const base = randomInt(150, 250);
    const streakBonus = Math.min((dailyStreak - 1) * 25, 500);
    const reward = base + streakBonus;
    claimDailyStmt.run({
      userId,
      reward,
      lastDailyAt: new Date(nowMs).toISOString(),
      dailyStreak,
    });
    return { claimed: true, reward, base, streakBonus, dailyStreak };
  });

  // ===== Economia: banco, pix, empregos, crimes, roubo, apostas e Mini-Bolsa =====
  const getBankStmt = db.prepare(
    'SELECT coins, bank_balance, job_id, last_work_at, last_crime_at FROM user_profiles WHERE user_jid = ?',
  );
  const depositCoinsTx = db.transaction((userId, amount) => {
    const row = getBankStmt.get(userId);
    const wallet = row?.coins ?? 0;
    if (amount <= 0) return { ok: false, reason: 'invalid_amount' };
    if (wallet < amount) {
      return { ok: false, reason: 'insufficient_funds', balance: wallet, bank: row?.bank_balance ?? 0 };
    }
    db.prepare('UPDATE user_profiles SET coins = coins - ?, bank_balance = bank_balance + ? WHERE user_jid = ?')
      .run(amount, amount, userId);
    return {
      ok: true,
      amount,
      balance: wallet - amount,
      bank: (row?.bank_balance ?? 0) + amount,
    };
  });
  const withdrawCoinsTx = db.transaction((userId, amount) => {
    const row = getBankStmt.get(userId);
    const bank = row?.bank_balance ?? 0;
    if (amount <= 0) return { ok: false, reason: 'invalid_amount' };
    if (bank < amount) {
      return { ok: false, reason: 'insufficient_funds', balance: row?.coins ?? 0, bank };
    }
    db.prepare('UPDATE user_profiles SET coins = coins + ?, bank_balance = bank_balance - ? WHERE user_jid = ?')
      .run(amount, amount, userId);
    return {
      ok: true,
      amount,
      balance: (row?.coins ?? 0) + amount,
      bank: bank - amount,
    };
  });
  const pixCoinsTx = db.transaction((fromJid, toJid, amount) => {
    if (!fromJid || !toJid || fromJid === toJid) return { ok: false, reason: 'self_pix' };
    if (!Number.isSafeInteger(amount) || amount <= 0) return { ok: false, reason: 'invalid_amount' };
    const balance = getCoinsStmt.get(fromJid)?.coins ?? 0;
    if (balance < amount) {
      return { ok: false, reason: 'insufficient_funds', balance };
    }
    debitCoinsStmt.run(amount, fromJid);
    creditCoinsStmt.run(toJid, amount);
    return { ok: true, amount, balance: balance - amount };
  });
  const buyJobTx = db.transaction((userId, jobId, cost) => {
    const job = JOBS.find((item) => item.id === jobId)
      ?? jobByIdOrNumber(jobId);
    if (!job) return { ok: false, reason: 'invalid_job' };
    const row = getBankStmt.get(userId);
    const current = row?.job_id || DEFAULT_JOB_ID;
    if (current === job.id) {
      return { ok: true, already: true, jobId: job.id, balance: row?.coins ?? 0 };
    }
    const balance = row?.coins ?? 0;
    if (balance < cost) {
      return { ok: false, reason: 'insufficient_funds', balance, cost };
    }
    if (cost > 0) debitCoinsStmt.run(cost, userId);
    db.prepare('UPDATE user_profiles SET job_id = ? WHERE user_jid = ?').run(job.id, userId);
    return { ok: true, already: false, jobId: job.id, job, cost, balance: balance - cost };
  });
  const getWorkCooldownRemaining = (lastAt, nowMs, cooldownMs) => {
    if (!lastAt) return 0;
    const parsed = Number.isFinite(Number(lastAt)) && !String(lastAt).includes('-')
      ? Number(lastAt)
      : Date.parse(lastAt);
    if (!Number.isFinite(parsed)) return 0;
    const elapsed = nowMs - parsed;
    return elapsed >= cooldownMs ? 0 : cooldownMs - Math.max(0, elapsed);
  };
  const workTx = db.transaction((userId, range, nowMs, random) => {
    const row = getBankStmt.get(userId);
    const jobId = row?.job_id || DEFAULT_JOB_ID;
    const remainingMs = getWorkCooldownRemaining(row?.last_work_at, nowMs, 30 * 60 * 1000);
    if (remainingMs > 0) {
      return { ok: false, reason: 'cooldown', remainingMs, jobId, balance: row?.coins ?? 0 };
    }
    const [min, max] = range;
    const amount = randomInt(min, max, random);
    creditCoinsStmt.run(userId, amount);
    db.prepare('UPDATE user_profiles SET last_work_at = ? WHERE user_jid = ?')
      .run(new Date(nowMs).toISOString(), userId);
    return { ok: true, amount, jobId, balance: (row?.coins ?? 0) + amount };
  });
  const crimeTx = db.transaction((userId, range, nowMs, random) => {
    const row = getBankStmt.get(userId);
    const jobId = row?.job_id || DEFAULT_JOB_ID;
    const remainingMs = getWorkCooldownRemaining(row?.last_crime_at, nowMs, 60 * 60 * 1000);
    if (remainingMs > 0) {
      return { ok: false, reason: 'cooldown', remainingMs, jobId, balance: row?.coins ?? 0 };
    }
    const [min, max] = range;
    const prize = randomInt(min, max, random);
    const success = random() < 0.55;
    const balance = row?.coins ?? 0;
    let amount = 0;
    let loss = 0;
    if (success) {
      amount = prize;
      creditCoinsStmt.run(userId, amount);
    } else {
      const rolledLoss = Math.round(prize * 0.4);
      loss = Math.min(balance, rolledLoss);
      if (loss > 0) debitCoinsStmt.run(loss, userId);
    }
    db.prepare('UPDATE user_profiles SET last_crime_at = ? WHERE user_jid = ?')
      .run(new Date(nowMs).toISOString(), userId);
    return {
      ok: true,
      success,
      prize,
      amount,
      loss,
      jobId,
      balance: success ? balance + amount : balance - loss,
    };
  });
  const robCooldownStmt = db.prepare(
    'SELECT last_rob_at FROM rob_cooldowns WHERE robber_id = ? AND victim_id = ?',
  );
  const upsertRobCooldownStmt = db.prepare(`
    INSERT INTO rob_cooldowns (robber_id, victim_id, last_rob_at)
    VALUES (?, ?, ?)
    ON CONFLICT(robber_id, victim_id) DO UPDATE SET last_rob_at = excluded.last_rob_at
  `);
  const robTx = db.transaction((robberId, victimId, nowMs, random) => {
    if (!robberId || !victimId || robberId === victimId) {
      return { ok: false, reason: 'invalid_target' };
    }
    const cooldownRow = robCooldownStmt.get(robberId, victimId);
    const remainingMs = getWorkCooldownRemaining(cooldownRow?.last_rob_at, nowMs, 60 * 60 * 1000);
    if (remainingMs > 0) {
      return { ok: false, reason: 'cooldown', remainingMs };
    }
    const robberRow = getBankStmt.get(robberId);
    const victimRow = getBankStmt.get(victimId);
    const victimWallet = victimRow?.coins ?? 0;
    const robberWallet = robberRow?.coins ?? 0;
    if (victimWallet <= 0) {
      return { ok: false, reason: 'empty_wallet', balance: robberWallet, victimBalance: victimWallet };
    }
    const success = random() < 0.5;
    let amount = 0;
    let fine = 0;
    if (success) {
      amount = Math.max(1, Math.floor(victimWallet * 0.2));
      amount = Math.min(amount, victimWallet);
      debitCoinsStmt.run(amount, victimId);
      creditCoinsStmt.run(robberId, amount);
    } else {
      fine = Math.min(robberWallet, 100);
      if (fine > 0) {
        debitCoinsStmt.run(fine, robberId);
        creditCoinsStmt.run(victimId, fine);
      }
    }
    upsertRobCooldownStmt.run(robberId, victimId, new Date(nowMs).toISOString());
    return {
      ok: true,
      success,
      amount,
      fine,
      balance: success ? robberWallet + amount : robberWallet - fine,
      victimBalance: success ? victimWallet - amount : victimWallet + fine,
    };
  });
  const resolveBetTx = db.transaction((userId, amount, payout = 0) => {
    if (!Number.isSafeInteger(amount) || amount <= 0) return { ok: false, reason: 'invalid_amount' };
    const balance = getCoinsStmt.get(userId)?.coins ?? 0;
    if (balance < amount) {
      return { ok: false, reason: 'insufficient_funds', balance, cost: amount };
    }
    debitCoinsStmt.run(amount, userId);
    if (payout > 0) creditCoinsStmt.run(userId, payout);
    return { ok: true, balance: balance - amount + Math.max(0, payout), payout };
  });
  const holdBetTx = db.transaction((userId, amount) => {
    if (!Number.isSafeInteger(amount) || amount <= 0) return { ok: false, reason: 'invalid_amount' };
    const balance = getCoinsStmt.get(userId)?.coins ?? 0;
    if (balance < amount) {
      return { ok: false, reason: 'insufficient_funds', balance, cost: amount };
    }
    debitCoinsStmt.run(amount, userId);
    return { ok: true, balance: balance - amount };
  });
  const creditCoinsTx = db.transaction((userId, amount) => {
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      return { ok: false, reason: 'invalid_amount' };
    }
    creditCoinsStmt.run(userId, amount);
    return { ok: true, balance: (getCoinsStmt.get(userId)?.coins ?? 0) };
  });
  const resolveDuelTx = db.transaction((challengerId, targetId, amount, winnerId) => {
    if (!Number.isSafeInteger(amount) || amount <= 0) return { ok: false, reason: 'invalid_amount' };
    if (!challengerId || !targetId || challengerId === targetId) {
      return { ok: false, reason: 'invalid_target' };
    }
    if (winnerId !== challengerId && winnerId !== targetId) {
      return { ok: false, reason: 'invalid_winner' };
    }
    const balanceA = getCoinsStmt.get(challengerId)?.coins ?? 0;
    const balanceB = getCoinsStmt.get(targetId)?.coins ?? 0;
    if (balanceA < amount || balanceB < amount) {
      return {
        ok: false,
        reason: 'insufficient_funds',
        balance: balanceA,
        targetBalance: balanceB,
        cost: amount,
      };
    }
    debitCoinsStmt.run(amount, challengerId);
    debitCoinsStmt.run(amount, targetId);
    creditCoinsStmt.run(winnerId, amount * 2);
    return {
      ok: true,
      winnerId,
      amount,
      prize: amount * 2,
      balanceA: challengerId === winnerId ? balanceA + amount : balanceA - amount,
      balanceB: targetId === winnerId ? balanceB + amount : balanceB - amount,
    };
  });
  const setJobStmt = db.prepare('UPDATE user_profiles SET job_id = ? WHERE user_jid = ?');

  // Mini-Bolsa: atualização preguiçosa por timestamp (1 ciclo por hora).
  const marketColumns = new Set(db.pragma('table_info(market_assets)').map((column) => column.name));
  if (marketColumns.size > 0) {
    const insertMissingAsset = db.prepare(`
      INSERT OR IGNORE INTO market_assets (code, name, price, variation, news, updated_at)
      VALUES (?, ?, ?, 0, ?, ?)
    `);
    const nowIso = new Date().toISOString();
    for (const asset of MARKET_ASSETS) {
      insertMissingAsset.run(asset.code, asset.name, asset.initialPrice, asset.news[0]?.text ?? '', nowIso);
    }
  }
  const listAssetsStmt = db.prepare(
    'SELECT code, name, price, variation, news, updated_at FROM market_assets',
  );
  const getAssetStmt = db.prepare(
    'SELECT code, name, price, variation, news, updated_at FROM market_assets WHERE code = ?',
  );
  const updateAssetStmt = db.prepare(
    'UPDATE market_assets SET price = ?, variation = ?, news = ?, updated_at = ? WHERE code = ?',
  );
  const parseTimestamp = (value) => {
    if (typeof value === 'number') return value;
    if (!value) return NaN;
    const asNumber = Number(value);
    if (Number.isFinite(asNumber) && !String(value).includes('-')) return asNumber;
    return Date.parse(String(value));
  };
  const refreshMarketTx = db.transaction((nowMs, random) => {
    const rows = listAssetsStmt.all();
    let updatedCount = 0;
    for (const row of rows) {
      const def = marketAssetByCode(row.code);
      if (!def) continue;
      let lastMs = parseTimestamp(row.updated_at);
      if (!Number.isFinite(lastMs)) lastMs = nowMs;
      let cycles = Math.floor((nowMs - lastMs) / MARKET_INTERVAL_MS);
      if (cycles <= 0) continue;
      const capped = cycles > 48;
      if (capped) cycles = 48;
      let price = Number(row.price) || def.initialPrice;
      let variation = Number(row.variation) || 0;
      let news = row.news || def.news[0]?.text || '';
      for (let i = 0; i < cycles; i += 1) {
        const picked = def.news[Math.floor(random() * def.news.length)] ?? def.news[0];
        news = picked?.text ?? news;
        variation = rollMarketVariation(def, picked?.bias ?? 0, random);
        price = Math.max(1, Math.round(price * (1 + variation / 100) * 100) / 100);
      }
      const nextMs = capped ? nowMs : lastMs + cycles * MARKET_INTERVAL_MS;
      updateAssetStmt.run(
        price,
        variation,
        news,
        new Date(nextMs).toISOString(),
        row.code,
      );
      updatedCount += cycles;
    }
    return updatedCount;
  });
  const getMarketRows = (nowMs, random = Math.random) => {
    refreshMarketTx(nowMs, random);
    const rows = listAssetsStmt.all();
    const order = new Map(MARKET_ASSETS.map((asset, index) => [asset.code, index]));
    rows.sort((a, b) => (order.get(a.code) ?? 999) - (order.get(b.code) ?? 999));
    let nextUpdateMs = MARKET_INTERVAL_MS;
    for (const row of rows) {
      const lastMs = parseTimestamp(row.updated_at);
      if (Number.isFinite(lastMs)) {
        nextUpdateMs = Math.min(nextUpdateMs, Math.max(0, lastMs + MARKET_INTERVAL_MS - nowMs));
      }
    }
    return {
      assets: rows.map((row) => ({
        ...row,
        price: Math.round(Number(row.price) * 100) / 100,
        variation: Math.round(Number(row.variation) * 100) / 100,
      })),
      nextUpdateMs,
    };
  };
  const buyAssetTx = db.transaction((userId, code, amountArg, nowMs, random) => {
    const def = marketAssetByCode(code);
    if (!def) return { ok: false, reason: 'invalid_asset' };
    refreshMarketTx(nowMs, random);
    const asset = getAssetStmt.get(def.code);
    if (!asset) return { ok: false, reason: 'invalid_asset' };
    const price = Number(asset.price);
    const row = getBankStmt.get(userId);
    const wallet = row?.coins ?? 0;
    const bank = row?.bank_balance ?? 0;
    const available = wallet + bank;
    const wantsAll = String(amountArg).toLowerCase() === 'tudo';
    const spend = wantsAll ? available : Number(amountArg);
    if (!Number.isFinite(spend) || spend <= 0 || !Number.isFinite(price) || price <= 0) {
      return { ok: false, reason: 'invalid_amount' };
    }
    if (spend > available) {
      return { ok: false, reason: 'insufficient_funds', balance: wallet, bank };
    }
    const quantity = Math.floor(spend / price);
    if (quantity < 1) {
      return { ok: false, reason: 'insufficient_for_share', price, minCost: price, balance: wallet, bank };
    }
    const actualCost = Math.round(quantity * price);
    if (actualCost > available) {
      return { ok: false, reason: 'insufficient_funds', balance: wallet, bank };
    }
    const fromWallet = Math.min(wallet, actualCost);
    const fromBank = actualCost - fromWallet;
    db.prepare('UPDATE user_profiles SET coins = coins - ?, bank_balance = bank_balance - ? WHERE user_jid = ?')
      .run(fromWallet, fromBank, userId);
    const existing = db.prepare(
      'SELECT quantity, avg_cost FROM user_investments WHERE user_id = ? AND asset_code = ?',
    ).get(userId, def.code);
    const previousQty = existing?.quantity ?? 0;
    const previousAvg = existing?.avg_cost ?? 0;
    const newQty = previousQty + quantity;
    const newAvg = (previousQty * previousAvg + actualCost) / newQty;
    db.prepare(`
      INSERT INTO user_investments (user_id, asset_code, quantity, avg_cost)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id, asset_code) DO UPDATE SET
        quantity = excluded.quantity,
        avg_cost = excluded.avg_cost
    `).run(userId, def.code, newQty, newAvg);
    return {
      ok: true,
      code: def.code,
      name: asset.name,
      quantity,
      price,
      spent: actualCost,
      balance: wallet - fromWallet,
      bank: bank - fromBank,
      totalQuantity: newQty,
    };
  });
  const sellAssetTx = db.transaction((userId, code, quantityArg, nowMs, random) => {
    const def = marketAssetByCode(code);
    if (!def) return { ok: false, reason: 'invalid_asset' };
    refreshMarketTx(nowMs, random);
    const asset = getAssetStmt.get(def.code);
    if (!asset) return { ok: false, reason: 'invalid_asset' };
    const price = Number(asset.price);
    const holding = db.prepare(
      'SELECT quantity, avg_cost FROM user_investments WHERE user_id = ? AND asset_code = ?',
    ).get(userId, def.code);
    const held = holding?.quantity ?? 0;
    if (held <= 0) return { ok: false, reason: 'no_shares', code: def.code };
    const wantsAll = ['tudo', 'all'].includes(String(quantityArg).toLowerCase());
    const quantity = wantsAll ? held : Number(quantityArg);
    if (!Number.isInteger(quantity) || quantity <= 0) {
      return { ok: false, reason: 'invalid_amount', held };
    }
    if (quantity > held) {
      return { ok: false, reason: 'insufficient_shares', held, requested: quantity };
    }
    const credit = Math.round(quantity * price);
    const remaining = held - quantity;
    if (remaining <= 0) {
      db.prepare('DELETE FROM user_investments WHERE user_id = ? AND asset_code = ?')
        .run(userId, def.code);
    } else {
      db.prepare('UPDATE user_investments SET quantity = ? WHERE user_id = ? AND asset_code = ?')
        .run(remaining, userId, def.code);
    }
    creditCoinsStmt.run(userId, credit);
    return {
      ok: true,
      code: def.code,
      name: asset.name,
      quantity,
      price,
      credit,
      remaining,
      balance: (getCoinsStmt.get(userId)?.coins ?? 0),
    };
  });
  const getInvestments = (userId, nowMs = Date.now(), random = Math.random) => {
    refreshMarketTx(nowMs, random);
    const rows = db.prepare(`
      SELECT ui.asset_code AS code, ma.name, ui.quantity, ui.avg_cost, ma.price, ma.variation, ma.news
      FROM user_investments ui
      INNER JOIN market_assets ma ON ma.code = ui.asset_code
      WHERE ui.user_id = ? AND ui.quantity > 0
      ORDER BY ui.asset_code
    `).all(userId);
    return rows.map((row) => ({
      ...row,
      price: Math.round(Number(row.price) * 100) / 100,
      value: Math.round(Number(row.quantity) * Number(row.price)),
    }));
  };
  const groupWealthRanking = db.prepare(`
    SELECT
      p.user_jid AS user_id,
      COALESCE(p.user_name, g.user_name) AS user_name,
      p.coins AS coins,
      p.bank_balance AS bank_balance,
      COALESCE(i.value, 0) AS investments_value,
      p.coins + p.bank_balance + COALESCE(i.value, 0) AS total_wealth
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
    LEFT JOIN (
      SELECT ui.user_id, SUM(ui.quantity * ma.price) AS value
      FROM user_investments ui
      INNER JOIN market_assets ma ON ma.code = ui.asset_code
      GROUP BY ui.user_id
    ) i ON i.user_id = p.user_jid
    WHERE p.coins + p.bank_balance + COALESCE(i.value, 0) > 0
    ORDER BY total_wealth DESC, user_name ASC
    LIMIT ?
  `);
  const globalWealthRanking = db.prepare(`
    SELECT
      p.user_jid AS user_id,
      p.user_name AS user_name,
      p.coins AS coins,
      p.bank_balance AS bank_balance,
      COALESCE(i.value, 0) AS investments_value,
      p.coins + p.bank_balance + COALESCE(i.value, 0) AS total_wealth
    FROM user_profiles p
    LEFT JOIN (
      SELECT ui.user_id, SUM(ui.quantity * ma.price) AS value
      FROM user_investments ui
      INNER JOIN market_assets ma ON ma.code = ui.asset_code
      GROUP BY ui.user_id
    ) i ON i.user_id = p.user_jid
    WHERE p.coins + p.bank_balance + COALESCE(i.value, 0) > 0
    ORDER BY total_wealth DESC, user_name ASC
    LIMIT ?
  `);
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
  const envNumberOr = (name, fallback) => {
    const parsed = Number(process.env[name]);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  };
  const defaultVipPlusBudget = () => envNumberOr('VIP_PLUS_DAILY_BUDGET_BRL', 0.05);
  const defaultVipGroupBudget = () => envNumberOr('VIP_GROUP_DAILY_BUDGET_BRL', 0.25);
  const expiryIsActive = (expiresAt, nowMs = Date.now()) => {
    if (!expiresAt) return true;
    const timestamp = Date.parse(expiresAt);
    return !Number.isFinite(timestamp) || timestamp > nowMs;
  };
  const getVipUserStmt = db.prepare(`
    SELECT user_jid, granted_at, tier, expires_at, daily_budget_brl, granted_by
    FROM vip_users WHERE user_jid = ?
  `);
  const upsertVipStmt = db.prepare(`
    INSERT INTO vip_users (user_jid, granted_at, tier, expires_at, daily_budget_brl, granted_by)
    VALUES (@userJid, @grantedAt, @tier, @expiresAt, @dailyBudgetBrl, @grantedBy)
    ON CONFLICT(user_jid) DO UPDATE SET
      granted_at = excluded.granted_at,
      tier = excluded.tier,
      expires_at = excluded.expires_at,
      daily_budget_brl = excluded.daily_budget_brl,
      granted_by = excluded.granted_by
  `);
  const removeVipStmt = db.prepare('DELETE FROM vip_users WHERE user_jid = ?');
  const removeVipTierStmt = db.prepare('DELETE FROM vip_users WHERE user_jid = ? AND tier = ?');
  const listVipUsersStmt = db.prepare(`
    SELECT user_jid, granted_at, tier, expires_at, daily_budget_brl, granted_by
    FROM vip_users
    ORDER BY COALESCE(granted_at, '') ASC, user_jid ASC
  `);
  const listVipUsersByTierStmt = db.prepare(`
    SELECT user_jid, granted_at, tier, expires_at, daily_budget_brl, granted_by
    FROM vip_users
    WHERE tier = ?
    ORDER BY COALESCE(granted_at, '') ASC, user_jid ASC
  `);

  const getVipGroupStmt = db.prepare('SELECT * FROM vip_groups WHERE group_jid = ?');
  const listVipGroupsStmt = db.prepare(`
    SELECT * FROM vip_groups
    ORDER BY COALESCE(created_at, '') ASC, group_jid ASC
  `);
  const insertVipGroupStmt = db.prepare(`
    INSERT INTO vip_groups (
      group_jid, group_name, owner_jid, status, expires_at, max_slots,
      daily_budget_brl, user_cooldown_sec, group_cooldown_sec,
      bot_name, system_prompt, created_at, granted_by
    ) VALUES (
      @groupJid, @groupName, @ownerJid, @status, @expiresAt, @maxSlots,
      @dailyBudgetBrl, @userCooldownSec, @groupCooldownSec,
      @botName, @systemPrompt, @createdAt, @grantedBy
    )
  `);
  const updateVipGroupStmt = db.prepare(`
    UPDATE vip_groups SET
      group_name = @groupName,
      owner_jid = @ownerJid,
      status = @status,
      expires_at = @expiresAt,
      max_slots = @maxSlots,
      daily_budget_brl = @dailyBudgetBrl,
      user_cooldown_sec = @userCooldownSec,
      group_cooldown_sec = @groupCooldownSec,
      bot_name = @botName,
      system_prompt = @systemPrompt,
      granted_by = @grantedBy
    WHERE group_jid = @groupJid
  `);
  const updateVipCooldownsStmt = db.prepare(`
    UPDATE vip_groups
    SET user_cooldown_sec = @userCooldownSec, group_cooldown_sec = @groupCooldownSec
    WHERE group_jid = @groupJid
  `);
  const deleteVipGroupStmt = db.prepare('DELETE FROM vip_groups WHERE group_jid = ?');
  const getVipSlotStmt = db.prepare(
    'SELECT group_jid, user_jid, granted_by, granted_at FROM vip_slots WHERE group_jid = ? AND user_jid = ?',
  );
  const insertVipSlotStmt = db.prepare(`
    INSERT INTO vip_slots (group_jid, user_jid, granted_by, granted_at)
    VALUES (@groupJid, @userJid, @grantedBy, @grantedAt)
    ON CONFLICT(group_jid, user_jid) DO NOTHING
  `);
  const deleteVipSlotStmt = db.prepare('DELETE FROM vip_slots WHERE group_jid = ? AND user_jid = ?');
  const deleteVipSlotsByGroupStmt = db.prepare('DELETE FROM vip_slots WHERE group_jid = ?');
  const listVipSlotsStmt = db.prepare(`
    SELECT s.group_jid, s.user_jid, s.granted_by, s.granted_at,
           v.tier, v.expires_at, v.daily_budget_brl
    FROM vip_slots s
    LEFT JOIN vip_users v ON v.user_jid = s.user_jid
    WHERE s.group_jid = ?
    ORDER BY
      CASE WHEN s.user_jid = (SELECT owner_jid FROM vip_groups WHERE group_jid = ?) THEN 0 ELSE 1 END,
      COALESCE(s.granted_at, '') ASC,
      s.rowid ASC
  `);
  const countVipSlotsStmt = db.prepare('SELECT COUNT(*) AS count FROM vip_slots WHERE group_jid = ?');
  const hasVipSlotMembershipStmt = db.prepare(`
    SELECT 1 FROM vip_slots s
    INNER JOIN vip_groups g ON g.group_jid = s.group_jid
    WHERE s.user_jid = ? AND g.status = 'ativo'
      AND (g.expires_at IS NULL OR g.expires_at = '' OR g.expires_at > ?)
    LIMIT 1
  `);
  const isVipGroupActive = (row, nowMs = Date.now()) => Boolean(
    row
    && row.status === 'ativo'
    && expiryIsActive(row.expires_at, nowMs),
  );
  const decorateVipGroup = (row, nowMs = Date.now()) => {
    if (!row) return null;
    const slots = listVipSlotsStmt.all(row.group_jid, row.group_jid).map((slot, index) => ({
      ...slot,
      position: index + 1,
      is_owner: slot.user_jid === row.owner_jid,
    }));
    return { ...row, active: isVipGroupActive(row, nowMs), slots };
  };
  const upsertVipGroupTx = db.transaction((options = {}) => {
    const groupJid = String(options.groupJid ?? '').trim();
    if (!groupJid) throw new TypeError('group_jid é obrigatório');
    const existing = getVipGroupStmt.get(groupJid) ?? null;
    const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const defaultDays = Math.max(0, Math.floor(envNumberOr('VIP_GROUP_DEFAULT_DAYS', 30)));
    const pick = (value, fallback) => (value === undefined || value === null ? fallback : value);
    const status = pick(options.status, existing?.status ?? 'ativo');
    let expiresAt;
    if (options.expiresAt !== undefined) expiresAt = options.expiresAt;
    else if (options.days !== undefined && Number.isFinite(Number(options.days))) {
      expiresAt = new Date(nowMs + Math.max(0, Number(options.days)) * 86_400_000).toISOString();
    } else if (existing) expiresAt = existing.expires_at;
    else expiresAt = new Date(nowMs + defaultDays * 86_400_000).toISOString();
    const ownerJid = identity.resolve(String(pick(options.ownerJid, existing?.owner_jid ?? '')).trim());
    if (!ownerJid) throw new TypeError('owner_jid é obrigatório');
    const row = {
      groupJid,
      groupName: pick(options.groupName ?? options.group_name, existing?.group_name ?? null),
      ownerJid,
      status,
      expiresAt,
      maxSlots: Math.max(1, Math.floor(Number(pick(options.maxSlots ?? options.max_slots, existing?.max_slots ?? envNumberOr('VIP_GROUP_DEFAULT_MAX_SLOTS', 5))))),
      dailyBudgetBrl: Math.max(0, Number(pick(options.dailyBudgetBrl ?? options.daily_budget_brl, existing?.daily_budget_brl ?? defaultVipGroupBudget()))),
      userCooldownSec: Math.max(0, Math.floor(Number(pick(options.userCooldownSec ?? options.user_cooldown_sec, existing?.user_cooldown_sec ?? envNumberOr('VIP_GROUP_USER_COOLDOWN_SEC', 5))))),
      groupCooldownSec: Math.max(0, Math.floor(Number(pick(options.groupCooldownSec ?? options.group_cooldown_sec, existing?.group_cooldown_sec ?? envNumberOr('VIP_GROUP_GROUP_COOLDOWN_SEC', 2))))),
      botName: pick(options.botName ?? options.bot_name, existing?.bot_name ?? null),
      systemPrompt: pick(options.systemPrompt ?? options.system_prompt, existing?.system_prompt ?? null),
      grantedBy: pick(options.grantedBy ?? options.granted_by, existing?.granted_by ?? null),
      createdAt: existing?.created_at ?? nowIso,
    };
    if (existing) updateVipGroupStmt.run(row);
    else insertVipGroupStmt.run(row);
    insertVipSlotStmt.run({
      groupJid,
      userJid: ownerJid,
      grantedBy: row.grantedBy ?? ownerJid,
      grantedAt: nowIso,
    });
    return getVipGroupStmt.get(groupJid);
  });
  const addVipSlotTx = db.transaction((groupJid, userJid, options = {}) => {
    const group = getVipGroupStmt.get(groupJid);
    if (!group) return { ok: false, reason: 'group_not_found' };
    if (!expiryIsActive(group.expires_at)) return { ok: false, reason: 'group_expired' };
    if (group.status !== 'ativo') return { ok: false, reason: 'group_inactive' };
    const canonicalUser = identity.resolve(userJid);
    const existing = getVipSlotStmt.get(groupJid, canonicalUser);
    const slots = listVipSlotsStmt.all(groupJid, groupJid);
    if (existing) {
      return {
        ok: false,
        reason: 'already_slot',
        slot: existing,
        slotCount: slots.length,
        maxSlots: group.max_slots,
      };
    }
    if (!options.ignoreLimit && slots.length >= group.max_slots) {
      return {
        ok: false,
        reason: 'limit_reached',
        slotCount: slots.length,
        maxSlots: group.max_slots,
      };
    }
    insertVipSlotStmt.run({
      groupJid,
      userJid: canonicalUser,
      grantedBy: identity.resolve(options.grantedBy ?? null) || null,
      grantedAt: new Date(Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now()).toISOString(),
    });
    return {
      ok: true,
      userJid: canonicalUser,
      slotCount: slots.length + 1,
      maxSlots: group.max_slots,
    };
  });
  const removeVipSlotTx = db.transaction((groupJid, userJid) => {
    const group = getVipGroupStmt.get(groupJid);
    if (!group) return { ok: false, reason: 'group_not_found' };
    const canonicalUser = identity.resolve(userJid);
    if (identity.resolve(group.owner_jid) === canonicalUser) {
      return { ok: false, reason: 'owner_slot' };
    }
    const deleting = getVipSlotStmt.get(groupJid, canonicalUser)
      ?? getVipSlotStmt.get(groupJid, userJid);
    if (!deleting) return { ok: false, reason: 'slot_not_found' };
    deleteVipSlotStmt.run(groupJid, deleting.user_jid);
    return { ok: true, userJid: deleting.user_jid };
  });
  const removeVipGroupTx = db.transaction((groupJid) => {
    const existing = getVipGroupStmt.get(groupJid);
    if (!existing) return false;
    deleteVipSlotsByGroupStmt.run(groupJid);
    deleteVipGroupStmt.run(groupJid);
    return true;
  });

  const upsertAiUsageStmt = db.prepare(`
    INSERT INTO ai_usage_daily (
      date, scope_type, scope_id, provider, tokens_in, tokens_out, cost_brl, msg_count
    ) VALUES (
      @date, @scopeType, @scopeId, @provider, @tokensIn, @tokensOut, @costBrl, 1
    )
    ON CONFLICT(date, scope_type, scope_id, provider) DO UPDATE SET
      tokens_in = ai_usage_daily.tokens_in + excluded.tokens_in,
      tokens_out = ai_usage_daily.tokens_out + excluded.tokens_out,
      cost_brl = ai_usage_daily.cost_brl + excluded.cost_brl,
      msg_count = ai_usage_daily.msg_count + 1
  `);
  const listAiUsageStmt = db.prepare(`
    SELECT date, scope_type, scope_id, provider, tokens_in, tokens_out, cost_brl, msg_count
    FROM ai_usage_daily
    WHERE date = ?
    ORDER BY scope_type, scope_id, provider
  `);
  const getAiUsageCostStmt = db.prepare(`
    SELECT COALESCE(SUM(cost_brl), 0) AS cost
    FROM ai_usage_daily
    WHERE date = ? AND scope_type = ? AND scope_id = ?
  `);
  const hasGroqFallbackStmt = db.prepare(`
    SELECT EXISTS (
      SELECT 1 FROM ai_usage_daily u
      INNER JOIN vip_groups g ON g.group_jid = u.scope_id
      WHERE u.date = ? AND u.scope_type = 'group' AND u.provider = 'groq'
        AND g.status = 'ativo'
        AND (g.expires_at IS NULL OR g.expires_at = '' OR g.expires_at > ?)
    ) AS found_group,
    EXISTS (
      SELECT 1 FROM ai_usage_daily u
      INNER JOIN vip_users v ON v.user_jid = u.scope_id
      WHERE u.date = ? AND u.scope_type = 'user' AND u.provider = 'groq'
        AND v.tier = 'vip+'
        AND (v.expires_at IS NULL OR v.expires_at = '' OR v.expires_at > ?)
    ) AS found_user
  `);
  const getFreeUsageHourStmt = db.prepare(`
    SELECT count FROM ai_free_usage
    WHERE date = ? AND hour_key = ? AND scope_type = ? AND scope_id = ?
  `);
  const getFreeUsageDayStmt = db.prepare(`
    SELECT COALESCE(SUM(count), 0) AS total FROM ai_free_usage
    WHERE date = ? AND scope_type = ? AND scope_id = ?
  `);
  const upsertFreeUsageStmt = db.prepare(`
    INSERT INTO ai_free_usage (date, hour_key, scope_type, scope_id, count)
    VALUES (@date, @hourKey, @scopeType, @scopeId, 1)
    ON CONFLICT(date, hour_key, scope_type, scope_id) DO UPDATE SET
      count = ai_free_usage.count + 1
  `);
  const upsertAiModelUsageStmt = db.prepare(`
    INSERT INTO ai_model_usage (
      date, hour_key, model, provider, requests, tokens_in, tokens_out
    ) VALUES (
      @date, @hourKey, @model, @provider, @requests, @tokensIn, @tokensOut
    )
    ON CONFLICT(date, hour_key, model) DO UPDATE SET
      provider = excluded.provider,
      requests = ai_model_usage.requests + excluded.requests,
      tokens_in = ai_model_usage.tokens_in + excluded.tokens_in,
      tokens_out = ai_model_usage.tokens_out + excluded.tokens_out
  `);
  const getAiModelHourUsageStmt = db.prepare(`
    SELECT COALESCE(requests, 0) AS requests,
      COALESCE(tokens_in, 0) AS tokens_in,
      COALESCE(tokens_out, 0) AS tokens_out,
      provider
    FROM ai_model_usage
    WHERE date = ? AND hour_key = ? AND model = ?
  `);
  const getAiModelDayUsageStmt = db.prepare(`
    SELECT COALESCE(SUM(requests), 0) AS requests,
      COALESCE(SUM(tokens_in), 0) AS tokens_in,
      COALESCE(SUM(tokens_out), 0) AS tokens_out
    FROM ai_model_usage
    WHERE date = ? AND model = ?
  `);
  const checkFreeUsage = (options = {}) => {
    const {
      date, hourKey, scopeType, scopeId,
      hourLimit = Number.POSITIVE_INFINITY,
      dayLimit = Number.POSITIVE_INFINITY,
    } = options;
    const hour = getFreeUsageHourStmt.get(date, hourKey, scopeType, scopeId)?.count ?? 0;
    const day = getFreeUsageDayStmt.get(date, scopeType, scopeId)?.total ?? 0;
    // Limite 0 (ou inválido/não positivo) desativa aquele teto.
    const hourLimited = Number.isFinite(Number(hourLimit)) && Number(hourLimit) > 0;
    const dayLimited = Number.isFinite(Number(dayLimit)) && Number(dayLimit) > 0;
    const allowed = (!hourLimited || hour < Number(hourLimit))
      && (!dayLimited || day < Number(dayLimit));
    return { allowed, hour, day };
  };
  const recordFreeUsageTx = db.transaction((options = {}) => {
    const { date, hourKey, scopeType, scopeId } = options;
    upsertFreeUsageStmt.run({ date, hourKey, scopeType, scopeId });
    const hour = getFreeUsageHourStmt.get(date, hourKey, scopeType, scopeId)?.count ?? 0;
    const day = getFreeUsageDayStmt.get(date, scopeType, scopeId)?.total ?? 0;
    return { allowed: true, hour, day };
  });
  const consumeFreeUsageTx = db.transaction((options = {}) => {
    const checked = checkFreeUsage(options);
    if (!checked.allowed) return checked;
    return recordFreeUsageTx(options);
  });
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
  const groupGameRanking = db.prepare(`
    SELECT group_id, SUM(wins) AS wins
    FROM game_wins
    WHERE game_id = ? AND wins > 0
    GROUP BY group_id
    ORDER BY wins DESC, group_id ASC
    LIMIT ?
  `);
  const groupGeneralRanking = db.prepare(`
    SELECT group_id, SUM(wins) AS wins
    FROM game_wins
    WHERE wins > 0
    GROUP BY group_id
    ORDER BY wins DESC, group_id ASC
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
  const removeRewardsTx = db.transaction((groupId, userId, rewards) => {
    const normalized = normalizeRewards(rewards);
    const row = getProfileRewardsStmt.get(userId);
    const remainingCoins = row?.coins ?? 0;
    const coinsRemoved = Math.min(remainingCoins, normalized.coins);
    if (row) {
      subtractRewardsStmt.run({ userId, coins: normalized.coins, xp: normalized.xp });
    }
    const now = new Date().toISOString();
    let xpToRemove = normalized.xp;
    let xpRemoved = 0;
    if (xpToRemove > 0) {
      const rows = getGroupXpRowsStmt.all({
        userId,
        groupId: typeof groupId === 'string' ? groupId : '',
      });
      for (const xpRow of rows) {
        if (xpToRemove <= 0) break;
        const take = Math.min(Number(xpRow.xp) || 0, xpToRemove);
        if (take <= 0) continue;
        setGroupXpStmt.run({
          groupId: xpRow.group_id,
          userId,
          xp: (Number(xpRow.xp) || 0) - take,
          now,
        });
        xpToRemove -= take;
        xpRemoved += take;
      }
    }
    return {
      coinsRemoved,
      xpRemoved,
      remainingCoins: Math.max(0, remainingCoins - normalized.coins),
      remainingXp: getUserTotalXpStmt.get(userId).xp,
    };
  });
  if (process.env.BOT_JID?.trim()) {
    ensureOwnerBotMarriageTx(process.env.BOT_JID.trim());
  }

  const api = {
    linkIdentity: identity.link,
    resolveUserId: identity.resolve,
    resolvePhone: identity.resolvePhone,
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
    removeRewards(groupId, userId, rewards) {
      const normalized = normalizeRewards(rewards);
      return removeRewardsTx(groupId, userId, normalized);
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
    deposit(_groupId, userId, amount) {
      if (!Number.isSafeInteger(amount) || amount <= 0) {
        throw new RangeError('o valor do depósito deve ser um inteiro positivo');
      }
      return depositCoinsTx(userId, amount);
    },
    withdraw(_groupId, userId, amount) {
      if (!Number.isSafeInteger(amount) || amount <= 0) {
        throw new RangeError('o valor do saque deve ser um inteiro positivo');
      }
      return withdrawCoinsTx(userId, amount);
    },
    pix(_groupId, fromJid, toJid, amount) {
      if (!Number.isSafeInteger(amount) || amount <= 0) {
        throw new RangeError('o valor do pix deve ser um inteiro positivo');
      }
      return pixCoinsTx(fromJid, toJid, amount);
    },
    buyJob(_groupId, userId, jobId, cost = 0) {
      if (!Number.isSafeInteger(cost) || cost < 0) {
        throw new RangeError('o custo do emprego deve ser um inteiro não negativo');
      }
      return buyJobTx(userId, jobId, cost);
    },
    getJob(userId) {
      const row = getUserProfileStmt.get(userId);
      const jobId = row?.job_id || DEFAULT_JOB_ID;
      return JOBS.find((job) => job.id === jobId) ?? JOBS[0];
    },
    work(_groupId, userId, range = [50, 100], nowMs = Date.now(), random = Math.random) {
      if (!Number.isSafeInteger(nowMs)) throw new TypeError('nowMs deve ser um timestamp inteiro');
      return workTx(userId, range, nowMs, random);
    },
    crime(_groupId, userId, range = [200, 300], nowMs = Date.now(), random = Math.random) {
      if (!Number.isSafeInteger(nowMs)) throw new TypeError('nowMs deve ser um timestamp inteiro');
      return crimeTx(userId, range, nowMs, random);
    },
    rob(_groupId, robberId, victimId, nowMs = Date.now(), random = Math.random) {
      if (!Number.isSafeInteger(nowMs)) throw new TypeError('nowMs deve ser um timestamp inteiro');
      return robTx(robberId, victimId, nowMs, random);
    },
    resolveBet(_groupId, userId, amount, payout = 0) {
      return resolveBetTx(userId, amount, payout);
    },
    holdBet(_groupId, userId, amount) {
      return holdBetTx(userId, amount);
    },
    creditCoins(_groupId, userId, amount) {
      return creditCoinsTx(userId, amount);
    },
    resolveDuel(_groupId, challengerId, targetId, amount, winnerId) {
      return resolveDuelTx(challengerId, targetId, amount, winnerId);
    },
    getMarket(nowMs = Date.now(), random = Math.random) {
      return getMarketRows(nowMs, random);
    },
    getMarketAssets(nowMs = Date.now(), random = Math.random) {
      return getMarketRows(nowMs, random).assets;
    },
    buyAsset(_groupId, userId, code, amountArg, nowMs = Date.now(), random = Math.random) {
      return buyAssetTx(userId, code, amountArg, nowMs, random);
    },
    sellAsset(_groupId, userId, code, quantityArg, nowMs = Date.now(), random = Math.random) {
      return sellAssetTx(userId, code, quantityArg, nowMs, random);
    },
    getInvestments(userId, nowMs = Date.now(), random = Math.random) {
      return getInvestments(userId, nowMs, random);
    },
    getPortfolioValue(userId, nowMs = Date.now(), random = Math.random) {
      return getInvestments(userId, nowMs, random)
        .reduce((total, row) => total + row.value, 0);
    },
    getWealthRanking(groupId, limit = 10, nowMs = Date.now()) {
      refreshMarketTx(nowMs, Math.random);
      return groupWealthRanking.all(groupId, groupId, limit).map((row) => ({
        ...row,
        investments_value: Math.round(Number(row.investments_value) || 0),
        total_wealth: Math.round(Number(row.total_wealth) || 0),
      }));
    },
    getWealthRankingGlobal(limit = 10, nowMs = Date.now()) {
      refreshMarketTx(nowMs, Math.random);
      return globalWealthRanking.all(limit).map((row) => ({
        ...row,
        investments_value: Math.round(Number(row.investments_value) || 0),
        total_wealth: Math.round(Number(row.total_wealth) || 0),
      }));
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
      const marriage = getDisplayMarriage(userId);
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
        bank_balance: profile?.bank_balance ?? 0,
        job_id: profile?.job_id || DEFAULT_JOB_ID,
        last_work_at: profile?.last_work_at ?? null,
        last_crime_at: profile?.last_crime_at ?? null,
        married_to: marriage?.partner_jid ?? null,
        married_at: marriage?.married_at ?? null,
        wins,
        totalWins: wins.forca + wins.termo + wins.milhao,
        records,
      };
    },
    getMarriage,
    getExtraMarriage,
    getDisplayMarriage,
    areMarried(userA, userB) {
      if (!userA || !userB || userA === userB) return false;
      if (getExtraMarriage(userA)?.partner_jid === userB) return true;
      const marriage = getMarriage(userA);
      return Boolean(marriage && marriage.partner_jid === userB);
    },
    marryUsers(userA, userB, cost = 1000, nowMs = Date.now()) {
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
    getVipUser(userJid, nowMs = Date.now()) {
      const row = getVipUserStmt.get(userJid);
      if (!row) return null;
      return { ...row, active: expiryIsActive(row.expires_at, nowMs) };
    },
    isVip(userJid) {
      const row = getVipUserStmt.get(userJid);
      return Boolean(
        row
        && (row.tier === 'vip' || row.tier === 'vip+')
        && expiryIsActive(row.expires_at),
      );
    },
    isVipPlus(userJid) {
      const row = getVipUserStmt.get(userJid);
      return Boolean(row && row.tier === 'vip+' && expiryIsActive(row.expires_at));
    },
    getVipTier(userJid, nowMs = Date.now()) {
      const row = getVipUserStmt.get(userJid);
      if (!row || !expiryIsActive(row.expires_at, nowMs)) return null;
      return row.tier === 'vip+' ? 'vip+' : 'vip';
    },
    addVip(userJid, options = {}) {
      const opts = options && typeof options === 'object' ? options : {};
      const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
      const tier = opts.tier === 'vip+' ? 'vip+' : 'vip';
      let expiresAt = opts.expiresAt ?? opts.expires_at ?? null;
      if (expiresAt === null && opts.days !== undefined && Number.isFinite(Number(opts.days))) {
        expiresAt = new Date(nowMs + Math.max(0, Number(opts.days)) * 86_400_000).toISOString();
      }
      const dailyBudget = Math.max(0, Number(
        opts.dailyBudgetBrl
        ?? opts.daily_budget_brl
        ?? (tier === 'vip+' ? defaultVipPlusBudget() : 0),
      ));
      upsertVipStmt.run({
        userJid: identity.resolve(userJid),
        grantedAt: opts.grantedAt ?? new Date(nowMs).toISOString(),
        tier,
        expiresAt,
        dailyBudgetBrl: Number.isFinite(dailyBudget) ? dailyBudget : 0,
        grantedBy: opts.grantedBy ?? opts.granted_by ?? null,
      });
      return true;
    },
    removeVip(userJid) {
      return removeVipStmt.run(userJid).changes > 0;
    },
    removeVipTier(userJid, tier = null) {
      if (tier) return removeVipTierStmt.run(userJid, tier).changes > 0;
      return removeVipStmt.run(userJid).changes > 0;
    },
    listVipUsers(tier = null) {
      const rows = tier ? listVipUsersByTierStmt.all(tier) : listVipUsersStmt.all();
      const nowMs = Date.now();
      return rows.map((row) => ({ ...row, active: expiryIsActive(row.expires_at, nowMs) }));
    },
    isVipSlotMember(userJid, nowMs = Date.now()) {
      if (!userJid) return false;
      return Boolean(hasVipSlotMembershipStmt.get(userJid, new Date(nowMs).toISOString()));
    },
    getVipGroup(groupJid, nowMs = Date.now()) {
      return decorateVipGroup(getVipGroupStmt.get(groupJid), nowMs);
    },
    listVipGroups(nowMs = Date.now()) {
      return listVipGroupsStmt.all().map((row) => decorateVipGroup(row, nowMs));
    },
    upsertVipGroup(options = {}) {
      const row = upsertVipGroupTx(options);
      return decorateVipGroup(row);
    },
    removeVipGroup(groupJid) {
      return removeVipGroupTx(groupJid);
    },
    getVipSlots(groupJid, nowMs = Date.now()) {
      const group = getVipGroupStmt.get(groupJid);
      if (!group) return [];
      return listVipSlotsStmt.all(groupJid, groupJid).map((slot, index) => ({
        ...slot,
        position: index + 1,
        is_owner: slot.user_jid === group.owner_jid,
      }));
    },
    getVipSlotMembership(groupJid, userJid) {
      if (!groupJid || !userJid) return null;
      const group = getVipGroupStmt.get(groupJid);
      if (!group) return null;
      const direct = getVipSlotStmt.get(groupJid, userJid)
        ?? getVipSlotStmt.get(groupJid, identity.resolve(userJid));
      if (direct) return direct;
      if (identity.resolve(group.owner_jid) === identity.resolve(userJid)) {
        return { group_jid: groupJid, user_jid: group.owner_jid, granted_by: group.owner_jid, granted_at: null };
      }
      return null;
    },
    addVipSlot(groupJid, userJid, options = {}) {
      return addVipSlotTx(groupJid, userJid, options);
    },
    removeVipSlot(groupJid, userJid) {
      return removeVipSlotTx(groupJid, userJid);
    },
    updateVipGroupCooldowns(groupJid, userCooldownSec, groupCooldownSec) {
      const userSec = Math.max(0, Math.floor(Number(userCooldownSec)));
      const groupSec = Math.max(0, Math.floor(Number(groupCooldownSec)));
      if (!Number.isFinite(userSec) || !Number.isFinite(groupSec)) return null;
      updateVipCooldownsStmt.run({
        groupJid,
        userCooldownSec: userSec,
        groupCooldownSec: groupSec,
      });
      return decorateVipGroup(getVipGroupStmt.get(groupJid));
    },
    recordAiUsage({
      date,
      scopeType,
      scopeId,
      provider,
      tokensIn = 0,
      tokensOut = 0,
      costBrl = 0,
    }) {
      if (!date || !scopeType || !scopeId || !provider) {
        throw new TypeError('date, scopeType, scopeId e provider são obrigatórios');
      }
      const cleanTokensIn = Math.max(0, Math.floor(Number(tokensIn) || 0));
      const cleanTokensOut = Math.max(0, Math.floor(Number(tokensOut) || 0));
      const cleanCost = Math.max(0, Number(costBrl) || 0);
      upsertAiUsageStmt.run({
        date,
        scopeType,
        scopeId: scopeType === 'user' ? identity.resolve(scopeId) : scopeId,
        provider,
        tokensIn: cleanTokensIn,
        tokensOut: cleanTokensOut,
        costBrl: Number(cleanCost.toFixed(6)),
      });
    },
    getAiUsage(date) {
      return listAiUsageStmt.all(date);
    },
    getAiUsageCost(date, scopeType, scopeId) {
      const id = scopeType === 'user' ? identity.resolve(scopeId) : scopeId;
      return Number(getAiUsageCostStmt.get(date, scopeType, id)?.cost ?? 0);
    },
    hasGroqFallbackToday(date, nowMs = Date.now()) {
      const nowIso = new Date(nowMs).toISOString();
      const row = hasGroqFallbackStmt.get(date, nowIso, date, nowIso);
      return Boolean(row?.found_group || row?.found_user);
    },
    // Verifica a cota sem consumir: o consumo só é confirmado após resposta válida da IA.
    checkFreeAiUsage(options = {}) {
      return checkFreeUsage(options);
    },
    recordFreeAiUsage(options = {}) {
      return recordFreeUsageTx(options);
    },
    consumeFreeAiUsage(options = {}) {
      return consumeFreeUsageTx(options);
    },
    getFreeAiUsage({ date, hourKey, scopeType, scopeId }) {
      return {
        hour: getFreeUsageHourStmt.get(date, hourKey, scopeType, scopeId)?.count ?? 0,
        day: getFreeUsageDayStmt.get(date, scopeType, scopeId)?.total ?? 0,
      };
    },
    recordAiModelUsage({
      date,
      hourKey,
      model,
      provider = '',
      requests = 1,
      tokensIn = 0,
      tokensOut = 0,
    }) {
      if (!date || !hourKey || !model) {
        throw new TypeError('date, hourKey e model são obrigatórios');
      }
      upsertAiModelUsageStmt.run({
        date,
        hourKey,
        model: String(model),
        provider: String(provider ?? ''),
        requests: Math.max(0, Math.floor(Number(requests) || 0)),
        tokensIn: Math.max(0, Math.floor(Number(tokensIn) || 0)),
        tokensOut: Math.max(0, Math.floor(Number(tokensOut) || 0)),
      });
    },
    getAiModelUsage({ date, hourKey, model }) {
      const hourRow = getAiModelHourUsageStmt.get(date, hourKey, model);
      const dayRow = getAiModelDayUsageStmt.get(date, model);
      return {
        hour: {
          requests: Number(hourRow?.requests ?? 0),
          tokensIn: Number(hourRow?.tokens_in ?? 0),
          tokensOut: Number(hourRow?.tokens_out ?? 0),
          provider: hourRow?.provider ?? '',
        },
        day: {
          requests: Number(dayRow?.requests ?? 0),
          tokensIn: Number(dayRow?.tokens_in ?? 0),
          tokensOut: Number(dayRow?.tokens_out ?? 0),
        },
      };
    },
    getRanking(groupId, gameId = null, limit = 10) {
      return gameId
        ? gameRanking.all(groupId, gameId, limit)
        : generalRanking.all(groupId, limit);
    },
    getGroupRanking(gameId = null, limit = 10) {
      const safeLimit = Number.isFinite(Number(limit))
        ? Math.max(1, Math.floor(Number(limit)))
        : 10;
      return gameId
        ? groupGameRanking.all(gameId, safeLimit)
        : groupGeneralRanking.all(safeLimit);
    },
    getGroupRankingByGame(gameId, limit = 10) {
      return this.getGroupRanking(gameId, limit);
    },
    getGroupGameRanking(gameId, limit = 10) {
      return this.getGroupRanking(gameId, limit);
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
    setUserName: [0], addRewards: [1], removeRewards: [1], listUserItems: [1], hasUserItem: [1],
    addWarning: [1], getWarningCount: [1], clearWarnings: [1],
    purchaseItem: [1], purchaseConsumable: [1], getInventory: [1], consumeItem: [1], refundItem: [1],
    transferCoins: [1, 2], claimDaily: [1], getProfile: [1], getBio: [1], setBio: [1],
    getEquippedBg: [1], setEquippedBg: [1], getEquippedFrame: [1], setEquippedFrame: [1],
    getEquippedTheme: [1], setEquippedTheme: [1], getVipUser: [0], isVip: [0],
    isVipPlus: [0], getVipTier: [0], addVip: [0], removeVip: [0], removeVipTier: [0],
    isVipSlotMember: [0], getVipSlotMembership: [1], addVipSlot: [1], removeVipSlot: [1],
    getMarriage: [0], getExtraMarriage: [0], getDisplayMarriage: [0],
    areMarried: [0, 1], marryUsers: [0, 1], divorceUser: [0],
    deposit: [1], withdraw: [1], pix: [1, 2], buyJob: [1], getJob: [0],
    work: [1], crime: [1], rob: [1, 2], resolveBet: [1], holdBet: [1],
    creditCoins: [1], resolveDuel: [1, 2, 4], buyAsset: [1], sellAsset: [1],
    getInvestments: [0], getPortfolioValue: [0],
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
  if (isOwner) return true;
  if (typeof db.isVip === 'function' && db.isVip(jid)) return true;
  return typeof db.isVipSlotMember === 'function' && db.isVipSlotMember(jid);
}
