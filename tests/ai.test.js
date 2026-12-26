import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { generateReply } from '../src/services/ai.js';

const originalFetch = globalThis.fetch;
const originalEnv = {
  GEMINI_API_KEY: process.env.GEMINI_API_KEY,
  GEMINI_MODEL: process.env.GEMINI_MODEL,
  GROQ_API_KEY: process.env.GROQ_API_KEY,
  GROQ_MODEL: process.env.GROQ_MODEL,
  GROQ_FALLBACK_MODEL: process.env.GROQ_FALLBACK_MODEL,
};
const expressionInstruction = 'se couber naturalmente nesta resposta, use a expressão "';
const gamesInstruction = 'gartic, termo, forca, adivinhe a bandeira e show do milhão';
const assertIdentityPrompt = (prompt) => {
  assert.match(prompt, /você é o pisholau, um jovem brasileiro de 16 anos no whatsapp/);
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

  assert.equal(await generateReply({ text: 'Oi!', userId: 'groq-success-user' }), 'bora jogar termo');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(requests[0].options.method, 'POST');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer test-groq-key');
  assert.equal(requests[0].options.signal instanceof AbortSignal, true);
  const body = JSON.parse(requests[0].options.body);
  assert.equal(body.model, 'llama-3.1-8b-instant');
  assert.equal(body.temperature, 0.85);
  assert.equal(body.presence_penalty, 0.35);
  assert.equal(body.frequency_penalty, 0.35);
  assert.equal(body.max_tokens, 300);
  assertIdentityPrompt(body.messages[0].content);
  assert.match(body.messages[0].content, /escreva tudo em minúsculo/);
  assert.match(body.messages[0].content, /nunca use emojis/);
  assert.match(body.messages[0].content, /nunca use markdown/);
  assert.match(body.messages[0].content, /devolva xingamento ou zoeira na mesma moeda e aumente o nível gradualmente/);
  assert.doesNotMatch(body.messages[0].content, /se couber naturalmente nesta resposta, use a expressão/);
  assert.doesNotMatch(body.messages[0].content, /gartic, termo, forca, adivinhe a bandeira e show do milhão/);
  assert.deepEqual(body.messages[1], { role: 'user', content: 'Oi!' });
});

test('data/ai-expressoes.json carrega as expressões configuradas', async () => {
  const expressions = JSON.parse(
    await readFile(new URL('../data/ai-expressoes.json', import.meta.url), 'utf8'),
  );
  assert.deepEqual(expressions, [
    'man',
    'mano',
    'gag de la gag',
    'gag',
    'to chocado',
    'aura',
    'six seven',
    'retardado',
    'old',
    'nada a ver',
    'juro',
    'vei',
  ]);
});

test('injeta uma expressão só na quinta resposta e mantém o prompt nos três modelos', async () => {
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  process.env.GROQ_API_KEY = 'test-groq-key';
  process.env.GROQ_MODEL = 'primary-model';
  process.env.GROQ_FALLBACK_MODEL = 'fallback-model';
  const expressions = JSON.parse(
    await readFile(new URL('../data/ai-expressoes.json', import.meta.url), 'utf8'),
  );
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    if (requests.length === 5 || requests.length === 6) {
      return { ok: false, status: 503 };
    }
    if (url.includes('generativelanguage.googleapis.com')) {
      return {
        ok: true,
        async json() {
          return { candidates: [{ content: { parts: [{ text: 'Resposta' }] } }] };
        },
      };
    }
    return {
      ok: true,
      async json() {
        return { choices: [{ message: { content: 'Resposta' } }] };
      },
    };
  };

  for (let index = 0; index < 5; index++) {
    assert.equal(
      await generateReply({
        text: `Mensagem ${index + 1}`,
        userId: 'expression-frequency-user',
        chatId: 'expression-frequency-chat',
        skipCooldown: true,
      }),
      'resposta',
    );
  }

  assert.equal(requests.length, 7);
  const prompts = requests.map(({ url, options }) => {
    const body = JSON.parse(options.body);
    return url.includes('generativelanguage.googleapis.com')
      ? body.systemInstruction.parts[0].text
      : body.messages[0].content;
  });
  for (const prompt of prompts) assertIdentityPrompt(prompt);
  for (const prompt of prompts.slice(0, 4)) {
    assert.doesNotMatch(prompt, /se couber naturalmente nesta resposta, use a expressão/);
    assert.doesNotMatch(prompt, new RegExp(gamesInstruction));
  }
  for (const prompt of prompts.slice(4)) {
    assert.equal(prompts[4], prompt);
    assert.equal(prompt.split(expressionInstruction).length - 1, 1);
    assert.equal(prompt.split(gamesInstruction).length - 1, 1);
    assert.ok(expressions.some((expression) =>
      prompt.endsWith(`${expressionInstruction}${expression}".`),
    ));
  }
});

