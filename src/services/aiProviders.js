// Provedores de IA em cascata (Groq em 3 modelos; DeepSeek pronto para VIP+/VIP Grupo).
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const DEEPSEEK_URL = 'https://api.deepseek.com/chat/completions';
const GROQ_TIMEOUT_MS = 15_000;
const DEEPSEEK_TIMEOUT_MS = 20_000;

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
      max_tokens: 300,
    }),
  }),
  deepseek: Object.freeze({
    url: DEEPSEEK_URL,
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    timeoutMs: DEEPSEEK_TIMEOUT_MS,
    payload: Object.freeze({
      temperature: 0.85,
      max_tokens: 300,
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

/**
 * Cascata padrão: 3 modelos Groq.
 * Quando `preferDeepSeek` for ativado (futuro VIP+/VIP Grupo), DeepSeek vem primeiro.
 */
export function resolveProviderCascade({ preferDeepSeek = false, env = process.env } = {}) {
  const cascade = [];
  if (preferDeepSeek) {
    cascade.push({ provider: 'deepseek', model: resolveDeepSeekModel(env) });
  }
  for (const model of resolveGroqModels(env)) {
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
      }),
    });
    if (!response.ok) {
      return { content: null, failure: `HTTP ${response.status}` };
    }

    const data = await response.json();
    const content = data?.choices?.[0]?.message?.content;
    return typeof content === 'string' && content.trim()
      ? { content, failure: null }
      : { content: null, failure: 'resposta vazia' };
  } catch (error) {
    const timedOut = error instanceof Error &&
      ['TimeoutError', 'AbortError'].includes(error.name);
    return {
      content: null,
      failure: timedOut ? 'timeout' : 'erro de rede ou leitura da resposta',
    };
  }
}
