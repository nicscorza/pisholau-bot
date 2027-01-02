import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { generateReply } from '../src/services/ai.js';
import {
  DEFAULT_FREE_GROQ_MODELS,
  DEFAULT_GROQ_MODELS,
  DEFAULT_PAID_GROQ_MODELS,
  FREE_GROQ_MODEL_COUNT,
  isModelInCooldown,
  markModelCooldown,
  resetModelCooldowns,
  resolveGroqModels,
  resolveProviderCascade,
  requestChatCompletion,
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
  'AI_MAX_TOKENS',
  'AI_MODEL_COOLDOWN_MS',
];
const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));

beforeEach(() => resetModelCooldowns());
afterEach(() => resetModelCooldowns());

test.after(() => {
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const resetEnv = () => {
  for (const key of envKeys) delete process.env[key];
};

const groqResponse = (content) => ({
  ok: true,
  async json() {
    return { choices: [{ message: { content } }] };
  },
});

test('cadeia padrão tem 3 modelos Groq gratuitos e 2 exclusivos pagos (Groq pago + DeepSeek)', () => {
  const env = { GROQ_API_KEY: 'groq-key', DEEPSEEK_API_KEY: 'deepseek-key' };
  assert.equal(DEFAULT_FREE_GROQ_MODELS.length, 3);
  assert.equal(FREE_GROQ_MODEL_COUNT, 3);
  assert.equal(DEFAULT_PAID_GROQ_MODELS.length, 1);
  assert.equal(DEFAULT_GROQ_MODELS.length, 4);
  assert.deepEqual(resolveGroqModels(env), [...DEFAULT_GROQ_MODELS]);

  const freeCascade = resolveProviderCascade({ env, maxGroqModels: FREE_GROQ_MODEL_COUNT });
  assert.deepEqual(
    freeCascade,
    DEFAULT_FREE_GROQ_MODELS.map((model) => ({ provider: 'groq', model })),
  );
  assert.equal(freeCascade.length, 3);

  assert.deepEqual(
    resolveProviderCascade({ env }),
    DEFAULT_GROQ_MODELS.map((model) => ({ provider: 'groq', model })),
  );

  const fullVipCascade = resolveProviderCascade({
    env,
    preferDeepSeek: true,
    maxGroqModels: Number.POSITIVE_INFINITY,
  });
  assert.deepEqual(fullVipCascade, [
    { provider: 'deepseek', model: 'deepseek-chat' },
    ...DEFAULT_GROQ_MODELS.map((model) => ({ provider: 'groq', model })),
  ]);
  assert.equal(fullVipCascade.length, 5);
  assert.deepEqual(
    fullVipCascade.slice(1).map(({ model }) => model),
    [...DEFAULT_FREE_GROQ_MODELS, ...DEFAULT_PAID_GROQ_MODELS],
  );

  assert.deepEqual(
    resolveProviderCascade({
      preferDeepSeek: true,
      env: { ...env, DEEPSEEK_MODEL: 'deepseek-reasoner' },
    })[0],
    { provider: 'deepseek', model: 'deepseek-reasoner' },
  );
});

test('modelos Groq podem ser configurados por lista ou variáveis legadas sem duplicar', () => {
  const paidDefault = DEFAULT_PAID_GROQ_MODELS[0];
  assert.deepEqual(
    resolveGroqModels({ GROQ_MODELS: 'model-a, model-b , model-c, model-a' }),
    ['model-a', 'model-b', 'model-c', paidDefault],
  );
  assert.deepEqual(
    resolveGroqModels({ GROQ_MODELS: 'model-a, model-b, model-c, model-d' }),
    ['model-a', 'model-b', 'model-c', 'model-d'],
  );
  assert.deepEqual(
    resolveGroqModels({
      GROQ_MODEL: 'custom-1',
      GROQ_FALLBACK_MODEL: 'custom-2',
      GROQ_FALLBACK_MODEL_2: 'custom-3',
    }),
    ['custom-1', 'custom-2', 'custom-3', paidDefault],
  );
  assert.deepEqual(
    resolveGroqModels({ GROQ_MODEL: 'custom-1', GROQ_FALLBACK_MODEL: 'custom-1' }),
    ['custom-1', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b', paidDefault],
  );
});

test('requestChatCompletion usa payloads compatíveis de Groq e DeepSeek', async () => {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    return groqResponse('Resposta teste');
  };

  const groq = await requestChatCompletion({
    provider: 'groq',
    model: 'model-groq',
    systemInstruction: 'sistema',
    userText: 'usuário',
    env: { GROQ_API_KEY: 'groq-key' },
    fetchImpl,
  });
  const deepseek = await requestChatCompletion({
    provider: 'deepseek',
    model: 'deepseek-chat',
    systemInstruction: 'sistema',
    userText: 'usuário',
    env: { DEEPSEEK_API_KEY: 'deepseek-key' },
    fetchImpl,
  });

  assert.equal(groq.content, 'Resposta teste');
  assert.equal(deepseek.content, 'Resposta teste');
  assert.equal(requests[0].url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer groq-key');
  const groqBody = JSON.parse(requests[0].options.body);
  assert.equal(groqBody.model, 'model-groq');
  assert.equal(groqBody.temperature, 0.85);
  assert.equal(groqBody.presence_penalty, 0.35);
  assert.equal(groqBody.frequency_penalty, 0.35);
  assert.equal(groqBody.max_tokens, 600);
  assert.deepEqual(groqBody.messages, [
    { role: 'system', content: 'sistema' },
    { role: 'user', content: 'usuário' },
  ]);

  assert.equal(requests[1].url, 'https://api.deepseek.com/chat/completions');
  assert.equal(requests[1].options.headers.Authorization, 'Bearer deepseek-key');
  const deepseekBody = JSON.parse(requests[1].options.body);
  assert.equal(deepseekBody.model, 'deepseek-chat');
  assert.equal(deepseekBody.max_tokens, 600);
  assert.equal(requests[1].options.signal instanceof AbortSignal, true);
});

test('por padrão generateReply usa os 3 modelos Groq gratuitos em cascata sem acionar DeepSeek', async () => {
  resetEnv();
  process.env.GROQ_API_KEY = 'groq-key';
  process.env.DEEPSEEK_API_KEY = 'deepseek-key';
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    if (requests.length < 3) return { ok: false, status: 429 };
    return groqResponse('Resposta do terceiro modelo');
  };

  assert.equal(
    await generateReply({ text: 'Oi', userId: 'provider-groq-cascade-user' }),
    'resposta do terceiro modelo',
  );
  assert.equal(requests.length, 3);
  assert.ok(requests.every(({ url }) => url === 'https://api.groq.com/openai/v1/chat/completions'));
  assert.deepEqual(
    requests.map(({ options }) => JSON.parse(options.body).model),
    [...DEFAULT_FREE_GROQ_MODELS],
  );
  assert.equal(requests.some(({ options }) => (
    JSON.parse(options.body).model === DEFAULT_PAID_GROQ_MODELS[0]
  )), false);
});

test('generateReply com preferDeepSeek usa DeepSeek primeiro e cai para Groq em caso de erro', async () => {
  resetEnv();
  process.env.GROQ_API_KEY = 'groq-key';
  process.env.DEEPSEEK_API_KEY = 'deepseek-key';
  const requests = [];
  let deepseekCalls = 0;
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    if (url.includes('api.deepseek.com')) {
      deepseekCalls++;
      return { ok: false, status: 503 };
    }
    return groqResponse('Resposta Groq');
  };

  assert.equal(
    await generateReply({
      text: 'Oi',
      userId: 'provider-deepseek-fallback-user',
      preferDeepSeek: true,
    }),
    'resposta groq',
  );
  assert.equal(deepseekCalls, 1);
  assert.equal(requests[0].url, 'https://api.deepseek.com/chat/completions');
  assert.equal(JSON.parse(requests[0].options.body).model, 'deepseek-chat');
  assert.equal(requests[1].url, 'https://api.groq.com/openai/v1/chat/completions');

  requests.length = 0;
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return groqResponse('Resposta DeepSeek');
  };
  assert.equal(
    await generateReply({
      text: 'Oi',
      userId: 'provider-deepseek-success-user',
      preferDeepSeek: true,
    }),
    'resposta deepseek',
  );
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.deepseek.com/chat/completions');
});

