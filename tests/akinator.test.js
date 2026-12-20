import test from 'node:test';
import assert from 'node:assert/strict';
import { GameManager } from '../src/core/gameManager.js';
import { createRouter } from '../src/core/router.js';
import { createDatabase } from '../src/db/database.js';
import { akinatorGame, createAkinatorGame } from '../src/games/akinator.js';
import { games } from '../src/games/index.js';

const OWNER = '5511999999999:12@s.whatsapp.net';
const GUEST = '5511888888888@s.whatsapp.net';

class FakeAki {
  constructor() {
    this.question = 'Seu personagem é real?';
    this.progress = 0;
    this.answers = [];
    this.nextStep = null;
  }

  async start() {}

  async step(answer) {
    this.answers.push(answer);
    this.progress += 10;
    this.question = 'Seu personagem aparece em filmes?';
    return this.nextStep;
  }

  async back() {
    this.question = 'Seu personagem é real?';
    this.progress = 0;
  }

  async continue() {
    this.question = 'Seu personagem é humano?';
    return { question: this.question };
  }
}

function createMatch(game = createAkinatorGame(FakeAki)) {
  const gameManager = new GameManager();
  const session = gameManager.create('akinator@g.us', 'akinator');
  session.mode = 'solo';
  session.ownerId = OWNER;
  const sent = [];
  const ctx = {
    groupJid: session.groupJid,
    senderJid: OWNER,
    senderName: 'Jogador',
    prefix: '!',
    db: { addWin: (...args) => sent.push({ type: 'win', args }) },
    transport: {
      sendText: async (_jid, text, mentions = []) => sent.push({ type: 'text', text, mentions }),
      sendImage: async (_jid, image, text, mentions = []) => sent.push({ type: 'image', image, text, mentions }),
    },
  };
  const scheduled = [];
  const setTimeout = session.setTimeout.bind(session);
  session.setTimeout = (fn, ms) => {
    scheduled.push({ fn, ms });
    return setTimeout(fn, ms);
  };
  return { ctx, game, gameManager, scheduled, sent, session };
}

test('Akinator aceita respostas diretas apenas do dono e reinicia/encerra os timers', async () => {
  const match = createMatch();
  await match.game.start(match.ctx, match.session);
  assert.match(match.sent.at(-1).text, /Akinator — Pergunta 1\/80/);
  assert.match(match.sent.at(-1).text, /1️⃣ Sim[\s\S]*5️⃣ Provavelmente não/);
  assert.ok(match.sent.at(-1).text.startsWith('Jogador: @5511999999999\n\n'));
  assert.deepEqual(match.sent.at(-1).mentions, [OWNER]);

  await match.game.onMessage({ ...match.ctx, senderJid: GUEST, text: 'sim' }, match.session);
  await match.game.onMessage({ ...match.ctx, text: 'talvez' }, match.session);
  assert.deepEqual(match.session.data.aki.answers, []);

  await match.game.onMessage({ ...match.ctx, text: 'não sei' }, match.session);
  assert.deepEqual(match.session.data.aki.answers, [2]);
  assert.match(match.sent.at(-1).text, /Pergunta 2\/80/);
  await match.game.onMessage({ ...match.ctx, text: 'voltar' }, match.session);
  assert.equal(match.session.data.answersCount, 0);
  assert.equal(match.session.data.aki.question, 'Seu personagem é real?');

  const warning = match.scheduled.filter(({ ms }) => ms === 150_000).at(-1);
  await warning.fn();
  assert.match(match.sent.at(-1).text, /Faltam 30 segundos/);
  assert.deepEqual(match.sent.at(-1).mentions, [OWNER]);
  await match.scheduled.filter(({ ms }) => ms === 180_000).at(-1).fn();
  assert.equal(match.session.ended, true);
  assert.match(match.sent.at(-1).text, /encerrada por inatividade/);
  assert.equal(match.session.timers.size, 0);
});

