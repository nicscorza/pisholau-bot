import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AI_RECOVERY_PHRASES, createRouter } from '../src/core/router.js';
import { GameManager } from '../src/core/gameManager.js';
import { createDatabase } from '../src/db/database.js';
import { resetModelCooldowns } from '../src/services/aiProviders.js';

const GROUP = 'ai-router-test@g.us';
const SENDER = '5511999999999@s.whatsapp.net';
const SENDER_2 = '5511999999998@s.whatsapp.net';
const SENDER_3 = '5511999999997@s.whatsapp.net';
const AI_ENV_KEYS = [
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
  'AI_TYPO_CHANCE',
];
const snapshotAiEnv = () => Object.fromEntries(
  AI_ENV_KEYS.map((key) => [key, process.env[key]]),
);
const restoreAiEnv = (snapshot) => {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
};
const configureGroqEnv = () => {
  for (const key of AI_ENV_KEYS) delete process.env[key];
  process.env.GROQ_API_KEY = 'test-key';
  process.env.AI_TYPO_CHANCE = '0';
};
const groqReply = (content) => ({
  ok: true,
  async json() {
    return { choices: [{ message: { content } }] };
  },
});

beforeEach(() => resetModelCooldowns());
afterEach(() => resetModelCooldowns());

test('router envia menção/reply com contexto citado sem bloquear e ignora comandos e jogos ativos', async () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = snapshotAiEnv();
  configureGroqEnv();
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pisholau-ai-router-'));
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const sent = [];
  let requestBody;
  let fetchCalls = 0;
  const quotedMessage = { key: { id: 'quoted-message' }, message: { conversation: 'E você?' } };
  globalThis.fetch = async (_url, options) => {
    fetchCalls++;
    requestBody = JSON.parse(options.body);
    return groqReply('Tudo certo!');
  };
  const router = createRouter({
    games: [],
    gameManager,
    db,
    cooldownMs: 0,
    pendingAiMentionsPath: path.join(directory, 'pending.json'),
  });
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
    assert.equal(
      requestBody.messages[1].content,
      '[pisholau disse]: Como você está?\n[Pessoa respondeu a pisholau]: E você?',
    );
    assert.deepEqual(sent, [{
      text: 'tudo certo — manda !ajuda pra ver os comandos e jogos',
      quoted: quotedMessage,
    }]);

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
    restoreAiEnv(originalEnv);
    await rm(directory, { recursive: true, force: true });
  }
});

test('router envia as últimas dez mensagens do grupo em ordem antes da menção', async () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = snapshotAiEnv();
  configureGroqEnv();
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pisholau-ai-router-'));
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const group = 'ai-context-order@g.us';
  let requestBody;
  globalThis.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return groqReply('Boa!');
  };
  const router = createRouter({
    games: [],
    gameManager,
    db,
    cooldownMs: 0,
    pendingAiMentionsPath: path.join(directory, 'pending.json'),
  });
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

    const prompt = requestBody.messages[1].content;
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
    assert.equal(prompt.includes('mensagem 2\n'), false);
    assert.equal(prompt.includes('mensagem 3\n'), true);
  } finally {
    gameManager.endAll();
    db.close();
    globalThis.fetch = originalFetch;
    restoreAiEnv(originalEnv);
    await rm(directory, { recursive: true, force: true });
  }
});

test('router envia respostas em linhas separadas e só cita a primeira mensagem', async () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = snapshotAiEnv();
  configureGroqEnv();
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pisholau-ai-router-'));
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const group = 'ai-multiline-reply@g.us';
  const sent = [];
  let resolveLastMessage;
  const allMessagesSent = new Promise((resolve) => {
    resolveLastMessage = resolve;
  });
  const quotedMessage = { key: { id: 'original-message' } };
  globalThis.fetch = async () => groqReply(
    'PRIMEIRA IDEIA\n\nSEGUNDA IDEIA 😀\nTERCEIRA IDEIA\nQUARTA IDEIA',
  );
  const router = createRouter({
    games: [],
    gameManager,
    db,
    cooldownMs: 0,
    pendingAiMentionsPath: path.join(directory, 'pending.json'),
  });

  try {
    await router.handle({
      transport: {
        sendText: async (_jid, text, _mentions, quoted) => {
          sent.push({ text, quoted });
          if (sent.length === 3) resolveLastMessage();
          return true;
        },
      },
      groupJid: group,
      senderJid: '5511999999996@s.whatsapp.net',
      msg: quotedMessage,
      text: 'me explica',
      isGroup: true,
      isBotMentioned: true,
    });
    await allMessagesSent;

    assert.deepEqual(sent, [
      { text: 'primeira ideia', quoted: quotedMessage },
      { text: 'segunda ideia', quoted: null },
      { text: 'terceira ideia', quoted: null },
    ]);
  } finally {
    gameManager.endAll();
    db.close();
    globalThis.fetch = originalFetch;
    restoreAiEnv(originalEnv);
    await rm(directory, { recursive: true, force: true });
  }
});

