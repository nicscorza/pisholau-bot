import test from 'node:test';
import assert from 'node:assert/strict';
import { GameManager } from '../src/core/gameManager.js';
import { formatMention } from '../src/core/utils.js';
import { forcaGame } from '../src/games/forca.js';
import { milhaoGame } from '../src/games/milhao.js';
import { termoGame } from '../src/games/termo.js';
import { termoWords } from '../src/games/termoWords.js';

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
  const scheduled = [];
  const setTimeout = session.setTimeout.bind(session);
  session.setTimeout = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    scheduled.push({ fn, ms });
    return timer;
  };
  return { ctx, session, sent, scheduled };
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

    await termoGame.onMessage({ ...match.ctx, text: 'zzzzz' }, match.session);
    assertMention(match.sent.at(-1), 'Descobertas', true);
    await match.scheduled.find(({ ms }) => ms === 150_000).fn();
    assertMention(match.sent.at(-1), 'Faltam 30 segundos');
    await match.scheduled.find(({ ms }) => ms === 180_000).fn();
    assertMention(match.sent.at(-1), 'encerrada por inatividade');
  } finally {
    Math.random = originalRandom;
    match.session.end();
  }

  const victory = createMatch('termo');
  Math.random = () => 0;
  try {
    await termoGame.start(victory.ctx, victory.session);
    const answer = termoWords.find((word) => /^[a-z]{5}$/.test(
      word.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase(),
    ));
    await termoGame.onMessage({ ...victory.ctx, text: answer }, victory.session);
    assertMention(victory.sent.at(-1), 'ACERTOU');
  } finally {
    Math.random = originalRandom;
    victory.session.end();
  }

  const defeat = createMatch('termo');
  Math.random = () => 0;
  try {
    await termoGame.start(defeat.ctx, defeat.session);
    for (const guess of ['zzzzz', 'yyyyy', 'xxxxx', 'wwwww', 'vvvvv', 'uuuuu']) {
      await termoGame.onMessage({ ...defeat.ctx, text: guess }, defeat.session);
    }
    assertMention(defeat.sent.at(-1), 'Fim das tentativas');
  } finally {
    Math.random = originalRandom;
    defeat.session.end();
  }
});

test('Forca menciona o dono em imagem inicial, alerta de inatividade, timeout e vitória', async () => {
  const match = createMatch('forca');
  await forcaGame.start(match.ctx, match.session);
  assertMention(match.sent.at(-1), 'Jogo da Forca iniciado');

  const wrongLetter = [...'abcdefghijklmnopqrstuvwxyz']
    .find((letter) => !match.session.state.normalizedWord.includes(letter));
  await forcaGame.handleGuess(match.ctx, match.session, wrongLetter, false);
  assertMention(match.sent.at(-1), 'errou', true);

  await match.scheduled.find(({ ms }) => ms === 150_000).fn();
  assertMention(match.sent.at(-1), 'Faltam 30 segundos');
  await match.scheduled.find(({ ms }) => ms === 180_000).fn();
  assertMention(match.sent.at(-1), 'encerrada por inatividade');

  const victory = createMatch('forca');
  await forcaGame.start(victory.ctx, victory.session);
  await forcaGame.handleGuess(victory.ctx, victory.session, victory.session.state.word, true);
  assertMention(victory.sent.at(-1), 'acertou a palavra inteira');
  victory.session.end();

  const defeat = createMatch('forca');
  await forcaGame.start(defeat.ctx, defeat.session);
  const wrongLetters = [...'abcdefghijklmnopqrstuvwxyz']
    .filter((letter) => !defeat.session.state.normalizedWord.includes(letter))
    .slice(0, 6);
  for (const letter of wrongLetters) {
    await forcaGame.handleGuess(defeat.ctx, defeat.session, letter, false);
  }
  assertMention(defeat.sent.at(-1), 'Fim de jogo');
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
