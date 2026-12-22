import test from 'node:test';
import assert from 'node:assert/strict';
import { generateReply } from '../src/services/ai.js';

const originalFetch = globalThis.fetch;
const originalEnv = {
  GEMINI_API_KEY: process.env.GEMINI_API_KEY,
  GEMINI_MODEL: process.env.GEMINI_MODEL,
  GROQ_API_KEY: process.env.GROQ_API_KEY,
  GROQ_MODEL: process.env.GROQ_MODEL,
  GROQ_FALLBACK_MODEL: process.env.GROQ_FALLBACK_MODEL,
};

test.after(() => {
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test('generateReply retorna a resposta do Groq sem chamar o Gemini', async () => {
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  delete process.env.GEMINI_MODEL;
  process.env.GROQ_API_KEY = 'test-groq-key';
  delete process.env.GROQ_MODEL;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return {
      ok: true,
      async json() {
        return { choices: [{ message: { content: 'Bora jogar Termo!' } }] };
      },
    };
  };

  assert.equal(await generateReply({ text: 'Oi!', userId: 'groq-success-user' }), 'Bora jogar Termo!');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(requests[0].options.method, 'POST');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer test-groq-key');
  assert.equal(requests[0].options.signal instanceof AbortSignal, true);
  const body = JSON.parse(requests[0].options.body);
  assert.equal(body.model, 'llama-3.1-8b-instant');
  assert.equal(body.temperature, 0.9);
  assert.equal(body.presence_penalty, 0.6);
  assert.equal(body.frequency_penalty, 0.5);
  assert.equal(body.max_tokens, 350);
  assert.match(body.messages[0].content, /Você NÃO inicia jogos/);
  assert.match(body.messages[0].content, /Só cite um comando quando/);
  assert.match(body.messages[0].content, /não force nenhum comando/);
  assert.match(body.messages[0].content, /É proibido repetir piadas/);
  assert.match(body.messages[0].content, /!figsom/);
  assert.deepEqual(body.messages[1], { role: 'user', content: 'Oi!' });
});

test('generateReply tenta o fallback do Groq antes do Gemini', async (t) => {
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  delete process.env.GEMINI_MODEL;
  process.env.GROQ_API_KEY = 'test-groq-key';
  process.env.GROQ_MODEL = 'primary-model';
  process.env.GROQ_FALLBACK_MODEL = 'fallback-model';

  const failures = [
    ['HTTP 429', async () => ({ ok: false, status: 429 })],
    ['HTTP 503', async () => ({ ok: false, status: 503 })],
    ['timeout', async () => {
      throw new DOMException('The operation was aborted', 'TimeoutError');
    }],
    ['erro de rede', async () => {
      throw new Error('network error');
    }],
    ['resposta vazia', async () => ({
      ok: true,
      async json() {
        return { candidates: [{ content: { parts: [] } }] };
      },
    })],
  ];

  for (const [failure, failGroq] of failures) {
    await t.test(failure, async () => {
      const requests = [];
      let groqCalls = 0;
      globalThis.fetch = async (url, options) => {
        requests.push({ url, options });
        if (url.includes('api.groq.com')) {
          groqCalls++;
          return groqCalls === 1 ? failGroq() : { ok: false, status: 503 };
        }
        return {
          ok: true,
          async json() {
            return { candidates: [{ content: { parts: [{ text: 'Tudo certo!' }] } }] };
          },
        };
      };

      assert.equal(
        await generateReply({
          text: 'Mensagem atual: Oi!',
          userId: `fallback-${failure}`,
          prefix: '#',
        }),
        'Tudo certo!',
      );
      assert.equal(requests.length, 3);
      assert.equal(requests[0].url, 'https://api.groq.com/openai/v1/chat/completions');
      assert.equal(requests[1].url, 'https://api.groq.com/openai/v1/chat/completions');
      for (const [index, model] of ['primary-model', 'fallback-model'].entries()) {
        assert.equal(requests[index].options.method, 'POST');
        assert.equal(requests[index].options.headers.Authorization, 'Bearer test-groq-key');
        const groqBody = JSON.parse(requests[index].options.body);
        assert.equal(groqBody.model, model);
        assert.equal(groqBody.temperature, 0.9);
        assert.equal(groqBody.presence_penalty, 0.6);
        assert.equal(groqBody.frequency_penalty, 0.5);
        assert.equal(groqBody.max_tokens, 350);
        assert.equal(groqBody.messages[0].content.includes('#gartic'), true);
        assert.equal(groqBody.messages[1].content, 'Mensagem atual: Oi!');
      }
      assert.equal(requests[2].url.includes('generativelanguage.googleapis.com'), true);
      assert.equal(requests[2].options.method, 'POST');
      const geminiBody = JSON.parse(requests[2].options.body);
      assert.equal(geminiBody.systemInstruction.parts[0].text.includes('#gartic'), true);
      assert.deepEqual(geminiBody.contents[0].parts[0], { text: 'Mensagem atual: Oi!' });
      assert.equal(requests[2].options.signal instanceof AbortSignal, true);
    });
  }
});

test('generateReply retorna a resposta do modelo fallback do Groq sem chamar o Gemini', async () => {
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  process.env.GROQ_API_KEY = 'test-groq-key';
  process.env.GROQ_MODEL = 'primary-model';
  process.env.GROQ_FALLBACK_MODEL = 'fallback-model';
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    if (requests.length === 1) return { ok: false, status: 503 };
    return {
      ok: true,
      async json() {
        return { choices: [{ message: { content: 'Resposta do fallback' } }] };
      },
    };
  };

  assert.equal(
    await generateReply({ text: 'Oi!', userId: 'groq-fallback-success-user' }),
    'Resposta do fallback',
  );
  assert.equal(requests.length, 2);
  assert.equal(JSON.parse(requests[0].options.body).model, 'primary-model');
  assert.equal(JSON.parse(requests[1].options.body).model, 'fallback-model');
});

