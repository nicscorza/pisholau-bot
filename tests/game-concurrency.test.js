import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRouter } from '../src/core/router.js';
import { GameManager } from '../src/core/gameManager.js';
import { createDatabase } from '../src/db/database.js';

const GROUP = 'game-concurrency@g.us';
const PLAYER_A = 'player-a@s.whatsapp.net';
const PLAYER_B = 'player-b@s.whatsapp.net';

function createHarness(games) {
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const sent = [];
  const router = createRouter({ games, gameManager, db, cooldownMs: 0 });
  let id = 0;
  const runId = Math.random().toString(36).slice(2);
  const send = (text, senderJid = PLAYER_A, { admin = false, ...extras } = {}) =>
    router.handle({
      transport: {
        sendText: async (_jid, message) => (sent.push(message), true),
        react: async () => true,
      },
      groupJid: GROUP,
      senderJid,
      senderName: senderJid,
      text,
      key: { id: `${runId}-${++id}` },
      isGroup: true,
      isAdmin: async () => admin,
      ...extras,
    });
  return { db, gameManager, sent, send };
}

function soloGame(type, startCommand) {
  return {
    type,
    mode: 'solo',
    name: type,
    startCommands: [startCommand],
    commands: ['dica'],
    async start(_ctx, session) {
      session.data = { messages: [], commands: [] };
    },
    async onMessage(ctx, session) {
      session.data.messages.push(ctx.senderJid);
    },
    async onCommand(ctx, cmd, session) {
      session.data.commands.push(`${ctx.senderJid}:${cmd}`);
    },
  };
}

const cooperativeGame = {
  type: 'cooperative',
  mode: 'coop',
  name: 'Teste Cooperativo',
  startCommands: ['coopgame'],
  commands: [],
  async start() {},
};

test('jogadores mantêm partidas individuais isoladas no mesmo grupo', async () => {
  const { db, gameManager, sent, send } = createHarness([
    soloGame('alpha', 'alpha'),
    soloGame('beta', 'beta'),
    cooperativeGame,
  ]);
  try {
    await send('!alpha', PLAYER_A);
    await send('!beta', PLAYER_B);
    assert.equal(gameManager.sessions().length, 2);

    await send('!alpha', PLAYER_A);
    assert.match(sent.at(-1), /Já existe uma partida de \*alpha\*/);

    await send('palpite a', PLAYER_A);
    await send('palpite b', PLAYER_B);
    await send('!dica', PLAYER_A);
    await send('!dica', PLAYER_B);
    assert.deepEqual(gameManager.get(GROUP, PLAYER_A).data.messages, [PLAYER_A]);
    assert.deepEqual(gameManager.get(GROUP, PLAYER_B).data.messages, [PLAYER_B]);
    assert.deepEqual(gameManager.get(GROUP, PLAYER_A).data.commands, [`${PLAYER_A}:dica`]);
    assert.deepEqual(gameManager.get(GROUP, PLAYER_B).data.commands, [`${PLAYER_B}:dica`]);

    await send('!coopgame', PLAYER_B);
    assert.match(sent.at(-1), /Já existe uma partida de \*alpha\* em andamento/);
    assert.equal(gameManager.sessions().length, 2);
  } finally {
    gameManager.endAll();
    db.close();
  }
});

test('coop off e jogos off bloqueiam inícios inclusive por admin', async () => {
  const { db, gameManager, sent, send } = createHarness([
    soloGame('alpha', 'alpha'),
    cooperativeGame,
  ]);
  try {
    await send('!coop off', PLAYER_B);
    assert.match(sent.at(-1), /Apenas administradores/);
    assert.equal(db.getGroupSettings(GROUP).coop_enabled, 1);
    await send('!coop off', PLAYER_A, { admin: true });
    await send('!coopgame', PLAYER_B, { admin: true });
    assert.match(sent.at(-1), /cooperativos estão desativados/);
    await send('!coop on', PLAYER_A, { admin: true });
    await send('!coopgame', PLAYER_B);
    assert.equal(gameManager.getCooperative(GROUP)?.type, 'cooperative');
    await send('!alpha', PLAYER_A);
    assert.match(sent.at(-1), /partida cooperativa de \*Teste Cooperativo\*/);
    assert.equal(gameManager.get(GROUP, PLAYER_A), gameManager.getCooperative(GROUP));

    await send('!parar', PLAYER_A, { admin: true });
    await send('!jogos off', PLAYER_B);
    assert.match(sent.at(-1), /Apenas administradores/);
    assert.equal(db.getGroupSettings(GROUP).games_enabled, 1);
    await send('!jogos off', PLAYER_A, { admin: true });
    await send('!alpha', PLAYER_A, { admin: true });
    assert.match(sent.at(-1), /Todos os jogos estão desativados/);
    await send('!jogos on', PLAYER_A, { admin: true });
    await send('!alpha', PLAYER_A);
    assert.equal(gameManager.get(GROUP, PLAYER_A)?.type, 'alpha');
  } finally {
    gameManager.endAll();
    db.close();
  }
});

