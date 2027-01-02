import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRouter, mentionsBotName } from '../src/core/router.js';
import { GameManager } from '../src/core/gameManager.js';
import { createDatabase } from '../src/db/database.js';
import { generateReply } from '../src/services/ai.js';

const originalEnv = Object.fromEntries(
  [
    'ADAPTION_API_KEY',
    'ADAPTION_BASE_URL',
    'ADAPTION_MODELS',
    'GROQ_API_KEY',
    'GROQ_MODELS',
    'GROQ_MODEL',
    'GROQ_FALLBACK_MODEL',
    'GROQ_FALLBACK_MODEL_2',
    'DEEPSEEK_API_KEY',
    'DEEPSEEK_MODEL',
    'OWNER_NAME',
  ].map((key) => [key, process.env[key]]),
);
const clearAiEnv = () => {
  for (const key of [
    'ADAPTION_API_KEY',
    'ADAPTION_BASE_URL',
    'ADAPTION_MODELS',
    'GROQ_API_KEY',
    'GROQ_MODELS',
    'GROQ_MODEL',
    'GROQ_FALLBACK_MODEL',
    'GROQ_FALLBACK_MODEL_2',
    'DEEPSEEK_API_KEY',
    'DEEPSEEK_MODEL',
  ]) delete process.env[key];
};
const originalFetch = globalThis.fetch;

test.after(() => {
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const waitFor = async (condition, timeoutMs = 1_000) => {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('timeout esperando condição');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

test('gatilho de palavra reconhece pisholau e bot com fronteira de palavra', () => {
  assert.equal(mentionsBotName('Pisholau, vem aqui'), true);
  assert.equal(mentionsBotName('o BOT sabe disso'), true);
  assert.equal(mentionsBotName('isso é um chatbot'), false);
  assert.equal(mentionsBotName('pisholauzinho'), false);
  assert.equal(mentionsBotName('robô'), false);
});

test('IA sempre sabe o criador e reconhece quando fala com o dono', async () => {
  clearAiEnv();
  process.env.GROQ_API_KEY = 'test-key';
  const systems = [];
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    systems.push(body.messages[0].content);
    return {
      ok: true,
      async json() {
        return { choices: [{ message: { content: 'salve, chefe' } }] };
      },
    };
  };

  await generateReply({
    text: 'oi',
    userId: 'owner-check-1',
    chatId: 'owner-check-chat',
    skipCooldown: true,
    isOwner: true,
    ownerName: 'Nícolas',
  });
  assert.match(systems[0], /seu criador e dono é o Nícolas/);
  assert.match(systems[0], /falando com o seu criador Nícolas/);
  assert.match(systems[0], /você é o pisholau, um jovem brasileiro de 16 anos/);

  await generateReply({
    text: 'oi',
    userId: 'owner-check-2',
    chatId: 'owner-check-chat',
    skipCooldown: true,
    ownerName: 'Nícolas',
  });
  assert.match(systems[1], /seu criador e dono é o Nícolas/);
  assert.doesNotMatch(systems[1], /falando com o seu criador/);
});

test('grupo aciona IA por pisholau/bot com contexto, sem conflitar com prefixo, jogo ou fromMe', async () => {
  clearAiEnv();
  process.env.GROQ_API_KEY = 'test-key';
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pisholau-keyword-ai-'));
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const sent = [];
  const prompts = [];
  globalThis.fetch = async (_url, options) => {
    prompts.push(JSON.parse(options.body).messages[1].content);
    return {
      ok: true,
      async json() {
        return { choices: [{ message: { content: 'resposta da ia' } }] };
      },
    };
  };
  const router = createRouter({
    games: [],
    gameManager,
    db,
    cooldownMs: 0,
    pendingAiMentionsPath: path.join(directory, 'pending.json'),
    autoResponsesPath: path.join(directory, 'auto.json'),
  });
  const group = 'keyword-trigger@g.us';
  const transport = {
    isConnected: () => true,
    sendText: async (_jid, text, _mentions, quoted) => (sent.push({ text, quoted }), true),
  };
  let id = 0;
  const send = (text, overrides = {}) => router.handle({
    transport,
    groupJid: group,
    senderJid: '5511999999999@s.whatsapp.net',
    senderName: 'Ana',
    text,
    key: { id: `keyword-${++id}` },
    msg: { key: { id: `keyword-${id}` } },
    isGroup: true,
    ...overrides,
  });

  try {
    await send('ontem o jogo foi incrível', { senderName: 'Bia', senderJid: '5511888888888@s.whatsapp.net' });
    const firstMessage = { key: { id: 'keyword-current' } };
    await send('Pisholau, o que achou?', { msg: firstMessage });
    await waitFor(() => sent.length === 1);
    assert.equal(sent[0].quoted, firstMessage);
    assert.match(sent[0].text, /resposta da ia/);
    assert.match(prompts[0], /Bia: ontem o jogo foi incrível/);

    const callsBefore = prompts.length;
    await send('isso parece um chatbot', { msg: { key: { id: 'keyword-chatbot' } } });
    await send('!ajuda', { isBotMentioned: true });
    await send('bot', { fromMe: true });
    await new Promise(setImmediate);
    assert.equal(prompts.length, callsBefore);

    await send('e aí, bot, tudo certo?', { msg: { key: { id: 'keyword-bot' } } });
    await waitFor(() => prompts.length === callsBefore + 1);
    assert.match(prompts.at(-1), /mensagem atual de ana: e aí, bot, tudo certo\?/i);

    const countWithGame = prompts.length;
    gameManager.create(group, 'termo');
    await send('bot', { senderJid: '5511777777777@s.whatsapp.net' });
    await new Promise(setImmediate);
    assert.equal(prompts.length, countWithGame);
  } finally {
    gameManager.endAll();
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
