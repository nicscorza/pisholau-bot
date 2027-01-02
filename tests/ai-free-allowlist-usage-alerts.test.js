import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDatabase } from '../src/db/database.js';
import { createRouter } from '../src/core/router.js';
import { GameManager } from '../src/core/gameManager.js';
import {
  DEFAULT_FREE_GROQ_MODELS,
  resetModelCooldowns,
} from '../src/services/aiProviders.js';
import {
  getFreeLimits,
  getVipSettings,
  isFreeAiAllowlistBlocked,
} from '../src/services/vip.js';
import { resolveAiUsageAlertPercents } from '../src/services/aiUsageAlerts.js';

const GROUP = '120363000000000001@g.us';
const GROUP_2 = '120363000000000002@g.us';
const LOGS = '120363000000000099@g.us';
const OWNER = '5511900000000@s.whatsapp.net';
const GROUP_OWNER = '5511900000001@s.whatsapp.net';
const ALICE = '5511900000002@s.whatsapp.net';
const BOB = '5511900000003@s.whatsapp.net';
const CAROL = '5511900000004@s.whatsapp.net';
const DAVE = '5511900000005@s.whatsapp.net';

const ENV_KEYS = [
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
  'DEEPSEEK_API_KEY',
  'AI_MODEL_COOLDOWN_MS',
  'AI_FREE_ALLOWLIST_JIDS',
  'FREE_GROUP_AI_PER_HOUR',
  'FREE_GROUP_AI_PER_DAY',
  'FREE_PRIVATE_AI_PER_HOUR',
  'FREE_PRIVATE_AI_PER_DAY',
  'FREE_LIMIT_WARNING_INTERVAL_MS',
  'VIP_GROUP_USER_COOLDOWN_SEC',
  'VIP_GROUP_GROUP_COOLDOWN_SEC',
  'VIP_PLUS_COOLDOWN_SEC',
  'AI_USAGE_ALERT_PERCENT',
  'AI_MODEL_HOURLY_REQUEST_LIMIT',
  'AI_MODEL_DAILY_REQUEST_LIMIT',
  'AI_MODEL_HOURLY_TOKEN_LIMIT',
  'AI_MODEL_DAILY_TOKEN_LIMIT',
];
const snapshotEnv = () => Object.fromEntries(
  ENV_KEYS.map((key) => [key, process.env[key]]),
);
const restoreEnv = (snapshot) => {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
};
const resetEnv = () => {
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.OWNER_JID = OWNER;
  process.env.GROQ_API_KEY = 'groq-key';
  process.env.FREE_GROUP_AI_PER_HOUR = '0';
  process.env.FREE_GROUP_AI_PER_DAY = '0';
};
const groqReply = (content) => ({
  ok: true,
  async json() {
    return { choices: [{ message: { content } }] };
  },
});

beforeEach(() => resetModelCooldowns());
afterEach(() => resetModelCooldowns());

const waitFor = async (condition, timeoutMs = 1_500) => {
  const started = performance.now();
  while (performance.now() - started < timeoutMs) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('condição não foi satisfeita a tempo');
};

async function createHarness({ routerOptions = {} } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pisholau-ia-testes-'));
  const db = createDatabase(':memory:');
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

test('allowlist: grupo listado usa IA sem limite quando limites estão em 0 ou comentados/ausentes', async () => {
  const originalFetch = globalThis.fetch;
  const env = snapshotEnv();
  resetEnv();
  process.env.AI_FREE_ALLOWLIST_JIDS = `${GROUP}, 120363000000000003@g.us`;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return groqReply(`resposta ${calls}`);
  };
  const h = await createHarness();
  try {
    // 0 desativa o limite por hora/dia (não vira 1 nem bloqueia).
    assert.deepEqual(
      getFreeLimits(true, getVipSettings({
        FREE_GROUP_AI_PER_HOUR: '0',
        FREE_GROUP_AI_PER_DAY: '0',
      }), false),
      { hourLimit: 0, dayLimit: 0 },
    );
    // Comentado/ausente também fica sem limite em grupo.
    assert.deepEqual(getFreeLimits(true, getVipSettings({}), false), { hourLimit: 0, dayLimit: 0 });
    assert.equal(isFreeAiAllowlistBlocked(getVipSettings(process.env), {
      isGroup: true,
      groupJid: GROUP,
    }), false);
    assert.equal(isFreeAiAllowlistBlocked(getVipSettings(process.env), {
      isGroup: false,
    }), true);

    for (let index = 0; index < 3; index++) {
      await h.handle('Pisholau, responde', {
        senderJid: index === 0 ? ALICE : index === 1 ? BOB : CAROL,
        isBotMentioned: true,
      });
      await waitFor(() => h.sent.some(({ jid, text }) => jid === GROUP && text.includes(`resposta ${index + 1}`)));
    }
    assert.equal(calls, 3);
    assert.equal(h.sent.some(({ text }) => /grupos de teste/i.test(text)), false);
  } finally {
    await h.cleanup();
    globalThis.fetch = originalFetch;
    restoreEnv(env);
  }
});

