// Alertas de uso dos modelos de IA no grupo de logs (percentuais e cooldown por 429).
import { log } from '../core/logger.js';
import { getHourKey, getLocalDateKey } from './vip.js';

export const DEFAULT_AI_USAGE_ALERT_PERCENT = 80;

// Estimativa conservadora das cotas gratuitas por modelo (requisições/tokens por hora/dia).
// Pode ser ajustada por ambiente com AI_MODEL_*_LIMIT; 0 desativa a métrica correspondente.
export const DEFAULT_MODEL_USAGE_LIMITS = Object.freeze({
  'openai/gpt-oss-120b': Object.freeze({
    hourlyRequests: 100, dailyRequests: 1000, hourlyTokens: 50_000, dailyTokens: 200_000,
  }),
  'openai/gpt-oss-20b': Object.freeze({
    hourlyRequests: 100, dailyRequests: 1000, hourlyTokens: 50_000, dailyTokens: 200_000,
  }),
  'llama-3.1-8b-instant': Object.freeze({
    hourlyRequests: 600, dailyRequests: 14_400, hourlyTokens: 100_000, dailyTokens: 500_000,
  }),
  'llama-3.3-70b-versatile': Object.freeze({
    hourlyRequests: 100, dailyRequests: 1000, hourlyTokens: 25_000, dailyTokens: 100_000,
  }),
  default: Object.freeze({
    hourlyRequests: 100, dailyRequests: 1000, hourlyTokens: 50_000, dailyTokens: 200_000,
  }),
});

const envLimit = (env, name, fallback) => {
  const raw = env?.[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.floor(parsed);
};

export function resolveAiUsageAlertPercents(env = process.env) {
  const raw = env?.AI_USAGE_ALERT_PERCENT;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return [DEFAULT_AI_USAGE_ALERT_PERCENT];
  }
  const normalized = String(raw).trim().toLowerCase();
  if (['0', 'off', 'false', 'nao', 'não'].includes(normalized)) return [];
  const values = normalized
    .split(/[,;\s]+/)
    .map((item) => Number(item))
    .filter((value) => Number.isFinite(value) && value > 0)
    .map((value) => Math.round(value * 100) / 100);
  return [...new Set(values)].sort((a, b) => a - b);
}

export function resolveModelUsageLimits(provider, model, env = process.env) {
  const base = DEFAULT_MODEL_USAGE_LIMITS[model] ?? DEFAULT_MODEL_USAGE_LIMITS.default;
  return {
    hourlyRequests: envLimit(env, 'AI_MODEL_HOURLY_REQUEST_LIMIT', base.hourlyRequests),
    dailyRequests: envLimit(env, 'AI_MODEL_DAILY_REQUEST_LIMIT', base.dailyRequests),
    hourlyTokens: envLimit(env, 'AI_MODEL_HOURLY_TOKEN_LIMIT', base.hourlyTokens),
    dailyTokens: envLimit(env, 'AI_MODEL_DAILY_TOKEN_LIMIT', base.dailyTokens),
  };
}

const totalTokens = (bucket) =>
  Math.max(0, Number(bucket?.tokensIn) || 0) + Math.max(0, Number(bucket?.tokensOut) || 0);

function maxRatio(ratios) {
  const active = ratios.filter((ratio) => Number.isFinite(ratio) && ratio >= 0);
  return active.length ? Math.max(...active) : 0;
}

export function estimateModelUsagePercent({
  limits,
  hour = { requests: 0, tokensIn: 0, tokensOut: 0 },
  day = { requests: 0, tokensIn: 0, tokensOut: 0 },
}) {
  const ratios = [];
  if (limits.hourlyRequests > 0) ratios.push(Number(hour.requests) / limits.hourlyRequests);
  if (limits.hourlyTokens > 0) ratios.push(totalTokens(hour) / limits.hourlyTokens);
  if (limits.dailyRequests > 0) ratios.push(Number(day.requests) / limits.dailyRequests);
  if (limits.dailyTokens > 0) ratios.push(totalTokens(day) / limits.dailyTokens);
  return Number((maxRatio(ratios) * 100).toFixed(2));
}

function formatWindowLine({ window, usage, percent, limitLabel }) {
  const tokens = totalTokens(usage);
  const label = window === 'hour' ? 'hora' : 'dia';
  const tokenNote = tokens > 0 ? `, ${tokens} tokens` : '';
  return `• ${label}: ${percent}% (${Number(usage.requests) || 0} req${tokenNote}${limitLabel})`;
}

