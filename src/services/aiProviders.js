// Provedores de IA em cascata (Adaption Labs como principal + fallback Groq/DeepSeek).
import { log } from '../core/logger.js';
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const DEEPSEEK_URL = 'https://api.deepseek.com/chat/completions';
const GROQ_TIMEOUT_MS = 8_000;
const DEEPSEEK_TIMEOUT_MS = 10_000;
const ADAPTION_TIMEOUT_MS = 8_000;
export const DEFAULT_ADAPTION_BASE_URL = 'https://api.prod.adaptionlabs.ai/api/v1';
export const DEFAULT_ADAPTION_MODELS = Object.freeze([
  'deepseek-v4-flash',
  'glm-5.3-flash',
  'qwen4-35b-a3b',
]);
export const DEFAULT_AI_MAX_TOKENS = 600;
export function resolveAiMaxTokens(env = process.env) {
  const parsed = Number(env?.AI_MAX_TOKENS);
  if (!Number.isFinite(parsed) || parsed < 32) return DEFAULT_AI_MAX_TOKENS;
  return Math.min(1024, Math.floor(parsed));
}

// Os 3 primeiros modelos Groq são gratuitos (grátis/VIP comum).
// O 4º modelo Groq e o DeepSeek são exclusivos para pagantes (VIP+/VIP Grupo).
export const DEFAULT_FREE_GROQ_MODELS = Object.freeze([
  'openai/gpt-oss-120b',
  'openai/gpt-oss-20b',
  'llama-3.1-8b-instant',
]);
export const DEFAULT_PAID_GROQ_MODELS = Object.freeze([
  'llama-3.3-70b-versatile',
]);
export const DEFAULT_GROQ_MODELS = Object.freeze([
  ...DEFAULT_FREE_GROQ_MODELS,
  ...DEFAULT_PAID_GROQ_MODELS,
]);
export const FREE_GROQ_MODEL_COUNT = DEFAULT_FREE_GROQ_MODELS.length;
export const ALL_GROQ_MODEL_COUNT = DEFAULT_GROQ_MODELS.length;
export const DEFAULT_DEEPSEEK_MODEL = 'deepseek-chat';

// Cooldown temporário por modelo após 429/timeout: evita bater no modelo fora do ar.
export const DEFAULT_MODEL_COOLDOWN_MS = 5 * 60_000;
export const MODEL_COOLDOWN_MS = DEFAULT_MODEL_COOLDOWN_MS;
export function resolveModelCooldownMs(env = process.env) {
  const parsed = Number(env?.AI_MODEL_COOLDOWN_MS);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_MODEL_COOLDOWN_MS;
  return Math.floor(parsed);
}
const modelCooldowns = new Map();
const cooldownKey = (provider, model) => `${provider}:${model}`;

export function markModelCooldown(
  provider,
  model,
  now = Date.now(),
  durationMs = resolveModelCooldownMs(),
) {
  const ms = Math.max(0, Number(durationMs) || 0);
  const until = now + ms;
  modelCooldowns.set(cooldownKey(provider, model), until);
  if (modelCooldowns.size > 5_000) {
    for (const [key, expiresAt] of modelCooldowns) {
      if (expiresAt <= now) modelCooldowns.delete(key);
    }
  }
  return until;
}

export function isModelInCooldown(provider, model, now = Date.now()) {
  const key = cooldownKey(provider, model);
  const until = modelCooldowns.get(key);
  if (until === undefined) return false;
  if (until <= now) {
    modelCooldowns.delete(key);
    return false;
  }
  return true;
}

export function clearModelCooldown(provider, model) {
  modelCooldowns.delete(cooldownKey(provider, model));
}

export function resetModelCooldowns() {
  modelCooldowns.clear();
}

export function isModelCooldownFailure(result) {
  if (!result) return false;
  if (result.status === 429 || result.failureKind === 'rate_limit') return true;
  if (result.timedOut === true || result.failureKind === 'timeout') return true;
  if (result.failure === 'timeout') return true;
  return /^HTTP 429\b/.test(String(result.failure ?? ''));
}