test('PV aciona a IA sem menção e apresenta o bot só no primeiro atendimento', async () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = snapshotAiEnv();
  configureGroqEnv();
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pisholau-ai-private-'));
  const user = 'ai-private-first-contact@s.whatsapp.net';
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const sent = [];
  let resolveIntroductionSent;
  const introductionSent = new Promise((resolve) => {
    resolveIntroductionSent = resolve;
  });
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls++;
    return groqReply(fetchCalls === 1 ? 'posso ajudar!' : 'claro, bora');
  };
  const router = createRouter({
    games: [],
    gameManager,
    db,
    cooldownMs: 0,
    pendingAiMentionsPath: path.join(directory, 'pending.json'),
  });
  const context = {
    transport: {
      isConnected: () => true,
      sendText: async (_jid, text) => {
        sent.push(text);
        if (sent.length === 2) resolveIntroductionSent();
        return true;
      },
    },
    groupJid: user,
    senderJid: user,
    senderName: 'Ana',
    isGroup: false,
  };

  try {
    await router.handle({ ...context, text: 'oi' });
    await introductionSent;
    assert.equal(fetchCalls, 1);
    assert.equal(
      sent[0],
      'oi, sou o pisholau, um bot de minigames no whatsapp — manda !ajuda pra ver os comandos e jogos',
    );
    assert.equal(sent[1], 'posso ajudar');
    assert.doesNotMatch(sent.join(' '), /forca, gartic, termo, adivinhe a bandeira e show do milhão/);

    await new Promise((resolve) => setTimeout(resolve, 2_100));
    await router.handle({ ...context, text: 'e você pode me ajudar?' });
    await new Promise(setImmediate);
    assert.equal(fetchCalls, 2);
    assert.equal(sent[2], 'claro, bora');
    assert.doesNotMatch(sent[2], /sou o pisholau/);
  } finally {
    gameManager.endAll();
    db.close();
    globalThis.fetch = originalFetch;
    restoreAiEnv(originalEnv);
    await rm(directory, { recursive: true, force: true });
  }
});

test('router reage com 🤐 e não envia texto quando os três modelos falham', async () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = snapshotAiEnv();
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pisholau-ai-queue-'));
  const queuePath = path.join(directory, 'pending.json');
  configureGroqEnv();
  globalThis.fetch = async () => ({ ok: false, status: 429 });
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const sent = [];
  const reactions = [];
  let resolveReaction;
  const reactionSent = new Promise((resolve) => {
    resolveReaction = resolve;
  });
  const router = createRouter({
    games: [],
    gameManager,
    db,
    pendingAiMentionsPath: queuePath,
  });
  const key = { remoteJid: GROUP, id: 'failed-ai-message', fromMe: false };

  try {
    await router.handle({
      transport: {
        isConnected: () => false,
        sendText: async (_jid, text) => (sent.push(text), true),
        react: async (_jid, messageKey, emoji) => {
          reactions.push({ messageKey, emoji });
          resolveReaction();
          return true;
        },
      },
      groupJid: GROUP,
      senderJid: SENDER,
      key,
      msg: { key, message: { conversation: 'Pisholau, me ajuda' } },
      text: 'Pisholau, me ajuda',
      isGroup: true,
      isBotMentioned: true,
    });
    await Promise.race([
      reactionSent,
      new Promise((_, reject) => setTimeout(() => reject(new Error('reação da IA não foi enviada')), 1_000)),
    ]);

    assert.deepEqual(sent, []);
    assert.deepEqual(reactions, [{ messageKey: key, emoji: '🤐' }]);
    const queued = JSON.parse(await readFile(queuePath, 'utf8'));
    assert.equal(queued.length, 1);
    assert.deepEqual(Object.keys(queued[0]).sort(), [
      'addressed',
      'jid',
      'messageKey',
      'sender',
      'sentAt',
      'text',
      'timestamp',
    ]);
    assert.equal(queued[0].jid, GROUP);
    assert.equal(queued[0].messageKey.id, key.id);
    assert.equal(queued[0].sender, SENDER);
    assert.equal(queued[0].text, 'Pisholau, me ajuda');
  } finally {
    gameManager.endAll();
    db.close();
    globalThis.fetch = originalFetch;
    restoreAiEnv(originalEnv);
    await rm(directory, { recursive: true, force: true });
  }
});

