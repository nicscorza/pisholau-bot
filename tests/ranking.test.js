import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/db/database.js';
import { GameManager } from '../src/core/gameManager.js';
import { createRouter } from '../src/core/router.js';
import { games } from '../src/games/index.js';

test('ranking soma vitórias no geral e mantém jogos separados', () => {
  const db = createDatabase(':memory:');
  db.addWin('grupo', 'gartic', 'ana', 'Ana');
  db.addWin('grupo', 'gartic', 'ana', 'Ana');
  db.addWin('grupo', 'termo', 'ana', 'Ana');
  db.addWin('grupo', 'forca', 'bia', 'Bia');

  assert.deepEqual(db.getRanking('grupo', 'gartic').map(({ user_name, wins }) => [user_name, wins]), [['Ana', 2]]);
  assert.deepEqual(
    db.getRanking('grupo').map(({ user_name, wins }) => [user_name, wins]),
    [['Ana', 3], ['Bia', 1]],
  );
  db.close();
});

test('!ranking sem argumento mostra blocos dos jogos com registros e rótulos por jogo', async () => {
  const db = createDatabase(':memory:');
  db.addWin('grupo', 'gartic', 'ana', 'Ana');
  db.addWin('grupo', 'bandeira', 'bia', 'Bia');
  db.addWin('grupo', 'termo', 'caio', 'Caio');
  const sent = [];
  const router = createRouter({
    games,
    gameManager: new GameManager(),
    db,
    cooldownMs: 0,
  });
  await router.handle({
    transport: { sendText: async (_group, message) => sent.push(message) },
    groupJid: 'grupo',
    senderJid: 'ana',
    text: '!ranking',
  });

  const ranking = sent.at(-1);
  assert.match(ranking, /Gartic[\s\S]*Ana — 1 acerto/);
  assert.match(ranking, /Adivinhe a Bandeira[\s\S]*Bia — 1 acerto/);
  assert.match(ranking, /Termo[\s\S]*Caio — 1 vitória/);
  assert.doesNotMatch(ranking, /Forca|Show do Milhão/);
  db.close();
});

test('!ranking aceita nomes normalizados e informa jogos inválidos', async () => {
  const db = createDatabase(':memory:');
  db.addWin('grupo', 'milhao', 'ana', 'Ana');
  db.addWin('grupo', 'bandeira', 'bia', 'Bia');
  const sent = [];
  const router = createRouter({
    games,
    gameManager: new GameManager(),
    db,
    cooldownMs: 0,
  });
  const send = async (text) => router.handle({
    transport: { sendText: async (_group, message) => sent.push(message) },
    groupJid: 'grupo',
    senderJid: 'ana',
    text,
  });

  await send('!ranking Show do Milhão');
  assert.match(sent.at(-1), /Ranking de Show do Milhão/);
  assert.match(sent.at(-1), /Ana — 1 vitória/);

  await send('!ranking BÁNDEIRAS');
  assert.match(sent.at(-1), /Bia — 1 acerto/);

  await send('!ranking jogo-inexistente');
  assert.match(sent.at(-1), /gartic — Gartic/);
  assert.match(sent.at(-1), /bandeira — Adivinhe a Bandeira/);
  db.close();
});

test('!recorde só consulta Gartic e Bandeiras', async () => {
  const db = createDatabase(':memory:');
  db.saveMatchResult('grupo', 'gartic', 4);
  db.saveMatchResult('grupo', 'termo', 9);
  const sent = [];
  const router = createRouter({
    games,
    gameManager: new GameManager(),
    db,
    cooldownMs: 0,
  });
  const send = async (text) => router.handle({
    transport: { sendText: async (_group, message) => sent.push(message) },
    groupJid: 'grupo',
    senderJid: 'ana',
    text,
  });

  await send('!recorde');
  assert.match(sent.at(-1), /Recorde de Gartic/);
  assert.match(sent.at(-1), /Recorde de Adivinhe a Bandeira/);
  assert.doesNotMatch(sent.at(-1), /Termo/);

  await send('!recorde termo');
  assert.match(sent.at(-1), /só está disponível/);
  assert.match(sent.at(-1), /bandeira — Adivinhe a Bandeira/);

  await send('!recorde BÁNDEIRAS');
  assert.match(sent.at(-1), /Recorde de Adivinhe a Bandeira/);
  db.close();
});
