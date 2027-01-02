import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDatabase } from '../src/db/database.js';
import { createRouter } from '../src/core/router.js';
import { GameManager } from '../src/core/gameManager.js';
import { generateReply } from '../src/services/ai.js';
import {
  DEFAULT_FREE_GROQ_MODELS,
  DEFAULT_GROQ_MODELS,
  DEFAULT_PAID_GROQ_MODELS,
  resetModelCooldowns,
  resolveProviderCascade,
} from '../src/services/aiProviders.js';
import {
  freeLimitMultiplier,
  getFreeLimits,
  getHourKey,
  getLocalDateKey,
  getVipFriendLimits,
  getVipSettings,
} from '../src/services/vip.js';

const GROUP = 'vip-system@g.us';
const GROUP_2 = 'vip-group-two@g.us';
const OWNER = '5511800000000@s.whatsapp.net';
const GROUP_OWNER = '5511800000001@s.whatsapp.net';
const ALICE = '5511800000002@s.whatsapp.net';
const BOB = '5511800000003@s.whatsapp.net';
const CAROL = '5511800000004@s.whatsapp.net';
const DAVE = '5511800000005@s.whatsapp.net';

const AI_ENV_KEYS = [
  'OWNER_JID',
  'ADAPTION_API_KEY',
  'ADAPTION_BASE_URL',
  'ADAPTION_MODELS',
  'GROQ_API_KEY',
  'GROQ_MODELS',
  'GROQ_MODEL',
  'GROQ_FALLBACK_MODEL',
  'GROQ_FALLBACK_MODEL_2',
  'GROQ_FALLBACK_MODEL_3',
  'AI_MODEL_COOLDOWN_MS',
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_MODEL',
  'DEEPSEEK_INPUT_COST_PER_1M_BRL',
  'DEEPSEEK_OUTPUT_COST_PER_1M_BRL',
  'VIP_PLUS_DAILY_BUDGET_BRL',
  'VIP_GROUP_DAILY_BUDGET_BRL',
  'VIP_GROUP_DEFAULT_DAYS',
  'VIP_FRIEND_DEFAULT_DAYS',
  'VIP_GROUP_DEFAULT_MAX_SLOTS',
  'VIP_GROUP_USER_COOLDOWN_SEC',
  'VIP_GROUP_GROUP_COOLDOWN_SEC',
  'VIP_PLUS_COOLDOWN_SEC',
  'FREE_GROUP_AI_PER_HOUR',
  'FREE_GROUP_AI_PER_DAY',
  'AI_FREE_ALLOWLIST_JIDS',
  'FREE_PRIVATE_AI_PER_HOUR',
  'FREE_PRIVATE_AI_PER_DAY',
  'VIP_FRIEND_AI_PER_HOUR',
  'VIP_FRIEND_AI_PER_DAY',
  'VIP_COOLDOWN_REACTION_THRESHOLD',
  'VIP_COOLDOWN_WARNING_INTERVAL_MS',
  'FREE_LIMIT_WARNING_INTERVAL_MS',
];
const snapshotEnv = () => Object.fromEntries(
  AI_ENV_KEYS.map((key) => [key, process.env[key]]),
);
const restoreEnv = (snapshot) => {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
};
beforeEach(() => resetModelCooldowns());
afterEach(() => resetModelCooldowns());

const resetEnv = () => {
  for (const key of AI_ENV_KEYS) delete process.env[key];
  process.env.OWNER_JID = OWNER;
};
const groqReply = (content, usage = null) => ({
  ok: true,
  async json() {
    return {
      choices: [{ message: { content } }],
      ...(usage ? { usage } : {}),
    };
  },
});
const waitFor = async (condition, timeoutMs = 1_500) => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('condição não foi satisfeita a tempo');
};