test('allowlist: menção em grupo fora recebe apresentação + !ajuda sem API e cooldown de 15 min', async () => {
  const originalFetch = globalThis.fetch;
  const originalDateNow = Date.now;
  const env = snapshotEnv();
  resetEnv();
  process.env.AI_FREE_ALLOWLIST_JIDS = GROUP;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return groqReply(`ok ${calls}`);
  };
  const h = await createHarness();
  const baseTime = new Date(2026, 0, 10, 12, 0, 0).getTime();
  let now = baseTime;
  Date.now = () => now;
  try {
    await h.handle('Pisholau, responde', {
      groupJid: GROUP_2,
      senderJid: ALICE,
      isBotMentioned: true,
    });
    assert.equal(calls, 0, 'grupo fora da allowlist não chama a API');
    const warnings = () => h.sent.filter(({ jid, text }) =>
      jid === GROUP_2 && /minha IA gratuita está em fase de testes/i.test(text));
    assert.equal(warnings().length, 1);
    assert.match(warnings()[0].text, /Pisholau/);
    assert.match(warnings()[0].text, /\*!ajuda\*/);
    assert.match(warnings()[0].text, /jogos e comandos continuam liberados/i);

    // Dentro dos 15 min: não reenvia mensagem, apenas reage com 🤐.
    const sentBefore = h.sent.length;
    const reactionsBefore = h.reactions.length;
    now = baseTime + 14 * 60_000;
    await h.handle('Pisholau, responde', {
      groupJid: GROUP_2,
      senderJid: BOB,
      isBotMentioned: true,
    });
    assert.equal(calls, 0);
    assert.equal(h.sent.length, sentBefore);
    assert.equal(h.reactions.length, reactionsBefore + 1);
    assert.equal(h.reactions.at(-1).emoji, '🤐');

    // Outro grupo fora da allowlist tem cooldown independente; grupo da lista continua funcionando.
    await h.handle('Pisholau, responde', {
      groupJid: '120363000000000003@g.us',
      senderJid: CAROL,
      isBotMentioned: true,
    });
    assert.equal(
      h.sent.filter(({ jid, text }) =>
        jid === '120363000000000003@g.us' && /minha IA gratuita está em fase de testes/i.test(text)).length,
      1,
    );
    await h.handle('Pisholau, responde', {
      groupJid: GROUP,
      senderJid: DAVE,
      isBotMentioned: true,
    });
    await waitFor(() => h.sent.some(({ jid, text }) => jid === GROUP && text.includes('ok 1')));
    assert.equal(calls, 1);

    // Após 15 min o aviso do grupo bloqueado é reenviado.
    now = baseTime + 15 * 60_000 + 1;
    await h.handle('Pisholau, responde', {
      groupJid: GROUP_2,
      senderJid: CAROL,
      isBotMentioned: true,
    });
    assert.equal(calls, 1);
    assert.equal(warnings().length, 2);
  } finally {
    Date.now = originalDateNow;
    await h.cleanup();
    globalThis.fetch = originalFetch;
    restoreEnv(env);
  }
});

