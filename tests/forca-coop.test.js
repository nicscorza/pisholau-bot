import test from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../src/core/router.js';
import { GameManager } from '../src/core/gameManager.js';
import { createDatabase } from '../src/db/database.js';
import { forcaGame } from '../src/games/forca.js';

const GROUP = 'forca-coop@g.us';
const ADMIN = 'admin@s.whatsapp.net';
const PLAYER = 'player@s.whatsapp.net';

const termoGame = {
  type: 'termo',
  mode: 'solo',
  name: 'Termo',
  startCommands: ['termo'],
  commands: [],
  async start() {},
};

test('Forca respeita coopMode, aceita palpites de todos e convive com jogo individual em paralelo', async () => {
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const sent = [];
  const router = createRouter({
    games: [forcaGame, termoGame],
    gameManager,
    db,
    cooldownMs: 0,
  });
  let messageId = 0;
  const send = (text, senderJid = PLAYER, { admin = false } = {}) => router.handle({
    transport: {
      sendText: async (_jid, message, mentions = []) => (sent.push({ type: 'text', message, mentions }), true),
      sendImage: async (_jid, _image, caption, mentions = []) =>
        (sent.push({ type: 'image', message: caption, mentions }), true),
      react: async () => true,
    },
    groupJid: GROUP,
    senderJid,
    senderName: senderJid === PLAYER ? 'Bia' : 'Admin',
    text,
    key: { id: ++messageId },
    isGroup: true,
    isAdmin: async () => admin,
  });

  try {
    await send('!ajuda');
    const help = sent.at(-1).message;
    assert.match(help, /Cooperativos:[\s\S]*• !forca[\s\S]*Individuais:[\s\S]*• !termo/);

    await send('!coop off', ADMIN, { admin: true });
    await send('!forca', ADMIN, { admin: true });
    assert.match(sent.at(-1).message, /jogos cooperativos estão desativados/);

    await send('!coop admin', ADMIN, { admin: true });
    await send('!forca');
    assert.match(sent.at(-1).message, /liberados apenas para admins/);

    await send('!coop on', ADMIN, { admin: true });
    await send('!forca');
    const session = gameManager.getCooperative(GROUP);
    assert.equal(session?.type, 'forca');
    assert.equal(session?.ownerId, null);
    assert.equal(session?.mode, 'coop');
    assert.ok(!sent.at(-1).message.includes('@'));

    await send('!termo');
    assert.equal(gameManager.getPlayerSession(GROUP, PLAYER)?.type, 'termo');
    assert.equal(gameManager.getCooperative(GROUP)?.type, 'forca');

    const letter = session.state.normalizedWord.match(/[a-z]/)?.[0];
    assert.ok(letter);
    await send(letter);
    assert.ok(session.state.guessedLetters.has(letter));

    await send(session.state.word);
    assert.equal(gameManager.getCooperative(GROUP), null);
    assert.ok(db.getProfile(GROUP, PLAYER).coins >= 75 && db.getProfile(GROUP, PLAYER).coins <= 100);
    assert.equal(db.getProfile(GROUP, PLAYER).xp, 1); // 1 XP pela mensagem fora de comando; jogo não dá XP
    assert.match(sent.at(-1).message, /Bia\* acertou a palavra inteira/);
  } finally {
    gameManager.endAll();
    db.close();
  }
});