async function createHarness({ routerOptions = {}, db = createDatabase(':memory:') } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pisholau-vip-system-'));
  const sent = [];
  const reactions = [];
  const transport = {
    isConnected: () => true,
    sendText: async (jid, text, mentions = []) => {
      sent.push({ jid, text, mentions });
      return true;
    },
    react: async (jid, key, emoji) => {
      reactions.push({ jid, key, emoji });
      return true;
    },
  };
  const gameManager = new GameManager();
  const router = createRouter({
    games: [],
    gameManager,
    db,
    cooldownMs: 0,
    pendingAiMentionsPath: path.join(dir, 'pending.json'),
    autoResponsesPath: path.join(dir, 'auto.json'),
    ...routerOptions,
  });
  const handle = (text, overrides = {}) => router.handle({
    transport,
    groupJid: GROUP,
    senderJid: ALICE,
    senderName: 'Ana',
    text,
    key: { id: `msg-${Math.random()}` },
    msg: { message: { conversation: text } },
    isGroup: true,
    ...overrides,
  });
  return {
    db,
    dir,
    sent,
    reactions,
    router,
    transport,
    handle,
    async cleanup() {
      gameManager.endAll();
      db.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test('migra vip_users legado para tier vip sem DeepSeek e cria tabelas novas', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pisholau-vip-migration-'));
  const dbPath = path.join(dir, 'legacy.db');
  const legacy = new Database(dbPath);
  legacy.exec('CREATE TABLE vip_users (user_jid TEXT PRIMARY KEY, granted_at TEXT)');
  legacy.prepare('INSERT INTO vip_users (user_jid, granted_at) VALUES (?, ?)')
    .run(ALICE, '2025-01-01T00:00:00.000Z');
  legacy.close();

  const db = createDatabase(dbPath);
  try {
    const migrated = db.getVipUser(ALICE);
    assert.equal(migrated.tier, 'vip');
    assert.equal(Number(migrated.daily_budget_brl), 0);
    assert.equal(migrated.expires_at, null);
    assert.equal(db.isVip(ALICE), true);
    assert.equal(db.isVipPlus(ALICE), false);
    assert.deepEqual(db.listVipGroups(), []);
    assert.deepEqual(db.getAiUsage(getLocalDateKey()), []);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('3 modelos Groq gratuitos valem para grátis/VIP e os 2 pagos ficam para VIP+; modo economia reduz limites', async () => {
  const originalFetch = globalThis.fetch;
  const env = snapshotEnv();
  resetEnv();
  process.env.GROQ_API_KEY = 'groq-key';
  process.env.DEEPSEEK_API_KEY = 'deepseek-key';
  process.env.FREE_GROUP_AI_PER_HOUR = '4';
  process.env.FREE_GROUP_AI_PER_DAY = '8';
  process.env.VIP_PLUS_COOLDOWN_SEC = '0';
  const paidModel = DEFAULT_PAID_GROQ_MODELS[0];
  const seenModels = [];
  globalThis.fetch = async (_url, options) => {
    const model = JSON.parse(options.body).model;
    seenModels.push(model);
    return model === paidModel ? groqReply('modelo pago vip') : { ok: false, status: 429 };
  };
  const h = await createHarness();
  try {
    assert.deepEqual(
      resolveProviderCascade({ env: { GROQ_API_KEY: 'g' }, maxGroqModels: 3 }),
      DEFAULT_FREE_GROQ_MODELS.map((model) => ({ provider: 'groq', model })),
    );

    // Grátis: só os 3 modelos gratuitos, nunca o modelo pago nem DeepSeek.
    resetModelCooldowns();
    await h.handle('Pisholau, responde', {
      senderJid: ALICE,
      isBotMentioned: true,
    });
    await waitFor(() => seenModels.length >= DEFAULT_FREE_GROQ_MODELS.length);
    await new Promise(setImmediate);
    assert.deepEqual(seenModels, [...DEFAULT_FREE_GROQ_MODELS]);
    assert.equal(h.sent.some(({ text }) => /modelo pago vip/.test(text)), false);

    // VIP comum também fica restrito aos 3 modelos gratuitos.
    seenModels.length = 0;
    resetModelCooldowns();
    h.db.addVip(BOB, { tier: 'vip' });
    await h.handle('Pisholau, responde', {
      senderJid: BOB,
      isBotMentioned: true,
    });
    await waitFor(() => seenModels.length >= DEFAULT_FREE_GROQ_MODELS.length);
    await new Promise(setImmediate);
    assert.deepEqual(seenModels, [...DEFAULT_FREE_GROQ_MODELS]);

    // Sem queda VIP hoje, limites gratuitos são os normais (4/h e 8/dia).
    const dateKey = getLocalDateKey();
    assert.equal(freeLimitMultiplier(h.db, dateKey), 1);
    assert.deepEqual(
      getFreeLimits(true, getVipSettings({ FREE_GROUP_AI_PER_HOUR: '4', FREE_GROUP_AI_PER_DAY: '8' }), false),
      { hourLimit: 4, dayLimit: 8 },
    );

    // VIP+ pode usar DeepSeek e o fallback com os 4 modelos Groq (3 grátis + 1 pago).
    seenModels.length = 0;
    resetModelCooldowns();
    h.db.addVip(CAROL, { tier: 'vip+', days: 5, dailyBudgetBrl: 0.05 });
    await h.handle('Pisholau, responde', {
      senderJid: CAROL,
      isBotMentioned: true,
    });
    await waitFor(() => h.sent.some(({ text }) => text.includes('modelo pago vip')));
    assert.equal(seenModels[0], 'deepseek-chat');
    assert.ok(seenModels.includes(paidModel));
    assert.deepEqual(seenModels.slice(1), [...DEFAULT_GROQ_MODELS]);

    // Registro de fallback Groq de VIP+ hoje ativa o modo economia e reduz pela metade.
    h.db.recordAiUsage({
      date: dateKey,
      scopeType: 'user',
      scopeId: CAROL,
      provider: 'groq',
      tokensIn: 10,
      tokensOut: 10,
      costBrl: 0,
    });
    assert.equal(freeLimitMultiplier(h.db, dateKey), 0.5);
    assert.deepEqual(
      getFreeLimits(true, getVipSettings({ FREE_GROUP_AI_PER_HOUR: '4', FREE_GROUP_AI_PER_DAY: '8' }), true),
      { hourLimit: 2, dayLimit: 4 },
    );
  } finally {
    await h.cleanup();
    globalThis.fetch = originalFetch;
    restoreEnv(env);
  }
});

test('modo economia bloqueia IA gratuita do grupo no limite reduzido e respeita o cooldown de aviso', async () => {
  const originalFetch = globalThis.fetch;
  const env = snapshotEnv();
  resetEnv();
  process.env.GROQ_API_KEY = 'groq-key';
  process.env.FREE_GROUP_AI_PER_HOUR = '4';
  process.env.FREE_GROUP_AI_PER_DAY = '8';
  process.env.FREE_LIMIT_WARNING_INTERVAL_MS = '0';
  globalThis.fetch = async () => groqReply('ok');
  const h = await createHarness();
  let calls = 0;
  const originalFetchWrapper = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    calls++;
    return originalFetchWrapper(...args);
  };
  try {
    h.db.addVip(DAVE, { tier: 'vip+', days: 5 });
    h.db.recordAiUsage({
      date: getLocalDateKey(),
      scopeType: 'user',
      scopeId: DAVE,
      provider: 'groq',
      tokensIn: 1,
      tokensOut: 1,
      costBrl: 0,
    });
    const senders = [ALICE, BOB];
    for (const [index, sender] of senders.entries()) {
      await h.handle('Pisholau, responde', { senderJid: sender, isBotMentioned: true });
      await waitFor(() => calls >= index + 1 && h.sent.filter(({ text }) => text.includes('ok')).length >= index + 1);
    }
    assert.equal(calls, 2);
    const beforeBlocked = h.sent.length;
    await h.handle('Pisholau, responde', { senderJid: CAROL, isBotMentioned: true });
    await waitFor(() => h.sent.length > beforeBlocked);
    assert.equal(calls, 2);
    const warning = h.sent.at(-1).text;
    assert.match(warning, /limite gratuito de IA/i);
    assert.match(warning, /!vip/);

    const afterWarning = h.sent.length;
    await h.handle('Pisholau, responde', {
      senderJid: '5511800000009@s.whatsapp.net',
      isBotMentioned: true,
    });
    await new Promise(setImmediate);
    assert.equal(h.sent.length, afterWarning, 'não repete o aviso dentro de 15 min');
  } finally {
    await h.cleanup();
    globalThis.fetch = originalFetch;
    restoreEnv(env);
  }
});

test('VIP amigo respeita teto configurável por hora e por dia', async () => {
  const originalFetch = globalThis.fetch;
  const env = snapshotEnv();
  resetEnv();
  process.env.GROQ_API_KEY = 'groq-key';
  process.env.VIP_FRIEND_AI_PER_HOUR = '2';
  process.env.VIP_FRIEND_AI_PER_DAY = '3';
  process.env.FREE_LIMIT_WARNING_INTERVAL_MS = '0';
  let calls = 0;
  const models = [];
  globalThis.fetch = async (_url, options) => {
    calls++;
    models.push(JSON.parse(options.body).model);
    return groqReply(`ok ${calls}`);
  };
  const h = await createHarness();
  try {
    assert.deepEqual(getVipFriendLimits(getVipSettings({}), false), { hourLimit: 15, dayLimit: 40 });
    assert.deepEqual(
      getVipFriendLimits(
        getVipSettings({ VIP_FRIEND_AI_PER_HOUR: '2', VIP_FRIEND_AI_PER_DAY: '3' }),
        true,
      ),
      { hourLimit: 1, dayLimit: 1 },
    );

    h.db.addVip(BOB, { tier: 'vip' });
    for (let index = 1; index <= 2; index++) {
      await h.handle('Pisholau, responde', { senderJid: BOB, isBotMentioned: true });
      await waitFor(() => h.sent.some(({ text }) => text.includes(`ok ${index}`)));
    }
    assert.equal(calls, 2);
    assert.ok(models.every((model) => model === DEFAULT_GROQ_MODELS[0]));

    // Terceira chamada na mesma hora é bloqueada pelo teto de 2/h.
    await h.handle('Pisholau, responde', { senderJid: BOB, isBotMentioned: true });
    assert.equal(calls, 2);
    assert.match(h.sent.at(-1).text, /limite de IA do VIP amigo/i);
    assert.match(h.sent.at(-1).text, /2\/hora e 3\/dia/);

    // Aumentando o limite por hora, a terceira passa e a quarta bate no teto diário.
    process.env.VIP_FRIEND_AI_PER_HOUR = '10';
    await h.handle('Pisholau, responde', { senderJid: BOB, isBotMentioned: true });
    await waitFor(() => h.sent.some(({ text }) => text.includes('ok 3')));
    assert.equal(calls, 3);
    const sentBeforeDailyCap = h.sent.length;
    await h.handle('Pisholau, responde', { senderJid: BOB, isBotMentioned: true });
    assert.equal(calls, 3);
    assert.equal(
      h.sent.length,
      sentBeforeDailyCap,
      'não reenvia o aviso de limite dentro do cooldown de 15 min',
    );
  } finally {
    await h.cleanup();
    globalThis.fetch = originalFetch;
    restoreEnv(env);
  }
});

test('modo economia também reduz o teto do VIP amigo pela metade', async () => {
  const originalFetch = globalThis.fetch;
  const env = snapshotEnv();
  resetEnv();
  process.env.GROQ_API_KEY = 'groq-key';
  process.env.VIP_FRIEND_AI_PER_HOUR = '4';
  process.env.VIP_FRIEND_AI_PER_DAY = '8';
  process.env.FREE_LIMIT_WARNING_INTERVAL_MS = '0';
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return groqReply(`ok ${calls}`);
  };
  const h = await createHarness();
  try {
    h.db.addVip(DAVE, { tier: 'vip+', days: 5 });
    h.db.recordAiUsage({
      date: getLocalDateKey(),
      scopeType: 'user',
      scopeId: DAVE,
      provider: 'groq',
      tokensIn: 1,
      tokensOut: 1,
      costBrl: 0,
    });
    assert.equal(freeLimitMultiplier(h.db, getLocalDateKey()), 0.5);

    h.db.addVip(BOB, { tier: 'vip' });
    for (let index = 1; index <= 2; index++) {
      await h.handle('Pisholau, responde', { senderJid: BOB, isBotMentioned: true });
      await waitFor(() => h.sent.some(({ text }) => text.includes(`ok ${index}`)));
    }
    assert.equal(calls, 2);
    await h.handle('Pisholau, responde', { senderJid: BOB, isBotMentioned: true });
    assert.equal(calls, 2);
    assert.match(h.sent.at(-1).text, /limite de IA do VIP amigo/i);
    assert.match(h.sent.at(-1).text, /2\/hora e 4\/dia/);
  } finally {
    await h.cleanup();
    globalThis.fetch = originalFetch;
    restoreEnv(env);
  }
});

test('VIP amigo mantém o cooldown de 5 segundos', async () => {
  const originalFetch = globalThis.fetch;
  const env = snapshotEnv();
  resetEnv();
  process.env.GROQ_API_KEY = 'groq-key';
  globalThis.fetch = async () => groqReply('resposta vip amigo');
  const h = await createHarness({ routerOptions: { aiTriggerCooldownMs: 5_000 } });
  try {
    h.db.addVip(BOB, { tier: 'vip' });
    await h.handle('Pisholau, responde', { senderJid: BOB, isBotMentioned: true });
    await waitFor(() => h.sent.some(({ text }) => text.includes('resposta vip amigo')));
    const sentBefore = h.sent.length;
    await h.handle('Pisholau, responde de novo', { senderJid: BOB, isBotMentioned: true });
    assert.equal(h.sent.length, sentBefore);
    assert.equal(h.reactions.at(-1).emoji, '🤐');
  } finally {
    await h.cleanup();
    globalThis.fetch = originalFetch;
    restoreEnv(env);
  }
});

test('cooldown VIP reage com 🤐, avisa a cada X reações e respeita trava de 2 minutos', async () => {
  const originalFetch = globalThis.fetch;
  const env = snapshotEnv();
  resetEnv();
  process.env.GROQ_API_KEY = 'groq-key';
  process.env.VIP_COOLDOWN_REACTION_THRESHOLD = '3';
  process.env.VIP_COOLDOWN_WARNING_INTERVAL_MS = '120000';
  process.env.VIP_PLUS_COOLDOWN_SEC = '3';
  globalThis.fetch = async () => groqReply('resposta vip');
  const h = await createHarness();
  try {
    h.db.upsertVipGroup({ groupJid: GROUP, ownerJid: GROUP_OWNER, days: 10 });
    h.db.addVipSlot(GROUP, ALICE, { grantedBy: GROUP_OWNER });
    await h.handle('Pisholau, responde', { senderJid: ALICE, isBotMentioned: true });
    await waitFor(() => h.sent.some(({ text }) => text.includes('resposta vip')));
    const repliesBefore = h.sent.length;

    for (let index = 0; index < 3; index++) {
      await h.handle('Pisholau, denovo', { senderJid: ALICE, isBotMentioned: true });
    }
    assert.equal(h.reactions.length, 3);
    assert.ok(h.reactions.every(({ emoji }) => emoji === '🤐'));
    const warnings = h.sent
      .slice(repliesBefore)
      .filter(({ text }) => /muita demanda agora/i.test(text));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0].text, /Respira um pouquinho/);

    // Mais 3 reações dentro de 2 minutos: reage, mas não manda outro aviso.
    for (let index = 0; index < 3; index++) {
      await h.handle('Pisholau, denovo', { senderJid: ALICE, isBotMentioned: true });
    }
    assert.equal(h.reactions.length, 6);
    assert.equal(
      h.sent.slice(repliesBefore).filter(({ text }) => /muita demanda agora/i.test(text)).length,
      1,
    );

    // Cooldown do VIP+ no privado (3s) também reage em vez de mandar texto.
    h.db.addVip(BOB, { tier: 'vip+', days: 5 });
    await h.handle('oi', {
      senderJid: BOB,
      groupJid: BOB,
      isGroup: false,
      isBotMentioned: false,
    });
    await waitFor(() => h.sent.some(({ jid, text }) => jid === BOB && text.includes('resposta vip')));
    const reactionsBefore = h.reactions.length;
    const sentBefore = h.sent.length;
    await h.handle('oi de novo', {
      senderJid: BOB,
      groupJid: BOB,
      isGroup: false,
      isBotMentioned: false,
    });
    assert.equal(h.reactions.length, reactionsBefore + 1);
    assert.equal(h.reactions.at(-1).emoji, '🤐');
    assert.equal(h.sent.length, sentBefore);
  } finally {
    await h.cleanup();
    globalThis.fetch = originalFetch;
    restoreEnv(env);
  }
});

test('cota diária em BRL capa DeepSeek, cai para Groq e contabiliza centavos em !vip status/!gastos', async () => {
  const originalFetch = globalThis.fetch;
  const env = snapshotEnv();
  resetEnv();
  process.env.GROQ_API_KEY = 'groq-key';
  process.env.DEEPSEEK_API_KEY = 'deepseek-key';
  process.env.DEEPSEEK_INPUT_COST_PER_1M_BRL = '90000';
  process.env.DEEPSEEK_OUTPUT_COST_PER_1M_BRL = '0';
  process.env.VIP_PLUS_COOLDOWN_SEC = '0';
  const requests = [];
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push({ url, model: body.model });
    if (url.includes('api.deepseek.com')) {
      return groqReply('resposta deepseek', { prompt_tokens: 1, completion_tokens: 0 });
    }
    return groqReply('resposta fallback groq');
  };
  const h = await createHarness();
  try {
    h.db.addVip(ALICE, { tier: 'vip+', days: 5, dailyBudgetBrl: 0.05 });
    await h.handle('oi', {
      senderJid: ALICE,
      groupJid: ALICE,
      isGroup: false,
      isBotMentioned: false,
    });
    await waitFor(() => h.sent.some(({ text }) => text.includes('resposta deepseek')));
    assert.equal(requests.length, 1);
    assert.match(requests[0].url, /api\.deepseek\.com/);
    const dateKey = getLocalDateKey();
    assert.ok(
      Math.abs(h.db.getAiUsageCost(dateKey, 'user', ALICE) - 0.09) < 1e-9,
      'custo de 1 token de entrada a R$ 90.000/1M deve ser R$ 0,09',
    );

    await h.handle('!vip status', {
      senderJid: ALICE,
      groupJid: ALICE,
      isGroup: false,
    });
    const status = h.sent.at(-1).text;
    assert.match(status, /Fallback Groq/);
    assert.match(status, /R\$ 0,09 \/ R\$ 0,05/);

    await h.handle('oi de novo', {
      senderJid: ALICE,
      groupJid: ALICE,
      isGroup: false,
      isBotMentioned: false,
    });
    await waitFor(() => h.sent.some(({ text }) => text.includes('resposta fallback groq')));
    assert.equal(requests.filter(({ url }) => url.includes('api.deepseek.com')).length, 1);
    assert.equal(requests.at(-1).url.includes('api.groq.com'), true);

    await h.handle('!gastos', {
      senderJid: ALICE,
      groupJid: ALICE,
      isGroup: false,
    });
    const gastos = h.sent.at(-1).text;
    assert.match(gastos, /R\$ 0,09 \/ R\$ 0,05/);
    assert.match(gastos, /cota atingida|Fallback Groq/i);

    // Erro do DeepSeek também cai para Groq e registra o fallback do dia.
    h.db.addVip(BOB, { tier: 'vip+', days: 5, dailyBudgetBrl: 0.05 });
    globalThis.fetch = async (url) => {
      requests.push({ url });
      if (url.includes('api.deepseek.com')) return { ok: false, status: 503 };
      return groqReply('groq apos erro');
    };
    await h.handle('oi', {
      senderJid: BOB,
      groupJid: BOB,
      isGroup: false,
      isBotMentioned: false,
    });
    await waitFor(() => h.sent.some(({ text }) => text.includes('groq apos erro')));
    assert.ok(requests.some(({ url }) => url.includes('api.deepseek.com')));
    assert.ok(
      h.db.getAiUsage(dateKey).some((row) =>
        row.scope_type === 'user' && row.scope_id === BOB && row.provider === 'groq'),
    );
  } finally {
    await h.cleanup();
    globalThis.fetch = originalFetch;
    restoreEnv(env);
  }
});