test('cadeia completa (3 grátis + 2 VIP) pula modelo em cooldown após 429/timeout', async () => {
  resetEnv();
  process.env.GROQ_API_KEY = 'groq-key';
  process.env.DEEPSEEK_API_KEY = 'deepseek-key';
  const cooledFreeModel = DEFAULT_FREE_GROQ_MODELS[1];
  markModelCooldown('groq', cooledFreeModel);
  const requests = [];
  globalThis.fetch = async (url, options) => {
    const model = JSON.parse(options.body).model;
    requests.push({ url, model });
    if (url.includes('api.deepseek.com')) return { ok: false, status: 503 };
    if (model === DEFAULT_PAID_GROQ_MODELS[0]) return groqResponse('modelo pago respondeu');
    return { ok: false, status: 429 };
  };

  assert.equal(
    await generateReply({
      text: 'Oi',
      userId: 'provider-full-chain-cooldown-user',
      preferDeepSeek: true,
      maxGroqModels: Number.POSITIVE_INFINITY,
    }),
    'modelo pago respondeu',
  );
  assert.deepEqual(
    requests.map(({ model }) => model),
    [
      'deepseek-chat',
      DEFAULT_FREE_GROQ_MODELS[0],
      DEFAULT_FREE_GROQ_MODELS[2],
      DEFAULT_PAID_GROQ_MODELS[0],
    ],
  );
  assert.equal(requests.some(({ model }) => model === cooledFreeModel), false);

  // Modelos que tomaram 429 também ficam em cooldown nas próximas chamadas.
  requests.length = 0;
  assert.equal(
    await generateReply({
      text: 'Oi de novo',
      userId: 'provider-full-chain-cooldown-user-2',
      preferDeepSeek: true,
      maxGroqModels: Number.POSITIVE_INFINITY,
    }),
    'modelo pago respondeu',
  );
  assert.deepEqual(
    requests.map(({ model }) => model),
    ['deepseek-chat', DEFAULT_PAID_GROQ_MODELS[0]],
  );
});