test('generateReply normaliza estilo e remove emoji, markdown, exclamações e pontos finais', async () => {
  process.env.GROQ_API_KEY = 'test-groq-key';
  delete process.env.GROQ_MODEL;
  const replies = [
    'OI. **Isso** ficou meio estranho. slk, mn, véi!!! 😀',
    'BRASIL é grande. 🎮',
    'OI **TERMO** 🎮!',
  ];
  globalThis.fetch = async () => ({
    ok: true,
    async json() {
      return { choices: [{ message: { content: replies.shift() } }] };
    },
  });

  assert.equal(
    await generateReply({ text: 'oi', userId: 'reply-cleanup-user' }),
    'oi\nisso ficou meio estranho\nslk, mn, véi',
  );
  assert.equal(
    await generateReply({ text: 'oi', userId: 'proper-noun-user' }),
    'brasil é grande',
  );
  const cleaned = await generateReply({ text: 'oi', userId: 'emoji-cleanup-user' });
  assert.equal(cleaned, 'oi termo');
  assert.doesNotMatch(cleaned, /[*\p{Extended_Pictographic}]/u);
  assert.equal(cleaned, cleaned.toLowerCase());
});

test('generateReply instrui a citar os jogos quando perguntam explicitamente', async () => {
  process.env.GROQ_API_KEY = 'test-groq-key';
  delete process.env.GROQ_MODEL;
  let requestBody;
  globalThis.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return {
      ok: true,
      async json() {
        return { choices: [{ message: { content: 'sou um bot' } }] };
      },
    };
  };

  await generateReply({
    text: 'se você é um bot e o que dá pra jogar?',
    userId: 'explicit-games-question',
    chatId: 'explicit-games-question',
  });
  assert.equal(
    requestBody.messages[0].content.split(gamesInstruction).length - 1,
    1,
  );
});

test('generateReply remove menções numéricas do contexto, da mensagem atual e da resposta', async () => {
  process.env.GROQ_API_KEY = 'test-groq-key';
  delete process.env.GROQ_MODEL;
  let requestBody;
  globalThis.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return {
      ok: true,
      async json() {
        return { choices: [{ message: { content: 'Oi @274702585073692, sobre isso!' } }] };
      },
    };
  };

  assert.equal(
    await generateReply({
      text: 'Olha isso, @274702585073692!',
      userId: 'numeric-mention-user',
      sender: '@274702585073692',
      history: [
        { sender: '@274702585073692', text: 'Mensagem para @274702585073692' },
        { sender: 'Ana', text: 'Continua o papo' },
      ],
    }),
    'oi, sobre isso',
  );
  assert.equal(
    requestBody.messages[1].content,
    '[Contexto recente da conversa]\nPessoa: Mensagem para\nAna: Continua o papo\n[Fim do contexto]\n\nMensagem atual de Pessoa: Olha isso!',
  );
  assert.doesNotMatch(requestBody.messages[1].content, /@\d+/);
});

