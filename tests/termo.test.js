import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { GameManager } from '../src/core/gameManager.js';
import { chooseSecret, termoGame } from '../src/games/termo.js';

const require = createRequire(import.meta.url);
const termoRespostas = require('../data/termo-respostas.json');
const termoValidas = require('../data/termo-validas.json');
const OWNER = 'jogador@s.whatsapp.net';
const validWords = new Set(termoValidas);

function createMatch() {
  const gameManager = new GameManager();
  const session = gameManager.create('termo-dictionary@g.us', 'termo');
  session.ownerId = OWNER;
  const sent = [];
  const ctx = {
    groupJid: session.groupJid,
    senderJid: OWNER,
    senderName: 'Jogador',
    transport: {
      sendText: async (_jid, text) => (sent.push(text), true),
    },
  };
  return { ctx, session, sent };
}

test('Termo aceita palpites válidos com e sem acento', async () => {
  for (const guess of ['irmão', 'irmao']) {
    const match = createMatch();
    const originalRandom = Math.random;
    const secretIndex = termoRespostas.findIndex((word) => word !== 'irmao');
    Math.random = () => (secretIndex + 0.25) / termoRespostas.length;
    try {
      await termoGame.start(match.ctx, match.session);
      await termoGame.onMessage({ ...match.ctx, text: guess }, match.session);
      assert.match(match.sent.at(-1), /Tentativas restantes: 5\/6/);
    } finally {
      Math.random = originalRandom;
      match.session.end();
    }
  }
});

test('Termo aceita verbo conjugado de cinco letras', async () => {
  assert.equal(validWords.has('comia'), true);
  assert.equal(termoRespostas.includes('comia'), false);

  const match = createMatch();
  const originalRandom = Math.random;
  const secretIndex = termoRespostas.findIndex((word) => word !== 'comia');
  Math.random = () => (secretIndex + 0.25) / termoRespostas.length;
  try {
    await termoGame.start(match.ctx, match.session);
    await termoGame.onMessage({ ...match.ctx, text: 'comia' }, match.session);
    assert.match(match.sent.at(-1), /Tentativas restantes: 5\/6/);
  } finally {
    Math.random = originalRandom;
    match.session.end();
  }
});

test('Termo rejeita palavra inexistente sem consumir tentativa', async () => {
  assert.equal(validWords.has('aaaaa'), false);
  assert.equal(validWords.has('issos'), false);
  const match = createMatch();
  const originalRandom = Math.random;
  const secretIndex = termoRespostas.findIndex((word) => word !== 'irmao');
  Math.random = () => (secretIndex + 0.25) / termoRespostas.length;
  try {
    await termoGame.start(match.ctx, match.session);
    await termoGame.onMessage({ ...match.ctx, text: 'issos' }, match.session);
    assert.match(match.sent.at(-1), /não é uma palavra válida em português/);

    await termoGame.onMessage({ ...match.ctx, text: 'aaaaa' }, match.session);
    assert.match(match.sent.at(-1), /não é uma palavra válida em português/);
    assert.match(match.sent.at(-1), /Nenhuma tentativa foi consumida/);

    await termoGame.onMessage({ ...match.ctx, text: 'irmao' }, match.session);
    assert.match(match.sent.at(-1), /Tentativas restantes: 5\/6/);
  } finally {
    Math.random = originalRandom;
    match.session.end();
  }
});

test('Termo aceita plurais gerados de palavras do léxico', async () => {
  const plurals = ['ratos', 'gatos', 'jatos', 'fatos', 'matos', 'renas'];
  const secretIndex = termoRespostas.findIndex((word) => !plurals.includes(word));
  const originalRandom = Math.random;
  Math.random = () => (secretIndex + 0.25) / termoRespostas.length;
  try {
    for (const guess of plurals) {
      assert.equal(validWords.has(guess), true, `${guess} deve estar na lista de palpites`);
      assert.equal(termoRespostas.includes(guess), false, `${guess} não deve ser uma resposta secreta`);
      const match = createMatch();
      try {
        await termoGame.start(match.ctx, match.session);
        await termoGame.onMessage({ ...match.ctx, text: guess }, match.session);
        assert.match(match.sent.at(-1), /Tentativas restantes: 5\/6/);
      } finally {
        match.session.end();
      }
    }
  } finally {
    Math.random = originalRandom;
  }
});

test('sorteio do Termo sempre retorna resposta válida de cinco letras', () => {
  for (const value of [0, 0.1, 0.5, 0.9, 0.999999]) {
    const word = chooseSecret(() => value);
    assert.match(word, /^[a-z]{5}$/);
    assert.equal(validWords.has(word), true);
  }
});