test('timeout marca somente o modelo afetado em cooldown e a próxima chamada o pula', async () => {
  resetEnv();
  process.env.GROQ_API_KEY = 'groq-key';
  const timedOutModel = DEFAULT_FREE_GROQ_MODELS[0];
  const requests = [];
  globalThis.fetch = async (_url, options) => {
    const model = JSON.parse(options.body).model;
    requests.push(model);
    if (model === timedOutModel) {
      throw new DOMException('The operation was aborted', 'TimeoutError');
    }
    return groqResponse('resposta ok');
  };

  assert.equal(
    await generateReply({ text: 'Oi', userId: 'provider-timeout-cooldown-user' }),
    'resposta ok',
  );
  assert.deepEqual(requests, [DEFAULT_FREE_GROQ_MODELS[0], DEFAULT_FREE_GROQ_MODELS[1]]);
  assert.equal(isModelInCooldown('groq', timedOutModel), true);
  assert.equal(isModelInCooldown('groq', DEFAULT_FREE_GROQ_MODELS[1]), false);

  requests.length = 0;
  assert.equal(
    await generateReply({ text: 'Oi de novo', userId: 'provider-timeout-cooldown-user-2' }),
    'resposta ok',
  );
  assert.deepEqual(requests, [DEFAULT_FREE_GROQ_MODELS[1]]);
});

test('projeto não depende mais de Gemini nem google-tts-api', async () => {
  const files = [
    new URL('../src/services/ai.js', import.meta.url),
    new URL('../src/services/aiProviders.js', import.meta.url),
    new URL('../src/services/tts.js', import.meta.url),
    new URL('../package.json', import.meta.url),
  ];
  const contents = await Promise.all(files.map((file) => readFile(file, 'utf8')));
  for (const content of contents) {
    assert.doesNotMatch(content, /gemini|generativelanguage|google-tts-api/i);
  }
  const pkg = JSON.parse(contents[3]);
  assert.equal(pkg.dependencies['google-tts-api'], undefined);
  assert.ok(pkg.dependencies['node-edge-tts']);
});