test('generateReply coloca o histórico do grupo antes da mensagem atual', async () => {
  process.env.GROQ_API_KEY = 'test-groq-key';
  delete process.env.GROQ_MODEL;
  const history = [
    { sender: 'João', text: 'Aquele gol foi absurdo' },
    { sender: 'Maria', text: 'E o goleiro ficou olhando' },
  ];
  let requestBody;
  globalThis.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return {
      ok: true,
      async json() {
        return { choices: [{ message: { content: 'Pior que foi!' } }] };
      },
    };
  };

  assert.equal(
    await generateReply({
      text: 'Pisholau, comenta aí',
      userId: 'history-prompt-user',
      sender: 'Ana',
      history,
    }),
    'pior que foi',
  );
  assert.equal(
    requestBody.messages[1].content,
    '[Contexto recente da conversa]\nJoão: Aquele gol foi absurdo\nMaria: E o goleiro ficou olhando\n[Fim do contexto]\n\nMensagem atual de Ana: Pisholau, comenta aí',
  );
});

test('generateReply envia somente as dez mensagens mais recentes do histórico', async () => {
  process.env.GROQ_API_KEY = 'test-groq-key';
  delete process.env.GROQ_MODEL;
  let requestBody;
  globalThis.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return {
      ok: true,
      async json() {
        return { choices: [{ message: { content: 'Fechou!' } }] };
      },
    };
  };

  await generateReply({
    text: 'E aí?',
    userId: 'history-limit-user',
    sender: 'Bia',
    history: Array.from({ length: 12 }, (_, index) => ({
      sender: `Pessoa ${index + 1}`,
      text: `mensagem ${index + 1}`,
    })),
  });

  assert.equal(
    requestBody.messages[1].content,
    `[Contexto recente da conversa]\n${Array.from(
      { length: 10 },
      (_, index) => `Pessoa ${index + 3}: mensagem ${index + 3}`,
    ).join('\n')}\n[Fim do contexto]\n\nMensagem atual de Bia: E aí?`,
  );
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
        'tudo certo',
      );
      assert.equal(requests.length, 3);
      assert.equal(requests[0].url, 'https://api.groq.com/openai/v1/chat/completions');
      assert.equal(requests[1].url, 'https://api.groq.com/openai/v1/chat/completions');
      for (const [index, model] of ['primary-model', 'fallback-model'].entries()) {
        assert.equal(requests[index].options.method, 'POST');
        assert.equal(requests[index].options.headers.Authorization, 'Bearer test-groq-key');
        const groqBody = JSON.parse(requests[index].options.body);
        assert.equal(groqBody.model, model);
        assert.equal(groqBody.temperature, 0.85);
        assert.equal(groqBody.presence_penalty, 0.35);
        assert.equal(groqBody.frequency_penalty, 0.35);
        assert.equal(groqBody.max_tokens, 300);
        assertIdentityPrompt(groqBody.messages[0].content);
        assert.equal(groqBody.messages[1].content, 'Mensagem atual: Oi!');
      }
      assert.equal(requests[2].url.includes('generativelanguage.googleapis.com'), true);
      assert.equal(requests[2].options.method, 'POST');
      const geminiBody = JSON.parse(requests[2].options.body);
      assertIdentityPrompt(geminiBody.systemInstruction.parts[0].text);
      assert.equal(
        geminiBody.systemInstruction.parts[0].text,
        JSON.parse(requests[0].options.body).messages[0].content,
      );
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
    'resposta do fallback',
  );
  assert.equal(requests.length, 2);
  assert.equal(JSON.parse(requests[0].options.body).model, 'primary-model');
  assert.equal(JSON.parse(requests[1].options.body).model, 'fallback-model');
});

test('generateReply não retorna texto quando os três modelos falham', async (t) => {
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
    await generateReply({ text: 'Oi', userId: 'all-models-fail-user' }),
    null,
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
      'resposta do gemini',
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

  assert.equal(await generateReply({ text: 'Oi', userId: 'cooldown-user' }), 'resposta');
  assert.equal(await generateReply({ text: 'Oi de novo', userId: 'cooldown-user' }), null);
  assert.equal(calls, 1);
});