test('listas numeradas, cadastro por JID, remoção por índice e cooldown remoto funcionam', async () => {
  const env = snapshotEnv();
  resetEnv();
  const h = await createHarness();
  try {
    // Cadastro direto por JID (sem menção), com dias e cota.
    await h.handle(`!darvip ${ALICE} 10`, { senderJid: OWNER });
    await h.handle(`!darvipplus ${BOB} 10 0.07`, { senderJid: OWNER });
    assert.equal(h.db.isVip(ALICE), true);
    assert.equal(h.db.getVipTier(ALICE), 'vip');
    assert.equal(h.db.isVipPlus(BOB), true);
    assert.equal(Number(h.db.getVipUser(BOB).daily_budget_brl), 0.07);

    await h.handle('!vip lista', { senderJid: OWNER });
    assert.match(h.sent.at(-1).text, /1\. .*5511800000002/);
    await h.handle('!vip+ lista', { senderJid: OWNER });
    assert.match(h.sent.at(-1).text, /R\$ 0,07\/dia/);
    assert.match(h.sent.at(-1).text, /5511800000003/);

    await h.handle('!removervip 1', { senderJid: OWNER });
    assert.equal(h.db.isVip(ALICE), false);
    await h.handle('!removervipplus 1', { senderJid: OWNER });
    assert.equal(h.db.isVipPlus(BOB), false);

    // Criar VIP Grupo por JID (responsável e group_jid diretos), com 3 slots.
    await h.handle(`!vipgrupo ${GROUP_OWNER} ${GROUP_2} 15 3`, { senderJid: OWNER });
    const group = h.db.getVipGroup(GROUP_2);
    assert.equal(group.owner_jid, GROUP_OWNER);
    assert.equal(group.max_slots, 3);
    assert.equal(group.slots.length, 1);
    assert.equal(group.slots[0].is_owner, true);

    // Dono do grupo adiciona slot por JID e vê o progresso 2/3.
    await h.handle(`!darvip ${ALICE}`, { groupJid: GROUP_2, senderJid: GROUP_OWNER });
    assert.match(h.sent.at(-1).text, /VIP Grupo ativado.*2\/3/);
    assert.equal(h.db.getVipSlotMembership(GROUP_2, ALICE) != null, true);
    await h.handle(`!darvip ${ALICE}`, { groupJid: GROUP_2, senderJid: GROUP_OWNER });
    assert.match(h.sent.at(-1).text, /já está nos slots.*2\/3/);

    await h.handle(`!darvip ${BOB}`, { groupJid: GROUP_2, senderJid: GROUP_OWNER });
    await h.handle(`!darvip ${CAROL}`, { groupJid: GROUP_2, senderJid: GROUP_OWNER });
    assert.match(h.sent.at(-1).text, /Limite de slots.*atingido.*3\/3/);
    // Dono do bot tem slots ilimitados.
    await h.handle(`!darvip ${CAROL}`, { groupJid: GROUP_2, senderJid: OWNER });
    assert.equal(h.db.getVipSlotMembership(GROUP_2, CAROL) != null, true);
    assert.match(h.sent.at(-1).text, /VIP Grupo ativado.*4\/3/);

    await h.handle('!listavipgrupo', { senderJid: OWNER });
    const listGroups = h.sent.at(-1).text;
    assert.match(listGroups, new RegExp(GROUP_2.replace('.', '\\.')));
    assert.match(listGroups, /Dono: @5511800000001/);
    assert.match(listGroups, /Cooldowns: 5s\/usuário \+ 2s\/grupo/);
    assert.match(listGroups, /1\. @5511800000001/);

    await h.handle('!vip cooldown 1 4 3', { senderJid: OWNER });
    const updated = h.db.getVipGroup(GROUP_2);
    assert.equal(updated.user_cooldown_sec, 4);
    assert.equal(updated.group_cooldown_sec, 3);
    assert.match(h.sent.at(-1).text, /4s.*usuário.*3s.*grupo/);

    // Remoção de slot por índice (slot 2 = primeiro membro adicionado).
    await h.handle('!removervipgrupo 1 2', { senderJid: OWNER });
    assert.equal(h.db.getVipSlotMembership(GROUP_2, ALICE), null);
    await h.handle('!removervipgrupo 1', { senderJid: OWNER });
    assert.equal(h.db.getVipGroup(GROUP_2), null);
  } finally {
    await h.cleanup();
    restoreEnv(env);
  }
});