export function createAiUsageAlerts({
  getEnv = () => process.env,
  sendAlert = async () => false,
  logger = log,
  now = Date.now,
} = {}) {
  const alerted = new Set();
  const MAX_KEYS = 10_000;
  const remember = (key) => {
    alerted.add(key);
    if (alerted.size > MAX_KEYS) {
      const oldest = alerted.values().next().value;
      if (oldest !== undefined) alerted.delete(oldest);
    }
  };

  function markOnce(key) {
    if (alerted.has(key)) return false;
    remember(key);
    return true;
  }

  async function dispatch(message, sender = sendAlert) {
    try {
      await sender(message);
    } catch (error) {
      logger.warn?.(`[IA] falha ao enviar alerta de uso ao grupo de logs: ${error?.message ?? error}`);
    }
  }

  /** Verifica o uso do modelo no banco e dispara apenas os patamares ainda não avisados. */
  async function checkModelUsage({
    db,
    provider = '',
    model,
    at = now(),
    sendAlert: sendOverride = null,
  } = {}) {
    if (!db || !model || typeof db.getAiModelUsage !== 'function') return [];
    const env = getEnv();
    const thresholds = resolveAiUsageAlertPercents(env);
    if (!thresholds.length) return [];
    const date = getLocalDateKey(at);
    const hourKey = getHourKey(at);
    let usage;
    try {
      usage = db.getAiModelUsage({ date, hourKey, model });
    } catch (error) {
      logger.warn?.(`[IA] falha ao consultar uso do modelo ${model}: ${error?.message ?? error}`);
      return [];
    }
    const limits = resolveModelUsageLimits(provider, model, env);
    const hourTokens = totalTokens(usage.hour);
    const dayTokens = totalTokens(usage.day);
    const hourRatios = [];
    if (limits.hourlyRequests > 0) hourRatios.push(usage.hour.requests / limits.hourlyRequests);
    if (limits.hourlyTokens > 0) hourRatios.push(hourTokens / limits.hourlyTokens);
    const dayRatios = [];
    if (limits.dailyRequests > 0) dayRatios.push(usage.day.requests / limits.dailyRequests);
    if (limits.dailyTokens > 0) dayRatios.push(dayTokens / limits.dailyTokens);
    const percent = estimateModelUsagePercent({ limits, hour: usage.hour, day: usage.day });
    const hourPercent = Number((maxRatio(hourRatios) * 100).toFixed(2));
    const dayPercent = Number((maxRatio(dayRatios) * 100).toFixed(2));

    const pendingByThreshold = new Map();
    for (const threshold of thresholds) {
      if (percent + 1e-9 < threshold) continue;
      const entries = [];
      if (hourPercent + 1e-9 >= threshold) {
        const key = `${date}|${hourKey}|hour|${model}|${provider}|${threshold}`;
        if (!alerted.has(key)) entries.push({
          key,
          window: 'hour',
          percent: hourPercent,
          usage: usage.hour,
          limitLabel: ` · limite ${limits.hourlyRequests || '∞'} req / ${limits.hourlyTokens || '∞'} tok`,
        });
      }
      if (dayPercent + 1e-9 >= threshold) {
        const key = `${date}|day|${model}|${provider}|${threshold}`;
        if (!alerted.has(key)) entries.push({
          key,
          window: 'day',
          percent: dayPercent,
          usage: usage.day,
          limitLabel: ` · limite ${limits.dailyRequests || '∞'} req / ${limits.dailyTokens || '∞'} tok`,
        });
      }
      if (entries.length) pendingByThreshold.set(threshold, entries);
    }
    if (!pendingByThreshold.size) return [];

    const sent = [];
    for (const [threshold, entries] of pendingByThreshold) {
      // Marca antes de enviar para evitar duplicidade em chamadas concorrentes.
      const fresh = entries.filter((entry) => markOnce(entry.key));
      if (!fresh.length) continue;
      const lines = fresh.map(formatWindowLine);
      const message =
        `⚠️ *Alerta de uso de IA* (${threshold}%)\n` +
        `• Modelo: \`${model}\`${provider ? ` (${provider})` : ''}\n` +
        `${lines.join('\n')}`;
      sent.push({ threshold, model, provider, percent, entries: fresh });
      await dispatch(message, sendOverride ?? sendAlert);
    }
    return sent;
  }

  /** Avisa no grupo de logs quando um modelo entra em cooldown por erro 429. */
  async function notifyRateLimitCooldown({
    provider = '',
    model,
    status = 429,
    failure = '',
    cooldownUntil = null,
    sendAlert: sendOverride = null,
  } = {}) {
    if (!model) return false;
    const key = `429|${provider}|${model}|${cooldownUntil ?? 'sem-expiracao'}`;
    if (!markOnce(key)) return false;
    const untilText = cooldownUntil
      ? new Date(cooldownUntil).toLocaleString('pt-BR', { hour12: false })
      : 'temporário';
    const reason = status === 429 || /429/.test(String(failure))
      ? 'erro 429 (limite de taxa)'
      : 'cooldown temporário';
    await dispatch(
      `🚨 *Modelo de IA em cooldown*\n` +
      `• Modelo: \`${model}\`${provider ? ` (${provider})` : ''}\n` +
      `• Motivo: ${reason}\n` +
      `• Cooldown até: ${untilText}`,
      sendOverride ?? sendAlert,
    );
    return true;
  }

  function reset() {
    alerted.clear();
  }

  return {
    checkModelUsage,
    notifyRateLimitCooldown,
    reset,
  };
}
