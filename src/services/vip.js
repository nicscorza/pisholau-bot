// Regras do sistema VIP: planos, grupos/slots, cotas, limites e economia de IA.
import { hasProviderCredentials } from './aiProviders.js';

const envNumber = (env, name, fallback, { integer = false, minimum = 0 } = {}) => {
  const parsed = Number(env?.[name]);
  if (!Number.isFinite(parsed) || parsed < minimum) return fallback;
  return integer ? Math.floor(parsed) : parsed;
};

// Limite opcional: vazio/comentado usa o fallback; 0 significa sem limite.
const envLimit = (env, name, fallback) => {
  const raw = env?.[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.floor(parsed);
};

export function parseJidList(raw) {
  return [...new Set(
    String(raw ?? '')
      .split(/[,;\s]+/)
      .map((jid) => jid.trim())
      .filter(Boolean),
  )];
}

export function getVipSettings(env = process.env) {
  return {
    vipPlusDailyBudgetBrl: envNumber(env, 'VIP_PLUS_DAILY_BUDGET_BRL', 0.05, { minimum: 0 }),
    vipGroupDailyBudgetBrl: envNumber(env, 'VIP_GROUP_DAILY_BUDGET_BRL', 0.25, { minimum: 0 }),
    vipGroupDefaultDays: envNumber(env, 'VIP_GROUP_DEFAULT_DAYS', 30, { integer: true, minimum: 1 }),
    vipFriendDefaultDays: envNumber(env, 'VIP_FRIEND_DEFAULT_DAYS', 30, { integer: true, minimum: 1 }),
    vipGroupDefaultMaxSlots: envNumber(env, 'VIP_GROUP_DEFAULT_MAX_SLOTS', 5, { integer: true, minimum: 1 }),
    vipGroupDefaultUserCooldownSec: envNumber(env, 'VIP_GROUP_USER_COOLDOWN_SEC', 5, { integer: true, minimum: 0 }),
    vipGroupDefaultGroupCooldownSec: envNumber(env, 'VIP_GROUP_GROUP_COOLDOWN_SEC', 2, { integer: true, minimum: 0 }),
    vipPlusCooldownSec: envNumber(env, 'VIP_PLUS_COOLDOWN_SEC', 3, { integer: true, minimum: 0 }),
    // Limites gratuitos em grupo: 0 (ou variável comentada/ausente) desativa o limite.
    freeGroupHourlyLimit: envLimit(env, 'FREE_GROUP_AI_PER_HOUR', 0),
    freeGroupDailyLimit: envLimit(env, 'FREE_GROUP_AI_PER_DAY', 0),
    freePrivateHourlyLimit: envLimit(env, 'FREE_PRIVATE_AI_PER_HOUR', 15),
    freePrivateDailyLimit: envLimit(env, 'FREE_PRIVATE_AI_PER_DAY', 40),
    vipFriendHourlyLimit: envLimit(env, 'VIP_FRIEND_AI_PER_HOUR', 15),
    vipFriendDailyLimit: envLimit(env, 'VIP_FRIEND_AI_PER_DAY', 40),
    freeAiAllowlistJids: parseJidList(env?.AI_FREE_ALLOWLIST_JIDS),
    cooldownReactionThreshold: envNumber(env, 'VIP_COOLDOWN_REACTION_THRESHOLD', 5, { integer: true, minimum: 1 }),
    cooldownWarningIntervalMs: envNumber(env, 'VIP_COOLDOWN_WARNING_INTERVAL_MS', 120_000, { minimum: 0 }),
    freeLimitWarningIntervalMs: envNumber(env, 'FREE_LIMIT_WARNING_INTERVAL_MS', 15 * 60_000, { minimum: 0 }),
  };
}

export function getLocalDateKey(nowMs = Date.now()) {
  const date = new Date(nowMs);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function getHourKey(nowMs = Date.now()) {
  const date = new Date(nowMs);
  const hour = String(date.getHours()).padStart(2, '0');
  return `${getLocalDateKey(nowMs)}T${hour}`;
}

export function formatBrl(value) {
  const number = Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0;
  return `R$ ${number.toFixed(2).replace('.', ',')}`;
}

export function formatDateTime(value) {
  if (!value) return 'sem expiração';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatDate(value) {
  if (!value) return 'sem expiração';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleDateString('pt-BR');
}

export function isExpiryActive(expiresAt, nowMs = Date.now()) {
  if (!expiresAt) return true;
  const timestamp = Date.parse(expiresAt);
  if (!Number.isFinite(timestamp)) return false;
  return timestamp > nowMs;
}

export function isVipGroupActive(group, nowMs = Date.now()) {
  return Boolean(
    group
    && group.status === 'ativo'
    && isExpiryActive(group.expires_at, nowMs),
  );
}

export function canonicalId(db, id) {
  if (!id) return id;
  try {
    return (typeof db?.resolveUserId === 'function' ? db.resolveUserId(id) : id) ?? id;
  } catch {
    return id;
  }
}

function uniqueIds(db, ids = []) {
  const result = [];
  for (const raw of ids) {
    if (!raw) continue;
    for (const id of [raw, canonicalId(db, raw)]) {
      if (id && !result.includes(id)) result.push(id);
    }
  }
  return result;
}

export function resolveUserVip(db, ids = [], nowMs = Date.now()) {
  if (typeof db?.getVipUser !== 'function') return null;
  let best = null;
  for (const id of uniqueIds(db, ids)) {
    const row = db.getVipUser(id, nowMs);
    if (!row) continue;
    const active = row.active ?? isExpiryActive(row.expires_at, nowMs);
    const tier = row.tier === 'vip+' ? 'vip+' : 'vip';
    const candidate = { row: { ...row, tier }, tier, active };
    const rank = (item) => (item.active ? (item.tier === 'vip+' ? 3 : 2) : 1);
    if (!best || rank(candidate) > rank(best)) best = candidate;
  }
  return best;
}

export function resolveVipGroup(db, groupJid, nowMs = Date.now()) {
  if (!groupJid || typeof db?.getVipGroup !== 'function') return null;
  const group = db.getVipGroup(groupJid, nowMs);
  if (!group) return null;
  return { ...group, active: isVipGroupActive(group, nowMs) };
}

export function isGroupSlotMember(db, group, ids = [], nowMs = Date.now()) {
  if (!group || !isVipGroupActive(group, nowMs)) return false;
  const candidates = uniqueIds(db, ids);
  const ownerCanonical = canonicalId(db, group.owner_jid);
  if (candidates.some((id) => canonicalId(db, id) === ownerCanonical || id === group.owner_jid)) {
    return true;
  }
  if (typeof db?.getVipSlotMembership === 'function') {
    if (candidates.some((id) => Boolean(db.getVipSlotMembership(group.group_jid, id)))) {
      return true;
    }
  }
  const slots = Array.isArray(group.slots)
    ? group.slots
    : (typeof db?.getVipSlots === 'function' ? db.getVipSlots(group.group_jid, nowMs) : []);
  return slots.some((slot) => {
    const slotCanonical = canonicalId(db, slot.user_jid);
    return candidates.some((id) => canonicalId(db, id) === slotCanonical);
  });
}

/**
 * Resolve o acesso de IA de um remetente:
 * - grupo VIP + slot: cota compartilhada do grupo (DeepSeek -> fallback Groq com 3 grátis + 1 pago)
 * - VIP+: cota individual (DeepSeek -> fallback Groq com 3 grátis + 1 pago)
 * - VIP: somente os 3 modelos Groq gratuitos
 * - grátis: somente os 3 modelos Groq gratuitos, sujeito a limites e modo economia
 */
export function isFreeAiAllowlistBlocked(settings, { isGroup = false, groupJid = null } = {}) {
  const allowlist = settings?.freeAiAllowlistJids ?? [];
  if (!allowlist.length) return false;
  // Com a allowlist ativa, a IA gratuita também fica bloqueada no PV;
  // grupos só passam se o JID estiver listado. VIP/dono são tratados fora daqui.
  if (!isGroup) return true;
  const normalized = String(groupJid ?? '').trim().toLowerCase();
  return !allowlist.some((jid) => String(jid).trim().toLowerCase() === normalized);
}

export function resolveAiAccess(db, {
  isGroup = false,
  groupJid = null,
  userIds = [],
  nowMs = Date.now(),
  env = process.env,
} = {}) {
  const settings = getVipSettings(env);
  const dateKey = getLocalDateKey(nowMs);
  const userVip = resolveUserVip(db, userIds, nowMs);
  const groupVip = isGroup ? resolveVipGroup(db, groupJid, nowMs) : null;
  const groupMember = Boolean(
    isGroup && groupVip?.active && isGroupSlotMember(db, groupVip, userIds, nowMs),
  );

  let tierAccess = 'free';
  let scope = null;
  if (groupMember) {
    tierAccess = 'vip_grupo';
    scope = {
      type: 'group',
      id: groupVip.group_jid,
      budgetBrl: Math.max(
        0,
        Number(groupVip.daily_budget_brl ?? settings.vipGroupDailyBudgetBrl),
      ),
      label: groupVip.group_name || groupVip.group_jid,
    };
  } else if (userVip?.active && userVip.tier === 'vip+') {
    tierAccess = 'vip+';
    const primaryId = canonicalId(db, userIds.find(Boolean));
    scope = {
      type: 'user',
      id: primaryId,
      budgetBrl: Math.max(
        0,
        Number(userVip.row.daily_budget_brl ?? settings.vipPlusDailyBudgetBrl),
      ),
      label: primaryId,
    };
  } else if (userVip?.active && userVip.tier === 'vip') {
    tierAccess = 'vip';
  }

  const budgetBrl = scope ? Math.max(0, Number(scope.budgetBrl) || 0) : 0;
  const spentBrl = scope && typeof db?.getAiUsageCost === 'function'
    ? Number(db.getAiUsageCost(dateKey, scope.type, scope.id) ?? 0)
    : 0;
  const capped = Boolean(scope) && spentBrl >= budgetBrl - 1e-9;
  const deepseekAvailable = hasProviderCredentials('deepseek', env);
  const canUseDeepSeek = Boolean(scope) && !capped && deepseekAvailable;
  const provider = scope
    ? (canUseDeepSeek ? 'DeepSeek' : 'Fallback Groq')
    : 'Groq';

  return {
    settings,
    dateKey,
    userVip,
    groupVip,
    groupMember,
    tierAccess,
    scope,
    budgetBrl,
    spentBrl,
    capped,
    deepseekAvailable,
    canUseDeepSeek,
    provider,
  };
}

export function freeLimitMultiplier(db, dateKey, nowMs = Date.now()) {
  if (typeof db?.hasGroqFallbackToday !== 'function') return 1;
  try {
    return db.hasGroqFallbackToday(dateKey, nowMs) ? 0.5 : 1;
  } catch {
    return 1;
  }
}

const normalizeLimit = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
};

const reduceLimitInEconomy = (value) => {
  const limit = normalizeLimit(value);
  return limit > 0 ? Math.max(1, Math.floor(limit / 2)) : 0;
};

export function getFreeLimits(isGroup, settings, economy = false) {
  let hourLimit = normalizeLimit(
    isGroup ? settings.freeGroupHourlyLimit : settings.freePrivateHourlyLimit,
  );
  let dayLimit = normalizeLimit(
    isGroup ? settings.freeGroupDailyLimit : settings.freePrivateDailyLimit,
  );
  if (economy) {
    hourLimit = reduceLimitInEconomy(hourLimit);
    dayLimit = reduceLimitInEconomy(dayLimit);
  }
  return { hourLimit, dayLimit };
}

export function getVipFriendLimits(settings, economy = false) {
  let hourLimit = normalizeLimit(settings.vipFriendHourlyLimit);
  let dayLimit = normalizeLimit(settings.vipFriendDailyLimit);
  if (economy) {
    hourLimit = reduceLimitInEconomy(hourLimit);
    dayLimit = reduceLimitInEconomy(dayLimit);
  }
  return { hourLimit, dayLimit };
}