const PROVIDERS = Object.freeze({
  adaption: Object.freeze({
    url: (env) => resolveAdaptionChatUrl(env),
    apiKeyEnv: 'ADAPTION_API_KEY',
    timeoutMs: ADAPTION_TIMEOUT_MS,
    payload: Object.freeze({
      temperature: 0.85,
    }),
  }),
  groq: Object.freeze({
    url: GROQ_URL,
    apiKeyEnv: 'GROQ_API_KEY',
    timeoutMs: GROQ_TIMEOUT_MS,
    payload: Object.freeze({
      temperature: 0.85,
      presence_penalty: 0.35,
      frequency_penalty: 0.35,
    }),
  }),
  deepseek: Object.freeze({
    url: DEEPSEEK_URL,
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    timeoutMs: DEEPSEEK_TIMEOUT_MS,
    payload: Object.freeze({
      temperature: 0.85,
    }),
  }),
});

const cleanList = (values) => {
  const seen = new Set();
  const list = [];
  for (const value of values) {
    const item = String(value ?? '').trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    list.push(item);
  }
  return list;
};

export function resolveAdaptionBaseUrl(env = process.env) {
  const configured = String(env?.ADAPTION_BASE_URL ?? '').trim();
  return (configured || DEFAULT_ADAPTION_BASE_URL).replace(/\/+$/, '');
}

