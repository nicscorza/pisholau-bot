import test from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../src/core/router.js';
import { GameManager } from '../src/core/gameManager.js';
import { createDatabase } from '../src/db/database.js';

const GROUP = 'prefix-test@g.us';
const SENDER = '5511999999999@s.whatsapp.net';

test('prefixo personalizado do grupo substitui o global imediatamente e aparece no menu de ajuda', async () => {
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const sent = [];
  const context = {
    transport: { sendText: async (_jid, text) => (sent.push(text), true) },
    groupJid: GROUP,
    senderJid: SENDER,
    senderName: 'Admin',
    isGroup: true,
    isAdmin: async () => true,
  };
  const firstRouter = createRouter({ games: [], gameManager, db, cooldownMs: 0 });

  try {
    assert.equal(db.getGroupPrefix(GROUP), null);
    await firstRouter.handle({ ...context, text: '!prefixo /' });
    assert.equal(db.getGroupPrefix(GROUP), '/');
    assert.match(sent.at(-1), /Prefixo deste grupo alterado para \*\/\*/);

    // Sem restart: /ajuda já executa e o menu inteiro usa o prefixo ativo.
    const beforeHelp = sent.length;
    await firstRouter.handle({ ...context, text: '/ajuda' });
    assert.equal(sent.length, beforeHelp + 1);
    const help = sent.at(-1);
    assert.match(help, /• \/jogos — jogos, ajudas e rankings/);
    assert.match(help, /• \/figurinhas — figurinhas e modos de corte/);
    assert.match(help, /• \/economia — moedas, loja, fichas e temas/);
    assert.match(help, /• \/gartic — acertem os desenhos em grupo/);
    assert.match(help, /• \/ajuda — mostra o menu principal/);
    assert.doesNotMatch(help, /!(?:jogos|figurinhas|economia|gartic|ajuda)\b/);

    // Submenu de categoria também usa o prefixo personalizado.
    await firstRouter.handle({ ...context, text: '/figurinhas' });
    assert.match(sent.at(-1), /\/fig — cria figurinha/);
    assert.doesNotMatch(sent.at(-1), /!fig\b/);

    // O prefixo global deixa de responder neste grupo (inclusive com menção à IA).
    const beforeGlobal = sent.length;
    await firstRouter.handle({ ...context, text: '!ajuda' });
    await firstRouter.handle({ ...context, text: '!prefixo #', isBotMentioned: true });
    assert.equal(sent.length, beforeGlobal);
    assert.equal(db.getGroupPrefix(GROUP), '/');

    // O novo roteador representa o bot readicionado ao mesmo grupo.
    const rejoinedRouter = createRouter({ games: [], gameManager, db, cooldownMs: 0 });
    const beforeRejoined = sent.length;
    await rejoinedRouter.handle({ ...context, text: '/ajuda' });
    assert.equal(sent.length, beforeRejoined + 1);
    assert.match(sent.at(-1), /• \/jogos/);

    await rejoinedRouter.handle({ ...context, text: '/prefixo $' });
    assert.equal(db.getGroupPrefix(GROUP), '$');
    const beforeNewPrefix = sent.length;
    await rejoinedRouter.handle({ ...context, text: '$ajuda' });
    assert.equal(sent.length, beforeNewPrefix + 1);
    assert.match(sent.at(-1), /• \$jogos/);
    await rejoinedRouter.handle({ ...context, text: '/ajuda' });
    await rejoinedRouter.handle({ ...context, text: '!ajuda' });
    assert.equal(sent.length, beforeNewPrefix + 1);
  } finally {
    gameManager.endAll();
    db.close();
  }
});

test('prefixo continua liberado para admins do grupo (não é exclusivo do dono)', async () => {
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const sent = [];
  const router = createRouter({ games: [], gameManager, db, cooldownMs: 0 });
  const send = (text, { admin = false } = {}) => router.handle({
    transport: { sendText: async (_jid, message) => (sent.push(message), true) },
    groupJid: GROUP,
    senderJid: SENDER,
    senderName: 'Pessoa',
    isGroup: true,
    text,
    isAdmin: async () => admin,
  });
  try {
    await send('!prefixo /', { admin: false });
    assert.equal(db.getGroupPrefix(GROUP), null);
    assert.match(sent.at(-1), /Apenas administradores/);

    await send('!prefixo /', { admin: true });
    assert.equal(db.getGroupPrefix(GROUP), '/');
    assert.match(sent.at(-1), /alterado para \*\/\*/);
  } finally {
    gameManager.endAll();
    db.close();
  }
});