test('jogos, cooperativos e individuais podem ser reativados sem afetar a outra categoria', async () => {
  const { db, gameManager, sent, send } = createHarness([
    soloGame('alpha', 'alpha'),
    cooperativeGame,
  ]);
  const guide = [
    '⚙️ *Controle (admins):*',
    '• !jogos on/off — todos os jogos',
    '• !coop on/admin/off — Forca, Gartic e Bandeiras',
    '• !individuais on/off — Termo e Show do Milhão',
    'Legenda: ✅ liberado · 👑 só admins · 🚫 desativado',
  ];
  try {
    await send('!jogos off', PLAYER_A, { admin: true });
    await send('!coop admin', PLAYER_A, { admin: true });
    assert.match(sent.at(-1), /👑 Jogos cooperativos restritos a admins/);
    await send('!coopgame', PLAYER_B);
    assert.match(sent.at(-1), /cooperativos estão liberados apenas para admins/);
    for (const line of guide) assert.ok(sent.at(-1).includes(line));
    await send('!coopgame', PLAYER_A, { admin: true });
    assert.equal(gameManager.getCooperative(GROUP)?.type, 'cooperative');
    await send('!parar', PLAYER_A, { admin: true });

    await send('!coop on', PLAYER_A, { admin: true });
    assert.match(sent.at(-1), /✅ Jogos cooperativos liberados para todos/);
    await send('!alpha', PLAYER_A);
    assert.match(sent.at(-1), /jogos individuais estão desativados/);
    for (const line of guide) assert.ok(sent.at(-1).includes(line));

    await send('!coop off', PLAYER_A, { admin: true });
    await send('!individuais on', PLAYER_A, { admin: true });
    assert.match(sent.at(-1), /✅ Novos jogos individuais liberados/);
    await send('!alpha', PLAYER_A);
    assert.equal(gameManager.get(GROUP, PLAYER_A)?.type, 'alpha');
    await send('!coopgame', PLAYER_B);
    assert.match(sent.at(-1), /jogos cooperativos estão desativados/);
    for (const line of guide) assert.ok(sent.at(-1).includes(line));

    await send('!jogos off', PLAYER_A, { admin: true });
    await send('!alpha', PLAYER_A, { admin: true });
    assert.match(sent.at(-1), /Todos os jogos estão desativados/);
    for (const line of guide) assert.ok(sent.at(-1).includes(line));
  } finally {
    gameManager.endAll();
    db.close();
  }
});

test('IA on/off é aplicada à menção e exige admin para alterar', async () => {
  const originalFetch = globalThis.fetch;
  const originalGroqApiKey = process.env.GROQ_API_KEY;
  const originalGroqModel = process.env.GROQ_MODEL;
  const originalGroqFallback = process.env.GROQ_FALLBACK_MODEL;
  const originalGroqFallback2 = process.env.GROQ_FALLBACK_MODEL_2;
  const originalDeepSeekApiKey = process.env.DEEPSEEK_API_KEY;
  process.env.GROQ_API_KEY = 'test-key';
  delete process.env.GROQ_MODEL;
  delete process.env.GROQ_FALLBACK_MODEL;
  delete process.env.GROQ_FALLBACK_MODEL_2;
  delete process.env.DEEPSEEK_API_KEY;
  globalThis.fetch = async () => ({
    ok: true,
    async json() {
      return { choices: [{ message: { content: 'resposta da ia' } }] };
    },
  });
  const { db, gameManager, sent, send } = createHarness([]);
  try {
    await send('!ia off', PLAYER_A, { admin: true });
    await send('Pisholau, oi', PLAYER_B, { isBotMentioned: true });
    await new Promise(setImmediate);
    assert.equal(sent.length, 1);

    await send('!IA on', PLAYER_A);
    assert.match(sent.at(-1), /Apenas administradores/);
    await send('!IA on', PLAYER_A, { admin: true });
    await send('Pisholau, oi de novo', PLAYER_B, { isBotMentioned: true });
    const deadline = Date.now() + 500;
    while (!/resposta da ia/.test(sent.at(-1) ?? '') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.match(sent.at(-1), /resposta da ia/);
  } finally {
    gameManager.endAll();
    db.close();
    globalThis.fetch = originalFetch;
    if (originalGroqApiKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = originalGroqApiKey;
    if (originalGroqModel === undefined) delete process.env.GROQ_MODEL;
    else process.env.GROQ_MODEL = originalGroqModel;
    if (originalGroqFallback === undefined) delete process.env.GROQ_FALLBACK_MODEL;
    else process.env.GROQ_FALLBACK_MODEL = originalGroqFallback;
    if (originalGroqFallback2 === undefined) delete process.env.GROQ_FALLBACK_MODEL_2;
    else process.env.GROQ_FALLBACK_MODEL_2 = originalGroqFallback2;
    if (originalDeepSeekApiKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = originalDeepSeekApiKey;
  }
});

test('modo cooperativo, jogos individuais e IA persistem entre inicializações do banco', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'group-settings-'));
  const dbPath = path.join(directory, 'settings.sqlite');
  let db = createDatabase(dbPath);
  try {
    db.setGroupSettings(GROUP, {
      allow_individual: 0,
      coop_admin_only: 1,
      coop_enabled: 1,
      games_enabled: 0,
      ai_enabled: 0,
    });
    db.close();
    db = createDatabase(dbPath);
    assert.deepEqual(db.getGroupSettings(GROUP), {
      prefix: '!',
      allow_individual: 0,
      coop_admin_only: 1,
      coop_enabled: 1,
      xp_enabled: 1,
      games_enabled: 0,
      ai_enabled: 0,
      bot_enabled: 1,
    });
    assert.equal(db.getGroupSettings(`${GROUP}-outro`).games_enabled, 1);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
