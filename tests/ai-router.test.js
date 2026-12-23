import test from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../src/core/router.js';
import { GameManager } from '../src/core/gameManager.js';
import { createDatabase } from '../src/db/database.js';

const GROUP = 'ai-router-test@g.us';
const SENDER = '5511999999999@s.whatsapp.net';
const SENDER_2 = '5511999999998@s.whatsapp.net';
const SENDER_3 = '5511999999997@s.whatsapp.net';

test('router envia menção/reply com contexto citado sem bloquear e ignora comandos e jogos ativos', async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.GEMINI_API_KEY;
  const originalGroqApiKey = process.env.GROQ_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key';
  delete process.env.GROQ_API_KEY;
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const sent = [];
  let requestBody;
  let fetchCalls = 0;
  const quotedMessage = { key: { id: 'quoted-message' }, message: { conversation: 'E você?' } };
  globalThis.fetch = async (_url, options) => {
    fetchCalls++;
    requestBody = JSON.parse(options.body);
    return {
      ok: true,
      async json() {
        return { candidates: [{ content: { parts: [{ text: 'Tudo certo!' }] } }] };
      },
    };
  };
  const router = createRouter({ games: [], gameManager, db, cooldownMs: 0 });
  const baseContext = {
    transport: {
      sendText: async (_jid, text, _mentions, quoted) => sent.push({ text, quoted }),
    },
    groupJid: GROUP,
    senderJid: SENDER,
    msg: quotedMessage,
    text: 'E você?',
    isGroup: true,
  };

  try {
    await router.handle({
      ...baseContext,
      isReplyToBot: true,
      quotedText: 'Como você está?',
    });
    await new Promise(setImmediate);
    assert.equal(requestBody.contents[0].parts[0].text, 'Mensagem citada: Como você está?\nMensagem atual: E você?');
    assert.deepEqual(sent, [{ text: 'tudo certo!', quoted: quotedMessage }]);

    await router.handle({ ...baseContext, text: '!ajuda', isBotMentioned: true, senderJid: SENDER_2 });
    assert.equal(fetchCalls, 1);
    await router.handle({ ...baseContext, isBotMentioned: true, senderJid: SENDER_2 });
    await new Promise(setImmediate);
    assert.equal(fetchCalls, 2);
    gameManager.create(GROUP, 'termo');
    await router.handle({ ...baseContext, isBotMentioned: true, senderJid: SENDER_3 });
    assert.equal(fetchCalls, 2);
  } finally {
    gameManager.endAll();
    db.close();
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalApiKey;
    if (originalGroqApiKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = originalGroqApiKey;
  }
});

test('router envia as últimas dez mensagens do grupo em ordem antes da menção', async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.GEMINI_API_KEY;
  const originalGroqApiKey = process.env.GROQ_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key';
  delete process.env.GROQ_API_KEY;
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const group = 'ai-context-order@g.us';
  let requestBody;
  globalThis.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return {
      ok: true,
      async json() {
        return { candidates: [{ content: { parts: [{ text: 'Boa!' }] } }] };
      },
    };
  };
  const router = createRouter({ games: [], gameManager, db, cooldownMs: 0 });
  const baseContext = {
    transport: { sendText: async () => true },
    groupJid: group,
    senderJid: SENDER,
    isGroup: true,
  };

  try {
    await router.handle({ ...baseContext, text: '!ajuda', senderName: 'Ana' });
    for (let index = 1; index <= 12; index++) {
      await router.handle({
        ...baseContext,
        text: `mensagem ${index}`,
        senderName: `Pessoa ${index}`,
      });
    }

    await router.handle({
      ...baseContext,
      text: 'Pisholau, lembra do que falamos?',
      senderJid: SENDER_3,
      senderName: 'Ana',
      isBotMentioned: true,
    });
    await new Promise(setImmediate);

    const prompt = requestBody.contents[0].parts[0].text;
    const history = prompt
      .split('[Contexto recente da conversa]\n')[1]
      .split('\n[Fim do contexto]')[0]
      .split('\n');
    assert.equal(history.length, 10);
    assert.deepEqual(
      history.map((line) => line.split(': ')[1]),
      Array.from({ length: 10 }, (_, index) => `mensagem ${index + 3}`),
    );
    assert.equal(prompt.endsWith('Mensagem atual de Ana: Pisholau, lembra do que falamos?'), true);
    assert.equal(prompt.includes('mensagem 1\n'), false);
    assert.equal(prompt.includes('mensagem 2\n'), false);
  } finally {
    gameManager.endAll();
    db.close();
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalApiKey;
    if (originalGroqApiKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = originalGroqApiKey;
  }
});

test('PV aciona a IA sem menção e apresenta o bot só no primeiro atendimento', async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.GEMINI_API_KEY;
  const originalGroqApiKey = process.env.GROQ_API_KEY;
  const user = 'ai-private-first-contact@s.whatsapp.net';
  process.env.GEMINI_API_KEY = 'test-key';
  delete process.env.GROQ_API_KEY;
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const sent = [];
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls++;
    return {
      ok: true,
      async json() {
        return {
          candidates: [{ content: { parts: [{ text: fetchCalls === 1 ? 'posso ajudar!' : 'claro, bora' }] } }],
        };
      },
    };
  };
  const router = createRouter({ games: [], gameManager, db, cooldownMs: 0 });
  const context = {
    transport: {
      isConnected: () => true,
      sendText: async (_jid, text) => (sent.push(text), true),
    },
    groupJid: user,
    senderJid: user,
    senderName: 'Ana',
    isGroup: false,
  };

  try {
    await router.handle({ ...context, text: 'oi' });
    await new Promise(setImmediate);
    assert.equal(fetchCalls, 1);
    assert.match(sent[0], /sou o pisholau, um bot focado em minigames/);
    assert.match(sent[0], /forca, gartic, termo, adivinhe a bandeira e show do milhão/);
    assert.match(sent[0], /posso ajudar!/);

    await new Promise((resolve) => setTimeout(resolve, 2_100));
    await router.handle({ ...context, text: 'e você pode me ajudar?' });
    await new Promise(setImmediate);
    assert.equal(fetchCalls, 2);
    assert.equal(sent[1], 'claro, bora');
    assert.doesNotMatch(sent[1], /sou o pisholau/);
  } finally {
    gameManager.endAll();
    db.close();
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalApiKey;
    if (originalGroqApiKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = originalGroqApiKey;
  }
});

test('ping mede o envio inicial e edita a mensagem com latência e uptime', async () => {
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const sent = [];
  const messageKey = { id: 'ping-message', fromMe: true };
  const router = createRouter({ games: [], gameManager, db });

  try {
    await router.handle({
      transport: {
        async sendTextAndGetKey(_jid, text) {
          sent.push({ type: 'send', text });
          return messageKey;
        },
        async editText(_jid, key, text) {
          sent.push({ type: 'edit', key, text });
          return true;
        },
      },
      groupJid: GROUP,
      senderJid: SENDER,
      isGroup: true,
      text: '!ping',
    });

    assert.deepEqual(sent[0], { type: 'send', text: '🏓 Calculando ping...' });
    assert.equal(sent[1].type, 'edit');
    assert.equal(sent[1].key, messageKey);
    assert.match(sent[1].text, /^🏓 Pong! • Latência: \*\d+\.\d ms\* • Online há \*\d+[dhmsin]+\*$/);
    assert.doesNotMatch(sent[1].text, /WhatsApp|Processamento|NaN|undefined/);
  } finally {
    db.close();
  }
});