test('aviso de limite gratuito fica 15 min em silêncio por grupo, reenvia depois e isola grupos', async () => {
  const originalFetch = globalThis.fetch;
  const originalDateNow = Date.now;
  const env = snapshotEnv();
  resetEnv();
  process.env.GROQ_API_KEY = 'groq-key';
  process.env.FREE_GROUP_AI_PER_HOUR = '1';
  process.env.FREE_GROUP_AI_PER_DAY = '5';
  process.env.FREE_LIMIT_WARNING_INTERVAL_MS = '0';
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return groqReply(`ok ${calls}`);
  };
  const h = await createHarness();
  const baseTime = new Date(2026, 0, 10, 12, 0, 0).getTime();
  let now = baseTime;
  Date.now = () => now;
  const realWaitFor = async (condition, timeoutMs = 1_500) => {
    const started = performance.now();
    while (!condition()) {
      if (performance.now() - started > timeoutMs) assert.fail('condição não foi satisfeita a tempo');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  try {
    await h.handle('Pisholau, responde', { senderJid: ALICE, isBotMentioned: true });
    await realWaitFor(() => h.sent.some(({ text }) => text.includes('ok 1')));

    // Exaure a cota de 1/h do grupo e recebe o primeiro aviso.
    await h.handle('Pisholau, responde', { senderJid: BOB, isBotMentioned: true });
    const groupWarnings = () => h.sent.filter(({ jid, text }) =>
      jid === GROUP && /limite gratuito de IA deste grupo/i.test(text));
    assert.equal(groupWarnings().length, 1);

    // Dentro de 15 min não reenvia texto; reage com 🤐.
    const sentBeforeSuppressed = h.sent.length;
    const reactionsBeforeSuppressed = h.reactions.length;
    now = baseTime + 14 * 60_000;
    await h.handle('Pisholau, responde', { senderJid: CAROL, isBotMentioned: true });
    assert.equal(h.sent.length, sentBeforeSuppressed);
    assert.equal(h.reactions.length, reactionsBeforeSuppressed + 1);
    assert.equal(h.reactions.at(-1).emoji, '🤐');

    // Outro grupo tem cooldown de aviso independente.
    await h.handle('Pisholau, responde', {
      groupJid: GROUP_2,
      senderJid: ALICE,
      isBotMentioned: true,
    });
    await realWaitFor(() => h.sent.some(({ jid, text }) => jid === GROUP_2 && text.includes('ok 2')));
    await h.handle('Pisholau, responde', {
      groupJid: GROUP_2,
      senderJid: BOB,
      isBotMentioned: true,
    });
    assert.equal(
      h.sent.filter(({ jid, text }) => jid === GROUP_2 && /limite gratuito de IA deste grupo/i.test(text)).length,
      1,
    );

    // Após 15 min o aviso é reenviado e o timer reinicia.
    now = baseTime + 15 * 60_000 + 1;
    await h.handle('Pisholau, responde', { senderJid: DAVE, isBotMentioned: true });
    assert.equal(groupWarnings().length, 2);

    const sentAfterResend = h.sent.length;
    now += 14 * 60_000;
    await h.handle('Pisholau, responde', { senderJid: CAROL, isBotMentioned: true });
    assert.equal(h.sent.length, sentAfterResend, 'timer reiniciou após o reenvio');
    assert.equal(calls, 2, 'bloqueios por cota não chamam a IA');
  } finally {
    Date.now = originalDateNow;
    await h.cleanup();
    globalThis.fetch = originalFetch;
    restoreEnv(env);
  }
});

test('falhas da IA (429, timeout, 🤐, 503) não consomem a cota gratuita por hora/dia', async () => {
  const originalFetch = globalThis.fetch;
  const env = snapshotEnv();
  resetEnv();
  process.env.GROQ_API_KEY = 'groq-key';
  process.env.FREE_GROUP_AI_PER_HOUR = '2';
  process.env.FREE_GROUP_AI_PER_DAY = '2';
  process.env.FREE_LIMIT_WARNING_INTERVAL_MS = '0';
  let mode = '429';
  let calls = 0;
  const successCalls = () => calls;
  globalThis.fetch = async () => {
    calls++;
    if (mode === '429') return { ok: false, status: 429 };
    if (mode === '503') return { ok: false, status: 503 };
    if (mode === 'timeout') {
      throw new DOMException('The operation was aborted', 'TimeoutError');
    }
    if (mode === 'emoji') return groqReply('🤐');
    return groqReply(`ok ${calls}`);
  };
  const h = await createHarness();
  const usage = () => h.db.getFreeAiUsage({
    date: getLocalDateKey(),
    hourKey: getHourKey(),
    scopeType: 'group',
    scopeId: GROUP,
  });
  try {
    const expectFailure = async (nextMode, sender, expectedCallsDelta = 0) => {
      mode = nextMode;
      resetModelCooldowns();
      const reactionsBefore = h.reactions.length;
      const callsBefore = calls;
      await h.handle('Pisholau, responde', { senderJid: sender, isBotMentioned: true });
      if (expectedCallsDelta > 0) {
        await waitFor(() => h.reactions.length > reactionsBefore);
        assert.equal(calls - callsBefore, expectedCallsDelta);
      } else {
        await waitFor(() => h.reactions.length > reactionsBefore);
      }
      assert.deepEqual(usage(), { hour: 0, day: 0 });
    };

    await expectFailure('429', ALICE, 3);
    await expectFailure('timeout', BOB, 3);
    await expectFailure('emoji', CAROL, 3);

    // Duas respostas válidas consomem exatamente 2/h e 2/dia.
    mode = 'success';
    const callsBeforeSuccess = calls;
    await h.handle('Pisholau, responde', { senderJid: ALICE, isBotMentioned: true });
    await waitFor(() => h.sent.some(({ text }) => text.includes(`ok ${callsBeforeSuccess + 1}`)));
    assert.deepEqual(usage(), { hour: 1, day: 1 });

    // Falha posterior não consome nem bloqueia.
    mode = '503';
    const reactionsBefore = h.reactions.length;
    const callsBefore503 = calls;
    await h.handle('Pisholau, responde', { senderJid: BOB, isBotMentioned: true });
    await waitFor(() => h.reactions.length > reactionsBefore);
    assert.equal(calls - callsBefore503, 3);
    assert.deepEqual(usage(), { hour: 1, day: 1 });

    mode = 'success';
    const callsBeforeSecondSuccess = calls;
    await h.handle('Pisholau, responde', { senderJid: CAROL, isBotMentioned: true });
    await waitFor(() => h.sent.some(({ text }) => text.includes(`ok ${callsBeforeSecondSuccess + 1}`)));
    assert.deepEqual(usage(), { hour: 2, day: 2 });

    // Cota atingida: bloqueia e avisa, sem chamar a IA.
    const sentBeforeBlocked = h.sent.length;
    const callsBeforeBlocked = calls;
    await h.handle('Pisholau, responde', { senderJid: DAVE, isBotMentioned: true });
    assert.equal(calls, callsBeforeBlocked);
    assert.equal(h.sent.length, sentBeforeBlocked + 1);
    assert.match(h.sent.at(-1).text, /limite gratuito de IA deste grupo/i);
    assert.deepEqual(usage(), { hour: 2, day: 2 });
    assert.equal(successCalls(), calls);
  } finally {
    await h.cleanup();
    globalThis.fetch = originalFetch;
    restoreEnv(env);
  }
});

test('help e botKnowledge listam os comandos VIP reais', async () => {
  const env = snapshotEnv();
  resetEnv();
  const h = await createHarness();
  try {
    await h.handle('!ajuda', { senderJid: OWNER });
    const ownerHelp = h.sent.at(-1).text;
    for (const command of [
      '!vip status',
      '!vipgrupo',
      '!darvip',
      '!darvipplus',
      '!listavip',
      '!listavipplus',
      '!listavipgrupo',
      '!removervip',
      '!removervipplus',
      '!removervipgrupo',
      '!vip cooldown',
      '!gastos',
    ]) {
      assert.ok(ownerHelp.includes(command), `faltou ${command}`);
    }
    assert.doesNotMatch(ownerHelp, /darvipamigo/);
    await h.handle('!ajuda', { senderJid: ALICE });
    const userHelp = h.sent.at(-1).text;
    assert.match(userHelp, /!vip status/);
    assert.match(userHelp, /!gastos/);
    assert.doesNotMatch(userHelp, /!darvip|!remvip|!vipgrupo/);

    // A IA recebe a lista real contendo os comandos VIP públicos.
    let prompt = '';
    const originalFetch = globalThis.fetch;
    process.env.GROQ_API_KEY = 'groq-key';
    globalThis.fetch = async (_url, options) => {
      prompt = JSON.parse(options.body).messages[0].content;
      return groqReply('lista ok');
    };
    try {
      await h.handle('Pisholau, quais comandos tem?', {
        senderJid: BOB,
        isBotMentioned: true,
      });
      await waitFor(() => h.sent.some(({ text }) => text.includes('lista ok')));
      assert.match(prompt, /!vip status/);
      assert.match(prompt, /!gastos/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  } finally {
    await h.cleanup();
    restoreEnv(env);
  }
});