test('allowlist: usuário comum no PV recebe apresentação + !ajuda sem API e cooldown de 15 min por usuário', async () => {
  const originalFetch = globalThis.fetch;
  const originalDateNow = Date.now;
  const env = snapshotEnv();
  resetEnv();
  process.env.AI_FREE_ALLOWLIST_JIDS = GROUP;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return groqReply(`resposta pv ${calls}`);
  };
  const h = await createHarness();
  const baseTime = new Date(2026, 0, 10, 12, 0, 0).getTime();
  let now = baseTime;
  Date.now = () => now;
  const privateMessage = (senderJid, text = 'oi') => h.handle(text, {
    groupJid: senderJid,
    senderJid,
    senderName: 'Ana',
    isGroup: false,
    isBotMentioned: false,
    isReplyToBot: false,
  });
  try {
    await privateMessage(ALICE);
    assert.equal(calls, 0, 'PV comum não chama a API com allowlist ativa');
    const presentations = (jid) => h.sent.filter(({ jid: target, text }) =>
      target === jid && /minha IA gratuita está em fase de testes/i.test(text));
    assert.equal(presentations(ALICE).length, 1);
    assert.match(presentations(ALICE)[0].text, /Pisholau/);
    assert.match(presentations(ALICE)[0].text, /\*!ajuda\*/);

    // Mesmo usuário dentro de 15 min: sem novo texto, apenas 🤐.
    const sentBefore = h.sent.length;
    const reactionsBefore = h.reactions.length;
    now = baseTime + 14 * 60_000;
    await privateMessage(ALICE, 'oi de novo');
    assert.equal(calls, 0);
    assert.equal(h.sent.length, sentBefore);
    assert.equal(h.reactions.length, reactionsBefore + 1);
    assert.equal(h.reactions.at(-1).emoji, '🤐');

    // Outro usuário tem cooldown independente no PV.
    await privateMessage(BOB, 'olá');
    assert.equal(presentations(BOB).length, 1);
    assert.equal(calls, 0);

    // Após 15 min o mesmo usuário recebe a apresentação novamente.
    now = baseTime + 15 * 60_000 + 1;
    await privateMessage(ALICE, 'voltando');
    assert.equal(presentations(ALICE).length, 2);
    assert.equal(calls, 0);

    // VIP no PV continua liberado mesmo com a allowlist ativa.
    h.db.addVip(CAROL, { tier: 'vip' });
    await privateMessage(CAROL, 'responde aí');
    await waitFor(() => h.sent.some(({ jid, text }) => jid === CAROL && text.includes('resposta pv 1')));
    assert.equal(calls, 1);
    assert.equal(presentations(CAROL).length, 0);
  } finally {
    Date.now = originalDateNow;
    await h.cleanup();
    globalThis.fetch = originalFetch;
    restoreEnv(env);
  }
});

test('allowlist: VIP Grupo e VIP comum continuam usando IA normalmente fora da lista', async () => {
  const originalFetch = globalThis.fetch;
  const env = snapshotEnv();
  resetEnv();
  process.env.AI_FREE_ALLOWLIST_JIDS = GROUP;
  process.env.VIP_GROUP_USER_COOLDOWN_SEC = '0';
  process.env.VIP_GROUP_GROUP_COOLDOWN_SEC = '0';
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return groqReply(`resposta vip ${calls}`);
  };
  const h = await createHarness();
  try {
    h.db.upsertVipGroup({ groupJid: GROUP_2, ownerJid: GROUP_OWNER, days: 10 });
    h.db.addVipSlot(GROUP_2, ALICE, { grantedBy: GROUP_OWNER });
    await h.handle('Pisholau, responde', {
      groupJid: GROUP_2,
      senderJid: ALICE,
      isBotMentioned: true,
    });
    await waitFor(() => h.sent.some(({ jid, text }) => jid === GROUP_2 && text.includes('resposta vip 1')));
    assert.equal(calls, 1);
    assert.equal(h.sent.some(({ jid, text }) => jid === GROUP_2 && /grupos de teste/i.test(text)), false);

    // VIP comum (amigo) também não é bloqueado pela allowlist de IA gratuita.
    h.db.addVip(BOB, { tier: 'vip' });
    await h.handle('Pisholau, responde', {
      groupJid: GROUP_2,
      senderJid: BOB,
      isBotMentioned: true,
    });
    await waitFor(() => h.sent.some(({ jid, text }) => jid === GROUP_2 && text.includes('resposta vip 2')));
    assert.equal(calls, 2);
  } finally {
    await h.cleanup();
    globalThis.fetch = originalFetch;
    restoreEnv(env);
  }
});

