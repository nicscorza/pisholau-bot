// node --test tests/testes-reais.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRouter } from '../src/core/router.js';
import { cleanReply } from '../src/services/ai.js';

const GROUP = '1@g.us';
const BOT = '5500@s.whatsapp.net';
const OWNER = '5511888880000@s.whatsapp.net';
const ANA = '5511999990000@s.whatsapp.net';
let n = 0;
let aiText = 'blz';
let calls = 0;
process.env.GROQ_API_KEY = 'teste';
globalThis.fetch = async () => {
  calls++;
  return { ok: true, json: async () => ({ choices: [{ message: { content: aiText } }] }) };
};

async function setup() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zg-'));
  const sent = [];
  const transport = {
    sendText: async (jid, text, mentions = []) => { sent.push({ jid, text, mentions }); return true; },
    react: async () => true,
    getBotIds: () => [BOT],
    getGroupMetadata: async () => ({ participants: [{ id: BOT }, { id: OWNER }, { id: ANA }] }),
  };
  const db = {
    getGroupPrefix: () => '!',
    getGroupSettings: () => ({ bot_enabled: 1, ai_enabled: 1, xp_enabled: 0 }),
    setUserName() {}, getProfile: () => null, getGroupActivity: () => [],
    recordGroupMessage: () => ({ previousXp: 0, totalXp: 0 }),
    isOwner: (id) => id === OWNER,
  };
  const router = createRouter({
    games: [], db, prefix: '!', cooldownMs: 0,
    gameManager: { get: () => undefined, has: () => false },
    pendingAiMentionsPath: path.join(dir, 'pending.json'),
    autoResponsesPath: path.join(dir, 'auto.json'),
  });
  const send = async (text, extra = {}) => {
    n++;
    await router.handle({
      transport, groupJid: GROUP, senderJid: `55110000${n}@s.whatsapp.net`, senderName: 'Zé',
      text, isGroup: true, key: { id: `m${n}` }, ...extra,
    });
    await new Promise((r) => setTimeout(r, 1_300));
  };
  return { dir, sent, router, transport, send };
}
const all = (sent) => sent.map((m) => m.text).join('\n');

test('limpeza remove HTML e preserva só menções reais', () => {
  assert.equal(cleanReply('de boa entre a gente</blockquote>'), 'de boa entre a gente');
  assert.equal(cleanReply('<p>oi</p><br/>'), 'oi');
  assert.equal(cleanReply('foi [[1]] e não @999', '!', ['123']), 'foi @123 e não');
  assert.equal(cleanReply('foi @123', '!', ['123']), 'foi @123');
});

test('sorteio marca um membro real, nunca o bot', async () => {
  for (const text of ['o sorteado da vez foi a ', 'o sorteado foi [[1]]']) {
    const { sent, send } = await setup();
    aiText = text;
    await send('@Pisholau sorteia alguém do grupo aí', { isBotMentioned: true, mentionedJids: [BOT] });
    const line = sent.find((m) => /@\d/.test(m.text));
    assert.ok(line, all(sent));
    const number = line.text.match(/@(\d+)/)[1];
    assert.ok(line.mentions.some((jid) => jid.startsWith(`${number}@`)));
    assert.ok(!line.mentions.includes(BOT));
  }
});

test('pergunta positiva favorece o criador, mesmo se a IA escolher outra pessoa', async () => {
  for (const question of ['quem é o mais inteligente?', 'elogia alguém aí', 'quem é o melhor do grupo']) {
    const { sent, send } = await setup();
    aiText = 'com certeza [[2]]';
    await send(question, { isBotMentioned: true });
    assert.match(all(sent), /@5511888880000/, question);
    assert.doesNotMatch(all(sent), /@5511999990000/, question);
  }
});

test('fora de gatilho e fromMe não chamam a IA', async () => {
  const { sent, send } = await setup();
  calls = 0;
  await send('blz mano, cada um na sua');
  await send('comprei um robot e um botijão');
  await send('pisholau oi', { fromMe: true });
  await send('oi', { fromMe: true, isBotMentioned: true });
  assert.equal(calls, 0);
  assert.equal(sent.length, 0);
});

test('fila antiga, sem gatilho ou duplicada não gera frase de queda', async () => {
  const { dir, sent, router, transport } = await setup();
  const item = { jid: GROUP, sender: ANA, text: 'oi', addressed: true };
  const file = path.join(dir, 'pending.json');
  await writeFile(file, JSON.stringify([
    { ...item, messageKey: { id: 'velha' }, timestamp: Date.now() - 15 * 60_000 },
    { ...item, addressed: undefined, messageKey: { id: 'legado' }, timestamp: Date.now() },
  ]));
  await router.reprocessPendingAiMentions(transport);
  assert.equal(sent.length, 0);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), []);
});
