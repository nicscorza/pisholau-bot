// node --test tests/melhorias.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRouter } from '../src/core/router.js';

const GROUP = '1@g.us';
const LOGS = '999@g.us';
const USER = '5511999990000@s.whatsapp.net';
const OWNER = '5511888880000@s.whatsapp.net';
let n = 0;
let aiText = 'que que manda';
let lastSystemPrompt = '';
process.env.GROQ_API_KEY = 'teste';
globalThis.fetch = async (_url, options) => {
  lastSystemPrompt = JSON.parse(options.body).messages[0].content;
  return { ok: true, json: async () => ({ choices: [{ message: { content: aiText } }] }) };
};

const games = [
  ['forca', 'Forca'], ['termo', 'Termo'], ['milhao', 'Show do Milhão'],
  ['gartic', 'Gartic'], ['bandeira', 'Adivinhe a Bandeira'],
].map(([type, name]) => ({
  type, name, startCommands: [type], commands: [], mode: 'coop', description: name,
}));

async function setup({ dir, prefix = '!' } = {}) {
  dir ??= await mkdtemp(path.join(os.tmpdir(), 'zg-'));
  const sent = [];
  const transport = {
    sendText: async (jid, text) => { sent.push({ jid, text }); return true; },
    sendTextAndGetKey: async (jid, text) => { sent.push({ jid, text }); return { id: `log-${++n}` }; },
    react: async () => true,
  };
  const db = {
    getGroupPrefix: () => prefix,
    getGroupSettings: () => ({ bot_enabled: 1, ai_enabled: 1, xp_enabled: 0, coop_enabled: 1, allow_individual: 1 }),
    setUserName() {},
    recordGroupMessage: () => ({ previousXp: 0, totalXp: 0 }),
    getProfile: () => ({ user_name: 'Ana' }),
    getGroupActivity: () => [],
    getGlobalRanking: () => [],
    isOwner: (id) => id === OWNER,
  };
  const router = createRouter({
    games, db, prefix, cooldownMs: 0, logGroupId: LOGS,
    gameManager: { get: () => undefined, has: () => false },
    pendingAiMentionsPath: path.join(dir, 'pending.json'),
    autoResponsesPath: path.join(dir, 'auto.json'),
  });
  const msg = (text, extra = {}) => ({
    transport, groupJid: GROUP, senderJid: USER, senderName: 'Ana', text,
    isGroup: true, key: { id: `m${++n}` }, ...extra,
  });
  // A IA responde em segundo plano; cada usuário tem cooldown de 2s.
  const send = async (text, extra) => {
    const ctx = msg(text, extra);
    await router.handle(ctx);
    await new Promise((r) => setTimeout(r, 1_200));
    return ctx;
  };
  let user = 0;
  const mention = (text, extra = {}) => send(text, {
    isBotMentioned: true, senderJid: `55119000${++user}${n}@s.whatsapp.net`, ...extra,
  });
  return { dir, sent, transport, router, send, mention };
}

test('ranking geral separado por categorias', async () => {
  const { sent, send } = await setup();
  await send('!ranking geral');
  const text = sent.at(-1).text;
  for (const part of ['Forca* — vitórias', 'Termo* — vitórias', 'Milhão* — vitórias', 'Gartic* — acertos', 'Bandeira* — acertos']) {
    assert.ok(text.includes(part), part);
  }
});

test('mensagem respondida não é respondida de novo após reinício', async () => {
  const first = await setup();
  const ctx = await first.mention('oi');
  assert.ok(first.sent.length > 0);
  await writeFile(path.join(first.dir, 'pending.json'), JSON.stringify([
    { jid: GROUP, sender: USER, text: 'oi', messageKey: ctx.key, timestamp: Date.now() },
  ]));
  const second = await setup({ dir: first.dir });
  await second.router.reprocessPendingAiMentions(second.transport);
  await second.router.handle({ ...ctx, transport: second.transport });
  assert.equal(second.sent.length, 0);
  assert.deepEqual(JSON.parse(await readFile(path.join(first.dir, 'pending.json'))), []);
});

test('item velho sai da fila sem frase de recuperação', async () => {
  const { dir, sent, router, transport } = await setup();
  await writeFile(path.join(dir, 'pending.json'), JSON.stringify([
    { jid: GROUP, sender: USER, text: 'oi', messageKey: { id: 'velha' }, timestamp: Date.now() - 3_600_000 },
  ]));
  await router.reprocessPendingAiMentions(transport);
  assert.equal(sent.length, 0);
  assert.deepEqual(JSON.parse(await readFile(path.join(dir, 'pending.json'))), []);
});

test('!ajuda só na primeira vez ou quando perguntam, inclusive após reinício', async () => {
  const first = await setup();
  await first.mention('oi');
  assert.match(first.sent.map((m) => m.text).join('\n'), /!ajuda/);
  const second = await setup({ dir: first.dir });
  await second.mention('e aí');
  assert.doesNotMatch(second.sent.map((m) => m.text).join('\n'), /ajuda/);
  await second.mention('quais comandos você tem?');
  assert.match(second.sent.map((m) => m.text).join('\n'), /!ajuda/);
});

test('prompt com prefixo e comandos; comando sobrevive à limpeza', async () => {
  for (const prefix of ['!', '.', '*']) {
    const { sent, mention } = await setup({ prefix });
    aiText = `manda ${prefix}gartic aí!`;
    await mention('quero jogar gartic');
    assert.ok(lastSystemPrompt.includes(`o prefixo dos comandos neste chat é "${prefix}"`));
    for (const cmd of ['gartic', 'loja', 'perfil', 'ranking', 'bug', 'sugestao']) {
      assert.ok(lastSystemPrompt.includes(prefix + cmd), prefix + cmd);
    }
    assert.ok(sent[0].text.includes(`${prefix}gartic`), sent[0].text);
  }
  const { sent, mention } = await setup();
  aiText = 'bora';
  await mention('bora jogar forca');
  assert.ok(sent.some((m) => m.text.includes('!forca')));
});

test('!bug -> logs -> !responder no privado, mesmo após reinício', async () => {
  const first = await setup();
  await first.send('!bug o gartic travou');
  const log = first.sent.find((m) => m.jid === LOGS);
  assert.match(log.text, /Bug[\s\S]*o gartic travou/);
  const id = Object.keys(JSON.parse(await readFile(path.join(first.dir, 'feedbacks.json'))))[0];
  assert.ok(id);
  const second = await setup({ dir: first.dir });
  await second.send('!responder corrigido', { groupJid: LOGS, senderJid: USER, quotedKey: { id } });
  assert.ok(!second.sent.some((m) => m.jid === USER));
  await second.send('!responder corrigido', { groupJid: LOGS, senderJid: OWNER, quotedKey: { id } });
  assert.match(second.sent.find((m) => m.jid === USER).text, /corrigido/);
  await second.send('!sugestão');
  assert.match(second.sent.at(-1).text, /sugestao <descrição>/);
});