export function resolveAdaptionChatUrl(env = process.env) {
  const base = resolveAdaptionBaseUrl(env);
  return /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`;
}

export function resolveAdaptionModels(env = process.env) {
  const listed = cleanList(String(env?.ADAPTION_MODELS ?? '').split(','));
  const models = listed.length ? listed : DEFAULT_ADAPTION_MODELS;
  return cleanList([...models]).slice(0, 10);
}

/**
 * Resolve os modelos Groq: os 3 primeiros são gratuitos e os seguintes são
 * exclusivos de pagantes. Configurações com menos de 3 modelos são completadas
 * com os padrões gratuitos; o modelo pago padrão entra depois deles.
 */
export function resolveGroqModels(env = process.env) {
  const listed = cleanList(String(env.GROQ_MODELS ?? '').split(','));
  const configured = listed.length
    ? listed
    : cleanList([
        env.GROQ_MODEL,
        env.GROQ_FALLBACK_MODEL,
        env.GROQ_FALLBACK_MODEL_2,
        env.GROQ_FALLBACK_MODEL_3,
      ]);
  const freeModels = cleanList(configured.slice(0, FREE_GROQ_MODEL_COUNT));
  for (const fallback of DEFAULT_FREE_GROQ_MODELS) {
    if (freeModels.length >= FREE_GROQ_MODEL_COUNT) break;
    if (!freeModels.includes(fallback)) freeModels.push(fallback);
  }
  const configuredPaid = cleanList(configured.slice(FREE_GROQ_MODEL_COUNT));
  const paidModels = configuredPaid.length
    ? configuredPaid
    : [...DEFAULT_PAID_GROQ_MODELS];
  return cleanList([...freeModels, ...paidModels]).slice(0, 10);
}

export function resolveDeepSeekModel(env = process.env) {
  return String(env.DEEPSEEK_MODEL ?? '').trim() || DEFAULT_DEEPSEEK_MODEL;
}

/** Tarifas configuráveis do DeepSeek em R$ por 1 milhão de tokens. */
export function resolveDeepSeekRates(env = process.env) {
  const input = Number(env.DEEPSEEK_INPUT_COST_PER_1M_BRL);
  const output = Number(env.DEEPSEEK_OUTPUT_COST_PER_1M_BRL);
  return {
    inputPer1M: Number.isFinite(input) && input >= 0 ? input : 1.5,
    outputPer1M: Number.isFinite(output) && output >= 0 ? output : 6,
  };
}

export function estimateDeepSeekCostBrl(tokensIn = 0, tokensOut = 0, env = process.env) {
  const { inputPer1M, outputPer1M } = resolveDeepSeekRates(env);
  const input = Math.max(0, Number(tokensIn) || 0);
  const output = Math.max(0, Number(tokensOut) || 0);
  return Number((((input * inputPer1M) + (output * outputPer1M)) / 1_000_000).toFixed(6));
}

/**
 * Monta a cascata de provedores/modelos.
 * - Adaption Labs (quando há ADAPTION_API_KEY) vem primeiro, com seus modelos em ordem
 * - `preferDeepSeek` coloca o DeepSeek em seguida (quando VIP+ tem cota disponível)
 * - 3 primeiros modelos Groq: gratuitos (grátis e VIP comum)
 * - modelos seguintes da Groq: exclusivos de pagantes (VIP+/VIP Grupo)
 * - `maxGroqModels` limita quantos modelos Groq entram na cascata (sem limite = todos)
 */
export function resolveProviderCascade({
  preferDeepSeek = false,
  env = process.env,
  maxGroqModels = null,
} = {}) {
  const cascade = [];
  if (hasProviderCredentials('adaption', env)) {
    for (const model of resolveAdaptionModels(env)) {
      cascade.push({ provider: 'adaption', model });
    }
  }
  if (preferDeepSeek) {
    cascade.push({ provider: 'deepseek', model: resolveDeepSeekModel(env) });
  }
  const models = resolveGroqModels(env);
  const limit = maxGroqModels === null || maxGroqModels === undefined
    || !Number.isFinite(Number(maxGroqModels))
    ? models.length
    : Math.max(0, Math.min(models.length, Math.floor(Number(maxGroqModels))));
  for (const model of models.slice(0, limit)) {
    cascade.push({ provider: 'groq', model });
  }
  return cascade;
}

export function hasProviderCredentials(provider, env = process.env) {
  const apiKeyEnv = PROVIDERS[provider]?.apiKeyEnv;
  return Boolean(apiKeyEnv && String(env[apiKeyEnv] ?? '').trim());
}

/** Faz uma chamada de chat completion compatível com OpenAI e devolve o texto bruto. */
export async function requestChatCompletion({
  provider,
  model,
  systemInstruction,
  userText,
  env = process.env,
  fetchImpl = globalThis.fetch,
}) {
  const settings = PROVIDERS[provider];
  if (!settings) return { content: null, failure: `provedor desconhecido (${provider})` };

  const apiKey = String(env[settings.apiKeyEnv] ?? '').trim();
  if (!apiKey) return { content: null, failure: `${settings.apiKeyEnv} ausente` };

  const requestStart = Date.now();
  try {
    const url = typeof settings.url === 'function' ? settings.url(env) : settings.url;
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(settings.timeoutMs),
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemInstruction },
          { role: 'user', content: userText },
        ],
        ...settings.payload,
        max_tokens: resolveAiMaxTokens(env),
      }),
    });
    const requestTime = Date.now() - requestStart;
    if (!response.ok) {
      log.warn(`[IA:${provider}] ${model} falhou em ${requestTime}ms (HTTP ${response.status})`);
      return {
        content: null,
        failure: `HTTP ${response.status}`,
        status: response.status,
        failureKind: response.status === 429 ? 'rate_limit' : 'http',
      };
    }

    const data = await response.json();
    const content = data?.choices?.[0]?.message?.content;
    const usage = {
      tokensIn: Math.max(0, Number(
        data?.usage?.prompt_tokens
        ?? data?.usage?.input_tokens
        ?? data?.usage?.promptTokens
        ?? 0,
      ) || 0),
      tokensOut: Math.max(0, Number(
        data?.usage?.completion_tokens
        ?? data?.usage?.output_tokens
        ?? data?.usage?.completionTokens
        ?? 0,
      ) || 0),
    };
    if (typeof content === 'string' && content.trim()) {
      log.info(`[IA:${provider}] ${model} respondeu em ${requestTime}ms (${usage.tokensIn} in, ${usage.tokensOut} out)`);
      return { content, failure: null, usage };
    }
    log.warn(`[IA:${provider}] ${model} retornou vazio em ${requestTime}ms`);
    return { content: null, failure: 'resposta vazia', failureKind: 'empty', usage };
  } catch (error) {
    const requestTime = Date.now() - requestStart;
    const timedOut = error instanceof Error &&
      ['TimeoutError', 'AbortError'].includes(error.name);
    log.warn(`[IA:${provider}] ${model} falhou em ${requestTime}ms (${timedOut ? 'timeout' : 'erro de rede'})`);
    return {
      content: null,
      failure: timedOut ? 'timeout' : 'erro de rede ou leitura da resposta',
      failureKind: timedOut ? 'timeout' : 'network',
      timedOut,
    };
  }
}