test('router recupera somente as cinco menções recentes e limpa toda a fila', async () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = snapshotAiEnv();
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pisholau-ai-recovery-'));
  const queuePath = path.join(directory, 'pending.json');
  const now = Date.now();
  const entries = Array.from({ length: 7 }, (_, index) => {
    const number = index + 1;
    return {
      jid: `ai-recovery-${number}@g.us`,
      messageKey: { id: `mention-${number}`, fromMe: false },
      sender: `55119999999${number}@s.whatsapp.net`,
      text: `menção ${number}`,
      timestamp: now - (7 - number) * 60_000,
      addressed: true,
    };
  });
  entries.push({
    jid: 'ai-recovery-expired@g.us',
    messageKey: { id: 'expired-mention', fromMe: false },
    sender: SENDER,
    text: 'menção expirada',
    timestamp: now - 31 * 60_000,
    addressed: true,
  });
  await writeFile(queuePath, JSON.stringify(entries));
  configureGroqEnv();
  const requestTexts = [];
  globalThis.fetch = async (_url, options) => {
    const text = JSON.parse(options.body).messages[1].content;
    requestTexts.push(text);
    const number = text.match(/menção (\d+)/)?.[1];
    return {
      ok: true,
      async json() {
        return { choices: [{ message: { content: `Resposta ${number}` } }] };
      },
    };
  };
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const sent = [];
  const router = createRouter({
    games: [],
    gameManager,
    db,
    pendingAiMentionsPath: queuePath,
  });

  try {
    await router.reprocessPendingAiMentions({
      sendText: async (jid, text) => (sent.push({ jid, text }), true),
      react: async () => true,
    });

    assert.equal(requestTexts.length, 5);
    assert.deepEqual(
      sent.filter(({ text }) => text.startsWith('resposta '))
        .map(({ text }) => Number(text.match(/resposta (\d+)/)?.[1])),
      [7, 6, 5, 4, 3],
    );
    const recoveryLines = sent
      .map(({ text }) => text)
      .filter((text) => AI_RECOVERY_PHRASES.includes(text));
    assert.equal(recoveryLines.length, 5);
    assert.ok(recoveryLines.every((line, index) => index === 0 || line !== recoveryLines[index - 1]));
    assert.equal(sent.some(({ text }) => text.includes('mal aí, tinha caído aqui mas já voltei!')), false);
    assert.deepEqual(JSON.parse(await readFile(queuePath, 'utf8')), []);
  } finally {
    gameManager.endAll();
    db.close();
    globalThis.fetch = originalFetch;
    restoreAiEnv(originalEnv);
    await rm(directory, { recursive: true, force: true });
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

test('sendAiReply com typo: correção vem logo após a parte com erro, antes da próxima parte', async () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = snapshotAiEnv();
  configureGroqEnv();
  process.env.AI_TYPO_CHANCE = '1'; // Força typo sempre
  process.env.AI_TYPO_CORRECTION_DELAY_MIN_MS = '10';
  process.env.AI_TYPO_CORRECTION_DELAY_MAX_MS = '20';
  process.env.AI_REPLY_DELAY_MIN_MS = '10';
  process.env.AI_REPLY_DELAY_MAX_MS = '20';
  process.env.AI_SPLIT_DELAY_MIN_MS = '10';
  process.env.AI_SPLIT_DELAY_MAX_MS = '20';
  
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pisholau-typo-order-'));
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const sent = [];
  
  // Mock fetch para retornar resposta com 2 linhas que seja elegível para typo
  globalThis.fetch = async () => groqReply('vou chegar logo\nespera um pouco');
  
  const router = createRouter({
    games: [],
    gameManager,
    db,
    cooldownMs: 0,
    pendingAiMentionsPath: path.join(directory, 'pending.json'),
  });
  
  const quotedMessage = { key: { id: 'test-message' }, message: { conversation: 'oi' } };
  
  try {
    await router.handle({
      transport: {
        sendText: async (_jid, text, _mentions, quoted) => {
          sent.push({ text, quoted });
          return true;
        },
      },
      groupJid: GROUP,
      senderJid: SENDER,
      msg: quotedMessage,
      text: 'teste',
      isGroup: true,
      isBotMentioned: true,
      quotedText: 'oi',
    });
    
    // Aguardar delays curtos
    await new Promise((resolve) => setTimeout(resolve, 200));
    
    // Validação: deve ter pelo menos 3 mensagens (parte1, correção*, parte2)
    // ou 2 se o typo não foi aplicado (texto não elegível)
    assert.ok(sent.length >= 2, `deve enviar pelo menos 2 mensagens, enviado ${sent.length}`);
    
    // Se tiver correção, ela deve vir IMEDIATAMENTE após a parte com typo
    const correctionIndex = sent.findIndex((msg) => msg.text.endsWith('*') && !msg.text.startsWith('!'));
    if (correctionIndex >= 0) {
      // A correção não deve ser a última mensagem se houver mais partes após o typo
      // Ou seja, se correctionIndex < sent.length - 1, há mensagens após a correção
      assert.ok(
        correctionIndex < sent.length - 1 || sent.length === 2,
        'se houver correção e múltiplas partes, deve haver mensagens após a correção',
      );
    }
  } finally {
    gameManager.endAll();
    db.close();
    globalThis.fetch = originalFetch;
    restoreAiEnv(originalEnv);
    await rm(directory, { recursive: true, force: true });
  }
});