test('Akinator exibe palpite e registra a vitória confirmada pelo jogador', async () => {
  const match = createMatch();
  await match.game.start(match.ctx, match.session);
  match.session.data.aki.nextStep = {
    id_base_proposition: '123',
    name_proposition: 'Sherlock Holmes',
    description_proposition: 'Detetive criado por Arthur Conan Doyle.',
    photo: 'https://img.akinator.com/character.jpg',
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(Buffer.from('image bytes'), {
    headers: { 'content-type': 'image/jpeg' },
  });
  try {
    await match.game.onMessage({ ...match.ctx, text: '1' }, match.session);
  } finally {
    globalThis.fetch = originalFetch;
  }
  const guessMessage = match.sent.at(-1);
  assert.equal(guessMessage.type, 'image');
  assert.deepEqual(guessMessage.image, Buffer.from('image bytes'));
  assert.match(guessMessage.text, /Sherlock Holmes/);
  assert.match(guessMessage.text, /Detetive criado/);
  assert.match(guessMessage.text, /Acertei\?/);

  await match.game.onMessage({ ...match.ctx, text: 'sim' }, match.session);
  assert.equal(match.session.ended, true);
  assert.deepEqual(match.sent.find(({ type }) => type === 'win').args, [
    match.session.groupJid, 'akinator', OWNER, 'Jogador',
  ]);
  assert.match(match.sent.at(-1).text, /Akinator acertou/);
  assert.deepEqual(match.sent.at(-1).mentions, [OWNER]);
  assert.equal(match.session.timers.size, 0);
});

test('falha ao iniciar a API avisa no chat e encerra a sessão', async () => {
  class UnavailableAki extends FakeAki {
    async start() {
      throw new Error('servidor indisponível');
    }
  }
  const match = createMatch(createAkinatorGame(UnavailableAki));
  await match.game.start(match.ctx, match.session);
  assert.equal(match.session.ended, true);
  assert.match(match.sent.at(-1).text, /não consegui me conectar ao Akinator/i);
  assert.deepEqual(match.sent.at(-1).mentions, [OWNER]);
  assert.equal(match.session.timers.size, 0);
});

test('falha da API durante uma resposta também avisa e encerra a partida', async () => {
  class FailingStepAki extends FakeAki {
    async step() {
      throw new Error('servidor indisponível');
    }
  }
  const match = createMatch(createAkinatorGame(FailingStepAki));
  await match.game.start(match.ctx, match.session);
  await match.game.onMessage({ ...match.ctx, text: 'sim' }, match.session);
  assert.equal(match.session.ended, true);
  assert.match(match.sent.at(-1).text, /não consegui me conectar ao Akinator/i);
  assert.deepEqual(match.sent.at(-1).mentions, [OWNER]);
  assert.equal(match.session.timers.size, 0);
});

test('registro solo oferece aliases e respeita allow_individual', async () => {
  assert.equal(akinatorGame.mode, 'solo');
  assert.deepEqual(akinatorGame.startCommands, ['akinator', 'aki']);

  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const sent = [];
  const game = createAkinatorGame(FakeAki);
  const router = createRouter({
    games: [...games.filter((entry) => entry.type !== 'akinator'), game],
    gameManager,
    db,
    cooldownMs: 0,
  });
  const send = (text) => router.handle({
    transport: {
      sendText: async (_jid, message) => sent.push(message),
      sendImage: async (_jid, _image, message) => sent.push(message),
    },
    groupJid: 'router-akinator@g.us',
    senderJid: OWNER,
    senderName: 'Jogador',
    text,
    isGroup: true,
    isAdmin: async () => true,
  });

  db.setGroupSettings('router-akinator@g.us', { allow_individual: 0 });
  await send('!akinator');
  assert.match(sent.at(-1), /jogos individuais estão desativados/);
  assert.equal(gameManager.has('router-akinator@g.us'), false);

  db.setGroupSettings('router-akinator@g.us', { allow_individual: 1 });
  await send('!aki');
  assert.equal(gameManager.get('router-akinator@g.us')?.ownerId, OWNER);
  await send('!parar');
  assert.equal(gameManager.has('router-akinator@g.us'), false);
  assert.match(sent.at(-1), /Partida de Akinator encerrada/);
  await send('!jogos');
  assert.match(sent.at(-1), /Akinator[\s\S]*!akinator/);
  await send('!ajuda');
  assert.match(sent.at(-1), /!akinator —.*Akinator/);
  db.close();
});
