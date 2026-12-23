import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { GameManager } from '../src/core/gameManager.js';
import { formatMention } from '../src/core/utils.js';
import { forcaGame } from '../src/games/forca.js';
import { milhaoGame } from '../src/games/milhao.js';
import { termoGame } from '../src/games/termo.js';

const require = createRequire(import.meta.url);
const termoRespostas = require('../data/termo-respostas.json');
const termoValidas = require('../data/termo-validas.json');
const termoRespostasSet = new Set(termoRespostas);

const OWNER = '5511999999999:12@s.whatsapp.net';

function createMatch(type) {
  const gameManager = new GameManager();
  const session = gameManager.create('solo-mentions@g.us', type);
  session.mode = 'solo';
  session.ownerId = OWNER;
  const sent = [];
  const ctx = {
    groupJid: session.groupJid,
    senderJid: OWNER,
    senderName: 'Jogador',
    prefix: '!',
    transport: {
      sendText: async (_jid, text, mentions = []) => (sent.push({ type: 'text', text, mentions }), true),
      sendImage: async (_jid, _image, caption, mentions = []) =>
        (sent.push({ type: 'image', text: caption, mentions }), true),
    },
  };
  return { ctx, session, sent };
}

function assertMention(message, expectedText, labeled = true) {
  assert.ok(message.text.includes(expectedText));
  assert.ok(message.text.startsWith(labeled ? 'Jogador: @5511999999999\n\n' : '@5511999999999\n\n'));
  assert.deepEqual(message.mentions, [OWNER]);
}

test('formata menções removendo o sufixo de dispositivo do JID', () => {
  assert.deepEqual(formatMention(OWNER, 'sua partida começou'), {
    text: '@5511999999999\n\nsua partida começou',
    mentions: [OWNER],
  });
  assert.deepEqual(formatMention(OWNER, 'uma tentativa', 'Jogador'), {
    text: 'Jogador: @5511999999999\n\numa tentativa',
    mentions: [OWNER],
  });
});

test('Termo menciona o dono ao iniciar, alertar inatividade e encerrar por timeout e vitória', async () => {
  const match = createMatch('termo');
  const originalRandom = Math.random;
  Math.random = () => 0;
  try {
    await termoGame.start(match.ctx, match.session);
    assertMention(match.sent.at(-1), '*TERMO*');

    const wrongGuess = termoValidas.find((word) => !termoRespostasSet.has(word));
    await termoGame.onMessage({ ...match.ctx, text: wrongGuess }, match.session);
    assertMention(match.sent.at(-1), 'Descobertas', true);
    const turn = match.session.turn;
    await turn.warnings[0].fn();
    assertMention(match.sent.at(-1), 'Faltam 30 segundos');
    await turn.onExpire();
    assertMention(match.sent.at(-1), 'encerrada por inatividade');
  } finally {
    Math.random = originalRandom;
    match.session.end();
  }

  const victory = createMatch('termo');
  Math.random = () => 0;
  try {
    await termoGame.start(victory.ctx, victory.session);
    await termoGame.onMessage({ ...victory.ctx, text: termoRespostas[0] }, victory.session);
    assertMention(victory.sent.at(-1), 'ACERTOU');
  } finally {
    Math.random = originalRandom;
    victory.session.end();
  }

  const defeat = createMatch('termo');
  Math.random = () => 0;
  try {
    await termoGame.start(defeat.ctx, defeat.session);
    const guesses = termoValidas.filter((word) => word !== termoRespostas[0]).slice(0, 6);
    for (const guess of guesses) {
      await termoGame.onMessage({ ...defeat.ctx, text: guess }, defeat.session);
    }
    assertMention(defeat.sent.at(-1), 'Fim das tentativas');
  } finally {
    Math.random = originalRandom;
    defeat.session.end();
  }
});

test('Forca envia mensagens para o grupo sem mencionar um dono individual', async () => {
  const match = createMatch('forca');
  await forcaGame.start(match.ctx, match.session);
  assert.ok(match.sent.at(-1).text.includes('Jogo da Forca iniciado'));
  assert.deepEqual(match.sent.at(-1).mentions, []);
  assert.doesNotMatch(match.sent.at(-1).text, /Só quem iniciou a partida pode jogar/);

  const wrongLetter = [...'abcdefghijklmnopqrstuvwxyz']
    .find((letter) => !match.session.state.normalizedWord.includes(letter));
  await forcaGame.handleGuess(match.ctx, match.session, wrongLetter, false);
  assert.ok(match.sent.at(-1).text.includes('errou'));
  assert.deepEqual(match.sent.at(-1).mentions, []);

  const turn = match.session.turn;
  await turn.warnings[0].fn();
  assert.ok(match.sent.at(-1).text.includes('Faltam 30 segundos'));
  assert.deepEqual(match.sent.at(-1).mentions, []);
  await turn.onExpire();
  assert.ok(match.sent.at(-1).text.includes('encerrada por inatividade'));
  assert.deepEqual(match.sent.at(-1).mentions, []);

  const victory = createMatch('forca');
  await forcaGame.start(victory.ctx, victory.session);
  await forcaGame.handleGuess(victory.ctx, victory.session, victory.session.state.word, true);
  assert.ok(victory.sent.at(-1).text.includes('acertou a palavra inteira'));
  assert.deepEqual(victory.sent.at(-1).mentions, []);
  victory.session.end();

  const defeat = createMatch('forca');
  await forcaGame.start(defeat.ctx, defeat.session);
  const wrongLetters = [...'abcdefghijklmnopqrstuvwxyz']
    .filter((letter) => !defeat.session.state.normalizedWord.includes(letter))
    .slice(0, 6);
  for (const letter of wrongLetters) {
    await forcaGame.handleGuess(defeat.ctx, defeat.session, letter, false);
  }
  assert.ok(defeat.sent.at(-1).text.includes('Fim de jogo'));
  assert.deepEqual(defeat.sent.at(-1).mentions, []);
  defeat.session.end();
});

test('Show do Milhão menciona o dono na abertura, pergunta e encerramento por derrota', async () => {
  const match = createMatch('milhao');
  await milhaoGame.start(match.ctx, match.session);
  assertMention(match.sent[0], 'SHOW DO MILHÃO', true);
  assertMention(match.sent[1], 'VALENDO', true);

  const state = match.session.data;
  const wrongAnswer = state.question.options.findIndex((_, i) => i !== state.question.correctIndex);
  await milhaoGame.onMessage(
    { ...match.ctx, text: String.fromCharCode(65 + wrongAnswer) },
    match.session,
  );
  assertMention(match.sent.at(-1), 'Resposta errada', true);
  match.session.end();
});
