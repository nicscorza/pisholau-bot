import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDatabase } from '../src/db/database.js';
import { GameManager } from '../src/core/gameManager.js';
import { createRouter, parseAliasStatements } from '../src/core/router.js';

const GROUP = 'alias-group@g.us';
const OWNER = '5511999990000@s.whatsapp.net';
const PONTO = '5511999990001@s.whatsapp.net';
const OUTRO_PONTO = '5511999990002@s.whatsapp.net';
let senderSeq = 0;

const originalFetch = globalThis.fetch;
const originalEnv = {
  ADAPTION_API_KEY: process.env.ADAPTION_API_KEY,
  ADAPTION_BASE_URL: process.env.ADAPTION_BASE_URL,
  ADAPTION_MODELS: process.env.ADAPTION_MODELS,
  GROQ_API_KEY: process.env.GROQ_API_KEY,
  GROQ_MODELS: process.env.GROQ_MODELS,
  GROQ_MODEL: process.env.GROQ_MODEL,
  GROQ_FALLBACK_MODEL: process.env.GROQ_FALLBACK_MODEL,
  GROQ_FALLBACK_MODEL_2: process.env.GROQ_FALLBACK_MODEL_2,
  DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
  DEEPSEEK_MODEL: process.env.DEEPSEEK_MODEL,
  OWNER_JID: process.env.OWNER_JID,
  OWNER_NAME: process.env.OWNER_NAME,
};