test('generateReply retorna mensagem amigável quando Groq e Gemini falham', async (t) => {
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  process.env.GROQ_API_KEY = 'test-groq-key';
  delete process.env.GROQ_MODEL;
  delete process.env.GROQ_FALLBACK_MODEL;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return {
      ok: false,
      status: url.includes('api.groq.com') ? 429 : 503,
    };
  };
  assert.equal(
    await generateReply({ text: 'Oi', userId: 'both-providers-fail-user' }),
    'Deu uma engasgada aqui, tenta de novo já já!',
  );
  assert.equal(requests.length, 3);
  assert.equal(requests[0].url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(requests[1].url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(JSON.parse(requests[0].options.body).model, 'llama-3.1-8b-instant');
  assert.equal(JSON.parse(requests[1].options.body).model, 'openai/gpt-oss-20b');
  assert.equal(requests[2].url.includes('generativelanguage.googleapis.com'), true);

  await t.test('Groq sem chave usa Gemini diretamente', async () => {
    delete process.env.GROQ_API_KEY;
    let requests = 0;
    globalThis.fetch = async (url) => {
      requests++;
      assert.equal(url.includes('generativelanguage.googleapis.com'), true);
      return {
        ok: true,
        async json() {
          return { candidates: [{ content: { parts: [{ text: 'Resposta do Gemini' }] } }] };
        },
      };
    };
    assert.equal(
      await generateReply({ text: 'Oi', userId: 'groq-key-missing-user' }),
      'Resposta do Gemini',
    );
    assert.equal(requests, 1);
  });
});

test('generateReply aplica cooldown por usuário', async () => {
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  process.env.GROQ_API_KEY = 'test-groq-key';
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls++;
    assert.equal(url.includes('api.groq.com'), true);
    return {
      ok: true,
      async json() {
        return { choices: [{ message: { content: 'Resposta' } }] };
      },
    };
  };

  assert.equal(await generateReply({ text: 'Oi', userId: 'cooldown-user' }), 'Resposta');
  assert.equal(await generateReply({ text: 'Oi de novo', userId: 'cooldown-user' }), null);
  assert.equal(calls, 1);
});
