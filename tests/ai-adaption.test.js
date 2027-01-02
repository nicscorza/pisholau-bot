import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { generateReply } from '../src/services/ai.js';
import {
  DEFAULT_ADAPTION_BASE_URL,
  DEFAULT_ADAPTION_MODELS,
  DEFAULT_FREE_GROQ_MODELS,
  requestChatCompletion,
  resetModelCooldowns,
  resolveAdaptionChatUrl,
  resolveAdaptionModels,
  resolveProviderCascade,
} from '../src/services/aiProviders.js';

const originalFetch = globalThis.fetch;
const envKeys = [
  'ADAPTION_API_KEY',
  'ADAPTION_BASE_URL',
  'ADAPTION_MODELS',
  'GROQ_API_KEY',
  'GROQ_MODELS',
  'GROQ_MODEL',
  'GROQ_FALLBACK_MODEL',
  'GROQ_FALLBACK_MODEL_2',
  'GROQ_FALLBACK_MODEL_3',
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_MODEL',
  'AI_HISTORY_LIMIT',
  'AI_MAX_TOKENS',
  'AI_MODEL_COOLDOWN_MS',
];
const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));

const resetEnv = () => {
  for (const key of envKeys) delete process.env[key];
};

beforeEach(() => resetModelCooldowns());
afterEach(() => resetModelCooldowns());

test.after(() => {
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const chatResponse = (content) => ({
  ok: true,
  async json() {
    return { choices: [{ message: { content } }], usage: { prompt_tokens: 12, completion_tokens: 7 } };
  },
});

const ADAPTION_URL = `${DEFAULT_ADAPTION_BASE_URL}/chat/completions`;

test('Adaption Labs é o provedor principal e envia payload compatível com OpenAI', async () => {
  resetEnv();
  process.env.ADAPTION_API_KEY = 'adaption-key';
  process.env.GROQ_API_KEY = 'groq-key';
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return chatResponse('Bora jogar Termo!');
  };

  const reply = await generateReply({
    text: 'Oi!',
    userId: 'adaption-success-user',
    skipCooldown: true,
    groupMembers: [{
      jid: '5511999999999@s.whatsapp.net',
      name: 'Renata',
      alias: 'Renata',
    }],
  });

  assert.equal(reply, 'bora jogar termo');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, ADAPTION_URL);
  assert.equal(requests[0].options.method, 'POST');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer adaption-key');
  assert.equal(requests[0].options.signal instanceof AbortSignal, true);
  const body = JSON.parse(requests[0].options.body);
  assert.equal(body.model, DEFAULT_ADAPTION_MODELS[0]);
  assert.equal(body.temperature, 0.85);
  assert.equal(body.max_tokens, 600);
  assert.equal(body.messages.length, 2);
  assert.equal(body.messages[1].role, 'user');
  assert.match(body.messages[0].content, /você é o pisholau, um jovem brasileiro de 16 anos no whatsapp/);
  assert.match(body.messages[0].content, /é proibido repetir piadas, bordões ou a mesma frase/);
  assert.match(body.messages[0].content, /\[nomes conhecidos aprendidos na conversa\]/);
  assert.match(body.messages[0].content, /- Renata/);
});

test('ADAPTION_BASE_URL e ADAPTION_MODELS podem ser configurados por ambiente', () => {
  const env = {
    ADAPTION_API_KEY: 'adaption-key',
    ADAPTION_BASE_URL: 'https://example.test/api/v1/',
    ADAPTION_MODELS: 'modelo-a, modelo-b, modelo-c',
  };
  assert.equal(resolveAdaptionChatUrl(env), 'https://example.test/api/v1/chat/completions');
  assert.equal(
    resolveAdaptionChatUrl({ ADAPTION_BASE_URL: 'https://example.test/api/v1/chat/completions' }),
    'https://example.test/api/v1/chat/completions',
  );
  assert.deepEqual(resolveAdaptionModels(env), ['modelo-a', 'modelo-b', 'modelo-c']);
  assert.deepEqual(resolveAdaptionModels({}), [...DEFAULT_ADAPTION_MODELS]);

  const cascade = resolveProviderCascade({
    env: { ...env, GROQ_API_KEY: 'groq-key', DEEPSEEK_API_KEY: 'deepseek-key' },
    preferDeepSeek: true,
    maxGroqModels: 3,
  });
  assert.deepEqual(cascade, [
    { provider: 'adaption', model: 'modelo-a' },
    { provider: 'adaption', model: 'modelo-b' },
    { provider: 'adaption', model: 'modelo-c' },
    { provider: 'deepseek', model: 'deepseek-chat' },
    ...DEFAULT_FREE_GROQ_MODELS.map((model) => ({ provider: 'groq', model })),
  ]);
});