test.after(() => {
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function createHarness(participants, replyText = 'beleza') {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pisholau-aliases-'));
  const senderJid = `5511988${String(++senderSeq).padStart(6, '0')}@s.whatsapp.net`;
  const allParticipants = [...participants, { id: senderJid, notify: 'Ana' }];
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const sent = [];
  const prompts = [];
  process.env.GROQ_API_KEY = 'test-key';
  delete process.env.GROQ_MODELS;
  delete process.env.GROQ_MODEL;
  delete process.env.GROQ_FALLBACK_MODEL;
  delete process.env.GROQ_FALLBACK_MODEL_2;
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_MODEL;
  delete process.env.ADAPTION_API_KEY;
  delete process.env.ADAPTION_BASE_URL;
  delete process.env.ADAPTION_MODELS;
  globalThis.fetch = async (_url, options) => {
    prompts.push(JSON.parse(options.body).messages[0].content);
    return {
      ok: true,
      async json() {
        return { choices: [{ message: { content: replyText } }] };
      },
    };
  };
  const transport = {
    isConnected: () => true,
    async sendText(jid, text, mentions = [], quoted = null) {
      sent.push({ jid, text, mentions, quoted });
      return true;
    },
    async getGroupMetadata() {
      return { subject: 'Grupo Teste', participants: allParticipants };
    },
    async getProfilePictureUrl() {
      return null;
    },
    react: async () => true,
  };
  const router = createRouter({
    games: [],
    gameManager,
    db,
    cooldownMs: 0,
    xpCooldownMs: 0,
    pendingAiMentionsPath: path.join(dir, 'pending.json'),
    autoResponsesPath: path.join(dir, 'auto.json'),
  });
  let seq = 0;
  const handle = (text, overrides = {}) => router.handle({
    transport,
    groupJid: GROUP,
    senderJid,
    senderName: 'Ana',
    text,
    key: { id: `alias-${++seq}` },
    msg: { message: { conversation: text } },
    isGroup: true,
    ...overrides,
  });
  const waitForSent = async (count) => {
    const deadline = Date.now() + 2_000;
    while (sent.length < count) {
      if (Date.now() > deadline) throw new Error('timeout aguardando resposta da IA');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  return {
    db,
    gameManager,
    sent,
    prompts,
    handle,
    senderJid,
    waitForSent,
    async cleanup() {
      gameManager.endAll();
      db.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test('parseAliasStatements reconhece frases de apelido e nome próprio', () => {
  assert.deepEqual(parseAliasStatements('o ponto se chama Renata'), [
    { kind: 'reference', reference: 'ponto', alias: 'Renata' },
  ]);
  assert.deepEqual(parseAliasStatements('meu nome é Ana'), [
    { kind: 'self', alias: 'Ana' },
  ]);
});

test('aprende apelido único por JID e injeta nomes conhecidos no contexto da IA', async () => {
  process.env.OWNER_JID = OWNER;
  process.env.OWNER_NAME = 'NomeQueNaoDeveSerUsado';
  const t = await createHarness([
    { id: PONTO, notify: '.' },
    { id: OWNER, notify: 'Dono' },
  ]);
  try {
    await t.handle('o ponto se chama Renata');
    assert.equal(t.db.getUserAlias(PONTO), 'Renata');

    await t.handle('Pisholau, quem é o ponto?', {
      senderJid: t.senderJid,
      senderName: 'Ana',
      isBotMentioned: true,
    });
    await t.waitForSent(1);
    const prompt = t.prompts[0];
    assert.match(prompt, /\[membros reais deste grupo\]/);
    assert.match(prompt, /Renata/);
    assert.match(prompt, /chame cada pessoa pelo nome\/apelido correto/);
    assert.match(prompt, new RegExp(PONTO.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(prompt, /nunca elogie nem marque o dono automaticamente/);
    assert.doesNotMatch(prompt, /NomeQueNaoDeveSerUsado/);
    // Sem @número na resposta, ninguém é marcado por padrão.
    assert.deepEqual(t.sent[0].mentions, []);
  } finally {
    await t.cleanup();
  }
});

test('não aprende apelido quando existem dois homônimos "." no grupo', async () => {
  process.env.OWNER_JID = OWNER;
  const t = await createHarness([
    { id: PONTO, notify: '.' },
    { id: OUTRO_PONTO, notify: '.' },
  ]);
  try {
    await t.handle('o ponto se chama Renata');
    assert.equal(t.db.getUserAlias(PONTO), null);
    assert.equal(t.db.getUserAlias(OUTRO_PONTO), null);

    await t.handle('Pisholau, quem é o ponto?', {
      senderJid: t.senderJid,
      senderName: 'Ana',
      isBotMentioned: true,
    });
    await t.waitForSent(1);
    const prompt = t.prompts[0];
    assert.equal((prompt.match(/id: 551199999000[12]@s\.whatsapp\.net/g) ?? []).length, 2);
    assert.match(prompt, /use sempre o id\/jid \(nunca o nome\) para diferenciar membros/);
  } finally {
    await t.cleanup();
  }
});

test('aprendizagem por menção funciona mesmo com referência ambígua e resolve nome do dono pelo JID', async () => {
  process.env.OWNER_JID = OWNER;
  const t = await createHarness([
    { id: OWNER, notify: 'Dono' },
  ]);
  try {
    await t.handle('Pisholau, esta pessoa se chama Renata', {
      senderJid: t.senderJid,
      senderName: 'Ana',
      mentionedJids: [OWNER],
      isBotMentioned: true,
    });
    await t.waitForSent(1);
    assert.equal(t.db.getUserAlias(OWNER), 'Renata');

    await t.handle('fala meu dono', {
      senderJid: OWNER,
      senderName: '.',
      isBotMentioned: true,
    });
    await t.waitForSent(2);
    const ownerPrompt = t.prompts[1];
    assert.match(ownerPrompt, new RegExp(`seu criador e dono é o Renata \\(id: ${OWNER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`));
    assert.match(ownerPrompt, /falando com o seu criador Renata/);
  } finally {
    await t.cleanup();
  }
});

test('lista real de comandos no prompt e proibição explícita de inventar comandos', async () => {
  process.env.OWNER_JID = OWNER;
  const t = await createHarness([]);
  try {
    await t.handle('Pisholau, quais comandos existem?', {
      senderJid: t.senderJid,
      senderName: 'Ana',
      isBotMentioned: true,
    });
    await t.waitForSent(1);
    const prompt = t.prompts[0];
    assert.match(prompt, /NUNCA invente comandos/);
    assert.match(prompt, /diga honestamente que ele não existe/);
    assert.match(prompt, /comandos reais que existem/);
    assert.match(prompt, /!gartic/);
    assert.match(prompt, /!utilitarios/);
    assert.doesNotMatch(prompt, /!jogosutilitarios/);
  } finally {
    await t.cleanup();
  }
});

test('menções da IA incluem só o JID realmente citado na resposta e nunca sorteiam o remetente', async () => {
  process.env.OWNER_JID = OWNER;
  const t = await createHarness(
    [{ id: PONTO, notify: 'Renata' }],
    `fala @${PONTO.split('@')[0]} tudo bem`,
  );
  try {
    await t.handle('Pisholau, manda um oi', {
      senderJid: t.senderJid,
      senderName: 'Ana',
      isBotMentioned: true,
    });
    await t.waitForSent(1);
    assert.ok(t.sent[0].mentions.includes(PONTO));
    assert.equal(t.sent[0].mentions.includes(t.senderJid), false);
    assert.equal(t.sent[0].mentions.length, 1);
  } finally {
    await t.cleanup();
  }
});