test('alerta de percentual de uso é enviado no grupo de logs apenas uma vez por patamar/modelo/janela', async () => {
  const originalFetch = globalThis.fetch;
  const env = snapshotEnv();
  resetEnv();
  process.env.AI_FREE_ALLOWLIST_JIDS = GROUP;
  process.env.AI_USAGE_ALERT_PERCENT = '50,100';
  process.env.AI_MODEL_DAILY_REQUEST_LIMIT = '4';
  process.env.AI_MODEL_HOURLY_REQUEST_LIMIT = '1000';
  process.env.AI_MODEL_DAILY_TOKEN_LIMIT = '0';
  process.env.AI_MODEL_HOURLY_TOKEN_LIMIT = '0';
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return groqReply(`ok ${calls}`);
  };
  const h = await createHarness({ routerOptions: { logGroupId: LOGS } });
  try {
    const model = DEFAULT_FREE_GROQ_MODELS[0];
    const alerts = () => h.sent.filter(({ jid, text }) =>
      jid === LOGS && /Alerta de uso de IA/.test(text));
    const senders = [ALICE, BOB, CAROL, DAVE, ALICE];

    await h.handle('Pisholau, responde', { senderJid: senders[0], isBotMentioned: true });
    await waitFor(() => h.sent.some(({ jid, text }) => jid === GROUP && text.includes('ok 1')));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(alerts().length, 0, '25% ainda não atingiu o primeiro patamar');

    await h.handle('Pisholau, responde', { senderJid: senders[1], isBotMentioned: true });
    await waitFor(() => alerts().length === 1);
    assert.match(alerts()[0].text, new RegExp(model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(alerts()[0].text, /\(50%\)/);
    assert.match(alerts()[0].text, /dia: 50%/);

    // 3ª requisição (75%) não repete o patamar de 50%.
    await h.handle('Pisholau, responde', { senderJid: senders[2], isBotMentioned: true });
    await waitFor(() => h.sent.some(({ jid, text }) => jid === GROUP && text.includes('ok 3')));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(alerts().filter(({ text }) => /\(50%\)/.test(text)).length, 1);

    // 4ª requisição (100%) dispara 100% uma vez; 5ª (125%) não repete nada.
    await h.handle('Pisholau, responde', { senderJid: senders[3], isBotMentioned: true });
    await waitFor(() => alerts().filter(({ text }) => /\(100%\)/.test(text)).length === 1);
    await h.handle('Pisholau, responde', { senderJid: senders[4], isBotMentioned: true });
    await waitFor(() => h.sent.some(({ jid, text }) => jid === GROUP && text.includes('ok 5')));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(alerts().length, 2);
    assert.equal(alerts().filter(({ text }) => /\(50%\)/.test(text)).length, 1);
    assert.equal(alerts().filter(({ text }) => /\(100%\)/.test(text)).length, 1);
    assert.equal(calls, 5);
  } finally {
    await h.cleanup();
    globalThis.fetch = originalFetch;
    restoreEnv(env);
  }
});

test('modelo em cooldown por erro 429 gera alerta no grupo de logs', async () => {
  const originalFetch = globalThis.fetch;
  const env = snapshotEnv();
  resetEnv();
  process.env.AI_FREE_ALLOWLIST_JIDS = GROUP;
  process.env.AI_USAGE_ALERT_PERCENT = '0';
  process.env.OWNER_JID = OWNER;
  const firstModel = DEFAULT_FREE_GROQ_MODELS[0];
  globalThis.fetch = async (_url, options) => {
    const { model } = JSON.parse(options.body);
    if (model === firstModel) return { ok: false, status: 429 };
    return groqReply('fallback ok');
  };
  const h = await createHarness({ routerOptions: { logGroupId: LOGS } });
  try {
    await h.handle('Pisholau, responde', { senderJid: ALICE, isBotMentioned: true });
    await waitFor(() => h.sent.some(({ text }) => text.includes('fallback ok')));
    await waitFor(() => h.sent.some(({ jid, text }) =>
      jid === LOGS && /Modelo de IA em cooldown/.test(text)));
    const alerts = h.sent.filter(({ jid, text }) =>
      jid === LOGS && /Modelo de IA em cooldown/.test(text));
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].text, /erro 429/i);
    assert.ok(alerts[0].text.includes(firstModel));

    // Segunda chamada pula o modelo em cooldown e não duplica o alerta.
    await h.handle('Pisholau, responde', { senderJid: BOB, isBotMentioned: true });
    await waitFor(() => h.sent.filter(({ text }) => text.includes('fallback ok')).length >= 2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(
      h.sent.filter(({ jid, text }) => jid === LOGS && /Modelo de IA em cooldown/.test(text)).length,
      1,
    );
    assert.deepEqual(resolveAiUsageAlertPercents({ AI_USAGE_ALERT_PERCENT: '50, 80;100' }), [50, 80, 100]);
    assert.deepEqual(resolveAiUsageAlertPercents({ AI_USAGE_ALERT_PERCENT: '0' }), []);
  } finally {
    await h.cleanup();
    globalThis.fetch = originalFetch;
    restoreEnv(env);
  }
});