test('fallback automático para Groq quando a Adaption retorna 429', async () => {
  resetEnv();
  process.env.ADAPTION_API_KEY = 'adaption-key';
  process.env.GROQ_API_KEY = 'groq-key';
  const requests = [];
  globalThis.fetch = async (url, options) => {
    const model = JSON.parse(options.body).model;
    requests.push({ url, model });
    if (url === ADAPTION_URL) return { ok: false, status: 429 };
    return chatResponse('Resposta Groq');
  };

  assert.equal(
    await generateReply({ text: 'Oi', userId: 'adaption-429-user', skipCooldown: true }),
    'resposta groq',
  );
  assert.deepEqual(
    requests.map(({ model }) => model),
    [...DEFAULT_ADAPTION_MODELS, DEFAULT_FREE_GROQ_MODELS[0]],
  );
  assert.equal(requests.at(-1).url, 'https://api.groq.com/openai/v1/chat/completions');
});

test('fallback automático para Groq quando a Adaption retorna 500', async () => {
  resetEnv();
  process.env.ADAPTION_API_KEY = 'adaption-key';
  process.env.GROQ_API_KEY = 'groq-key';
  const requests = [];
  globalThis.fetch = async (url, options) => {
    const model = JSON.parse(options.body).model;
    requests.push({ url, model });
    if (url === ADAPTION_URL) return { ok: false, status: 500 };
    return chatResponse('Resposta Groq');
  };

  assert.equal(
    await generateReply({ text: 'Oi', userId: 'adaption-500-user', skipCooldown: true }),
    'resposta groq',
  );
  assert.deepEqual(
    requests.map(({ model }) => model),
    [...DEFAULT_ADAPTION_MODELS, DEFAULT_FREE_GROQ_MODELS[0]],
  );
  assert.equal(requests.at(-1).url, 'https://api.groq.com/openai/v1/chat/completions');
});

test('fallback automático para Groq quando a Adaption dá timeout', async () => {
  resetEnv();
  process.env.ADAPTION_API_KEY = 'adaption-key';
  process.env.GROQ_API_KEY = 'groq-key';
  const requests = [];
  globalThis.fetch = async (url, options) => {
    const model = JSON.parse(options.body).model;
    requests.push({ url, model });
    if (url === ADAPTION_URL) {
      throw new DOMException('The operation was aborted', 'TimeoutError');
    }
    return chatResponse('Resposta Groq');
  };

  assert.equal(
    await generateReply({ text: 'Oi', userId: 'adaption-timeout-user', skipCooldown: true }),
    'resposta groq',
  );
  assert.deepEqual(
    requests.map(({ model }) => model),
    [...DEFAULT_ADAPTION_MODELS, DEFAULT_FREE_GROQ_MODELS[0]],
  );
  assert.equal(requests.at(-1).url, 'https://api.groq.com/openai/v1/chat/completions');
});

test('sem ADAPTION_API_KEY usa o fallback Groq normalmente sem chamar a Adaption', async () => {
  resetEnv();
  process.env.GROQ_API_KEY = 'groq-key';
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, model: JSON.parse(options.body).model });
    return chatResponse('Resposta Groq');
  };

  assert.deepEqual(
    resolveProviderCascade({ env: { GROQ_API_KEY: 'groq-key' } }),
    DEFAULT_FREE_GROQ_MODELS.concat('llama-3.3-70b-versatile')
      .map((model) => ({ provider: 'groq', model })),
  );
  assert.equal(
    await generateReply({ text: 'Oi', userId: 'adaption-missing-key-user', skipCooldown: true }),
    'resposta groq',
  );
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(requests[0].model, DEFAULT_FREE_GROQ_MODELS[0]);

  const skipped = await requestChatCompletion({
    provider: 'adaption',
    model: DEFAULT_ADAPTION_MODELS[0],
    systemInstruction: 'sistema',
    userText: 'oi',
    env: {},
    fetchImpl: async () => {
      throw new Error('não deveria chamar fetch sem chave');
    },
  });
  assert.equal(skipped.content, null);
  assert.equal(skipped.failure, 'ADAPTION_API_KEY ausente');
});
