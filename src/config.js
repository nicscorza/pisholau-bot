// Configuração central, lida de variáveis de ambiente (.env).
import dotenv from 'dotenv';
dotenv.config();
dotenv.config({ path: '.env.local', override: true });

const parseOwnerIds = (raw) => [...new Set(
  String(raw ?? '')
    .split(/[,;\s]+/)
    .map((id) => id.trim())
    .filter(Boolean),
)];

const initialOwnerIds = parseOwnerIds(
  process.env.OWNER_JID?.trim()
  || process.env.OWNER_ID?.trim()
  || '102302077702167@lid',
);
export const OWNER_JIDS = Object.freeze(initialOwnerIds);
export const OWNER_JID = initialOwnerIds[0];

/** IDs do dono (JID/LID) lidos dinamicamente; reconhecimento é sempre por ID, nunca por nome. */
export function getOwnerJids() {
  const raw = process.env.OWNER_JID?.trim() || process.env.OWNER_ID?.trim();
  return raw ? parseOwnerIds(raw) : [...OWNER_JIDS];
}

const envNumber = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};
const envBool = (value, fallback) => {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (!normalized) return fallback;
  return !['false', '0', 'off', 'nao', 'não'].includes(normalized);
};

export const config = {
  prefix: process.env.PREFIX || '!',
  dbPath: process.env.DB_PATH || 'data/pisholau.db',
  authDir: process.env.AUTH_DIR || 'auth_info',
  ownerJid: OWNER_JID,
  ownerJids: [...OWNER_JIDS],
  baileysLogLevel: process.env.BAILEYS_LOG_LEVEL || 'silent',
  allowSelfCommands: process.env.ALLOW_SELF_COMMANDS === 'true',
  commandCooldownMs: Number(process.env.COMMAND_COOLDOWN_MS) || 2000,
  announceGroupId: process.env.ANNOUNCE_GROUP_ID?.trim() || '',
  // Voz do Edge TTS (padrão masculina em pt-BR).
  ttsVoice: process.env.TTS_VOICE?.trim() || 'pt-BR-AntonioNeural',
  // Cooldown de comandos pesados (mídia/figurinhas/MP3 e gatilhos de IA).
  heavyCommandCooldownMs: Math.max(0, envNumber(process.env.HEAVY_COMMAND_COOLDOWN_MS, 20_000)),
  aiTriggerCooldownMs: Math.max(0, envNumber(process.env.AI_TRIGGER_COOLDOWN_MS, 5_000)),
  // Sistema VIP: cotas diárias, cooldowns e limites da IA gratuita.
  vipPlusDailyBudgetBrl: Math.max(0, envNumber(process.env.VIP_PLUS_DAILY_BUDGET_BRL, 0.05)),
  vipGroupDailyBudgetBrl: Math.max(0, envNumber(process.env.VIP_GROUP_DAILY_BUDGET_BRL, 0.25)),
  vipGroupDefaultDays: Math.max(1, Math.floor(envNumber(process.env.VIP_GROUP_DEFAULT_DAYS, 30))),
  vipFriendDefaultDays: Math.max(1, Math.floor(envNumber(process.env.VIP_FRIEND_DEFAULT_DAYS, 30))),
  vipGroupDefaultMaxSlots: Math.max(1, Math.floor(envNumber(process.env.VIP_GROUP_DEFAULT_MAX_SLOTS, 5))),
  vipGroupDefaultUserCooldownSec: Math.max(0, Math.floor(envNumber(process.env.VIP_GROUP_USER_COOLDOWN_SEC, 5))),
  vipGroupDefaultGroupCooldownSec: Math.max(0, Math.floor(envNumber(process.env.VIP_GROUP_GROUP_COOLDOWN_SEC, 2))),
  vipPlusCooldownSec: Math.max(0, Math.floor(envNumber(process.env.VIP_PLUS_COOLDOWN_SEC, 3))),
  // Limites 0 (ou variáveis comentadas/ausentes) desativam o teto correspondente.
  freeAiAllowlistJids: parseOwnerIds(process.env.AI_FREE_ALLOWLIST_JIDS),
  freeGroupAiPerHour: Math.max(0, Math.floor(envNumber(process.env.FREE_GROUP_AI_PER_HOUR, 0))),
  freeGroupAiPerDay: Math.max(0, Math.floor(envNumber(process.env.FREE_GROUP_AI_PER_DAY, 0))),
  freePrivateAiPerHour: Math.max(0, Math.floor(envNumber(process.env.FREE_PRIVATE_AI_PER_HOUR, 15))),
  freePrivateAiPerDay: Math.max(0, Math.floor(envNumber(process.env.FREE_PRIVATE_AI_PER_DAY, 40))),
  vipFriendAiPerHour: Math.max(0, Math.floor(envNumber(process.env.VIP_FRIEND_AI_PER_HOUR, 15))),
  vipFriendAiPerDay: Math.max(0, Math.floor(envNumber(process.env.VIP_FRIEND_AI_PER_DAY, 40))),
  vipCooldownReactionThreshold: Math.max(1, Math.floor(envNumber(process.env.VIP_COOLDOWN_REACTION_THRESHOLD, 5))),
  vipCooldownWarningIntervalMs: Math.max(0, envNumber(process.env.VIP_COOLDOWN_WARNING_INTERVAL_MS, 120_000)),
  freeLimitWarningIntervalMs: Math.max(0, envNumber(process.env.FREE_LIMIT_WARNING_INTERVAL_MS, 15 * 60_000)),
  deepseekInputCostPer1mBrl: Math.max(0, envNumber(process.env.DEEPSEEK_INPUT_COST_PER_1M_BRL, 1.5)),
  deepseekOutputCostPer1mBrl: Math.max(0, envNumber(process.env.DEEPSEEK_OUTPUT_COST_PER_1M_BRL, 6)),
  // Backup automático do banco.
  backupEnabled: envBool(process.env.BACKUP_ENABLED, true),
  backupHour: Math.min(23, Math.max(0, Math.floor(envNumber(process.env.BACKUP_HOUR, 4)))),
  backupMinute: Math.min(59, Math.max(0, Math.floor(envNumber(process.env.BACKUP_MINUTE, 0)))),
  backupDir: process.env.BACKUP_DIR?.trim() || 'data/backups',
  backupRetention: Math.max(0, Math.floor(envNumber(process.env.BACKUP_RETENTION, 7))),
  // Limpeza periódica de temporários.
  tempCleanupEnabled: envBool(process.env.TEMP_CLEANUP_ENABLED, true),
  tempCleanupIntervalMs: Math.max(1_000, envNumber(process.env.TEMP_CLEANUP_INTERVAL_MINUTES, 15) * 60_000),
  tempMaxAgeMs: Math.max(0, envNumber(process.env.TEMP_MAX_AGE_MINUTES, 60) * 60_000),
  // Anti-spam dos avisos de erro no PV do dono.
  errorNotifyRepeatWindowMs: Math.max(0, envNumber(process.env.ERROR_NOTIFY_COOLDOWN_MS, 60_000)),
};
