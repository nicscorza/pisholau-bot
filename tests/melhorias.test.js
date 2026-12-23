import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createGroupMetadataCache, createSentMessageStore, createWhatsAppTransport } from '../src/core/connection.js';
import { GameManager } from '../src/core/gameManager.js';
import { createDatabase } from '../src/db/database.js';
import { forcaGame } from '../src/games/forca.js';
import { milhaoGame } from '../src/games/milhao.js';
import { termoGame } from '../src/games/termo.js';

const require = createRequire(import.meta.url);
const termoValidas = require('../data/termo-validas.json');
const termoRespostas = require('../data/termo-respostas.json');
const termoRespostasSet = new Set(termoRespostas);

const GROUP = 'g@g.us';
const PLAYER = 'p@s.whatsapp.net';

test('mensagens enviadas ficam num cache limitado e usam o cache de metadados', async () => {
  const store = createSentMessageStore(2);
  let id = 0;
  const options = [];
  const transport = createWhatsAppTransport(() => ({
    async sendMessage(_jid, content, opts) {
      options.push(opts);
      return { key: { id: String(++id) }, message: content };
    },
  }), () => true, store);
  for (const text of ['a', 'b', 'c']) await transport.sendText(GROUP, text);
  assert.equal(store.get('1'), undefined);
  assert.equal(store.get('3').text, 'c');
  assert.ok(options.every((o) => o.useCachedGroupMetadata));
});

test('cache de metadados reaproveita a busca e respeita a invalidação', async () => {
  let fetches = 0;
  const cache = createGroupMetadataCache(async () => ++fetches);
  assert.deepEqual(await Promise.all([cache.get(GROUP, 1000), cache.get(GROUP, 1000)]), [1, 1]);
  cache.invalidate(GROUP);
  assert.equal(await cache.get(GROUP, 1000), 2);
});

function match(type, send) {
  const manager = new GameManager();
  const session = manager.create(GROUP, type);
  session.ownerId = PLAYER;
  const db = createDatabase(':memory:');
  const ctx = {
    groupJid: GROUP,
    senderJid: PLAYER,
    senderName: 'P',
    db,
    transport: { sendText: send, sendImage: send },
  };
  return { ctx, session, db };
}

test('Milhão: falha no envio da pergunta encerra sem iniciar o tempo', async () => {
  let calls = 0;
  const { ctx, session, db } = match('milhao', async () => ++calls !== 2);
  await assert.rejects(milhaoGame.start(ctx, session), /pergunta/);
  assert.equal(session.ended, true);
  assert.equal(session.timers.size, 0);
  db.close();
});

test('Termo: tentativa não enviada é devolvida', async () => {
  let fail = false;
  let last = '';
  const { ctx, session, db } = match('termo', async (_jid, text) => {
    last = text;
    return !fail;
  });
  await termoGame.start(ctx, session);
  const guess = termoValidas.find((word) => !termoRespostasSet.has(word));
  fail = true;
  await termoGame.onMessage({ ...ctx, text: guess }, session);
  fail = false;
  await termoGame.onMessage({ ...ctx, text: guess }, session);
  assert.match(last, /restantes: 5\/6/);
  session.end();
  db.close();
});

test('Forca: letras durante o upload são enfileiradas e palavra errada não reinicia o tempo', async () => {
  let release = null;
  let hold = false;
  const { ctx, session, db } = match('forca', async () => {
    if (hold) await new Promise((resolve) => { release = resolve; hold = false; });
    return true;
  });
  await forcaGame.start(ctx, session);
  const timer = session.state.timeoutTimer;
  await forcaGame.onMessage({ ...ctx, text: 'qwqwqwqw' }, session);
  assert.equal(session.state.timeoutTimer, timer);

  const wrong = [...'abcdefghijklmnopqrstuvwxyz'].filter((l) => !session.state.normalizedWord.includes(l));
  hold = true;
  const plays = [wrong[0], wrong[1]].map((text) => forcaGame.onMessage({ ...ctx, text }, session));
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  release();
  await Promise.all(plays);
  assert.equal(session.state.wrongLetters.size, 2);
  session.end();
  db.close();
});
