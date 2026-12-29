// Provedores de IA em cascata (Groq em 3 modelos; DeepSeek pronto para VIP+/VIP Grupo).
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const DEEPSEEK_URL = 'https://api.deepseek.com/chat/completions';
const GROQ_TIMEOUT_MS = 15_000;
const DEEPSEEK_TIMEOUT_MS = 20_000;
export const DEFAULT_AI_MAX_TOKENS = 180;
export function resolveAiMaxTokens(env = process.env) {
  const parsed = Number(env?.AI_MAX_TOKENS);
  if (!Number.isFinite(parsed) || parsed < 32) return DEFAULT_AI_MAX_TOKENS;
  return Math.min(1024, Math.floor(parsed));
}

export const DEFAULT_GROQ_MODELS = Object.freeze([
  'openai/gpt-oss-120b',
  'openai/gpt-oss-20b',
  'llama-3.1-8b-instant',
]);
export const DEFAULT_DEEPSEEK_MODEL = 'deepseek-chat';

const PROVIDERS = Object.freeze({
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

/** Resolve os 3 modelos da Groq (GROQ_MODELS ou variáveis legadas) sem duplicatas. */
export function resolveGroqModels(env = process.env) {
  const listed = cleanList(String(env.GROQ_MODELS ?? '').split(','));
  const configured = listed.length
    ? listed
    : cleanList([env.GROQ_MODEL, env.GROQ_FALLBACK_MODEL, env.GROQ_FALLBACK_MODEL_2]);
  const models = cleanList([...configured]);
  for (const fallback of DEFAULT_GROQ_MODELS) {
    if (models.length >= 3) break;
    if (!models.includes(fallback)) models.push(fallback);
  }
  return models.slice(0, 3);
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
 * Cascata padrão: 3 modelos Groq.
 * Quando `preferDeepSeek` for ativado (VIP+/VIP Grupo), DeepSeek vem primeiro.
 * `maxGroqModels` limita os modelos Groq permitidos (2 para grátis/VIP, 3 no fallback VIP).
 */
export function resolveProviderCascade({
  preferDeepSeek = false,
  env = process.env,
  maxGroqModels = 3,
} = {}) {
  const cascade = [];
  if (preferDeepSeek) {
    cascade.push({ provider: 'deepseek', model: resolveDeepSeekModel(env) });
  }
  const models = resolveGroqModels(env);
  const count = Number.isFinite(Number(maxGroqModels))
    ? Math.max(0, Math.min(models.length, Math.floor(Number(maxGroqModels))))
    : models.length;
  for (const model of models.slice(0, count)) {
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

  try {
    const response = await fetchImpl(settings.url, {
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
    if (!response.ok) {
      return { content: null, failure: `HTTP ${response.status}` };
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
    return typeof content === 'string' && content.trim()
      ? { content, failure: null, usage }
      : { content: null, failure: 'resposta vazia', usage };
  } catch (error) {
    const timedOut = error instanceof Error &&
      ['TimeoutError', 'AbortError'].includes(error.name);
    return {
      content: null,
      failure: timedOut ? 'timeout' : 'erro de rede ou leitura da resposta',
    };
  }
}
