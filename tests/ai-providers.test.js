import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { generateReply } from '../src/services/ai.js';
import {
  DEFAULT_GROQ_MODELS,
  resolveGroqModels,
  resolveProviderCascade,
  requestChatCompletion,
} from '../src/services/aiProviders.js';

const originalFetch = globalThis.fetch;
const envKeys = [
  'GROQ_API_KEY',
  'GROQ_MODELS',
  'GROQ_MODEL',
  'GROQ_FALLBACK_MODEL',
  'GROQ_FALLBACK_MODEL_2',
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_MODEL',
  'AI_MAX_TOKENS',
];
const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));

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

test('cascata padrão usa 3 modelos Groq e mantém DeepSeek pronto para preferDeepSeek', () => {
  const env = { GROQ_API_KEY: 'groq-key', DEEPSEEK_API_KEY: 'deepseek-key' };
  assert.deepEqual(resolveGroqModels(env), [...DEFAULT_GROQ_MODELS]);
  assert.equal(DEFAULT_GROQ_MODELS.length, 3);

  assert.deepEqual(
    resolveProviderCascade({ env }),
    DEFAULT_GROQ_MODELS.map((model) => ({ provider: 'groq', model })),
  );

  assert.deepEqual(resolveProviderCascade({ env, preferDeepSeek: true }), [
    { provider: 'deepseek', model: 'deepseek-chat' },
    ...DEFAULT_GROQ_MODELS.map((model) => ({ provider: 'groq', model })),
  ]);

  assert.deepEqual(
    resolveProviderCascade({
      preferDeepSeek: true,
      env: { ...env, DEEPSEEK_MODEL: 'deepseek-reasoner' },
    })[0],
    { provider: 'deepseek', model: 'deepseek-reasoner' },
  );
});

test('modelos Groq podem ser configurados por lista ou variáveis legadas sem duplicar', () => {
  assert.deepEqual(
    resolveGroqModels({ GROQ_MODELS: 'model-a, model-b , model-c, model-a' }),
    ['model-a', 'model-b', 'model-c'],
  );
  assert.deepEqual(
    resolveGroqModels({
      GROQ_MODEL: 'custom-1',
      GROQ_FALLBACK_MODEL: 'custom-2',
      GROQ_FALLBACK_MODEL_2: 'custom-3',
    }),
    ['custom-1', 'custom-2', 'custom-3'],
  );
  assert.deepEqual(
    resolveGroqModels({ GROQ_MODEL: 'custom-1', GROQ_FALLBACK_MODEL: 'custom-1' }),
    ['custom-1', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b'],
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
  assert.equal(groqBody.max_tokens, 180);
  assert.deepEqual(groqBody.messages, [
    { role: 'system', content: 'sistema' },
    { role: 'user', content: 'usuário' },
  ]);

  assert.equal(requests[1].url, 'https://api.deepseek.com/chat/completions');
  assert.equal(requests[1].options.headers.Authorization, 'Bearer deepseek-key');
  const deepseekBody = JSON.parse(requests[1].options.body);
  assert.equal(deepseekBody.model, 'deepseek-chat');
  assert.equal(deepseekBody.max_tokens, 180);
  assert.equal(requests[1].options.signal instanceof AbortSignal, true);
});

test('por padrão generateReply usa os 3 modelos Groq em cascata sem acionar DeepSeek', async () => {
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
    [...DEFAULT_GROQ_MODELS],
  );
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
