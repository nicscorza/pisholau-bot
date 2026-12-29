import test from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../src/core/router.js';
import { GameManager } from '../src/core/gameManager.js';
import { createDatabase } from '../src/db/database.js';

const GROUP = 'prefix-test@g.us';
const SENDER = '5511999999999@s.whatsapp.net';

test('prefixo de grupo atualizado continua válido após readição do bot e ! segue funcionando', async () => {
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const sent = [];
  const context = {
    transport: { sendText: async (_jid, text) => (sent.push(text), true) },
    groupJid: GROUP,
    senderJid: SENDER,
    isGroup: true,
    isAdmin: async () => true,
  };
  const firstRouter = createRouter({ games: [], gameManager, db, cooldownMs: 0 });

  try {
    assert.equal(db.getGroupPrefix(GROUP), null);
    await firstRouter.handle({ ...context, text: '!prefixo #' });
    assert.equal(db.getGroupPrefix(GROUP), '#');

    // O novo roteador representa o bot readicionado ao mesmo grupo.
    const rejoinedRouter = createRouter({ games: [], gameManager, db, cooldownMs: 0 });
    const beforeHelp = sent.length;
    await rejoinedRouter.handle({ ...context, text: '#ajuda' });
    assert.equal(sent.length, beforeHelp + 1);
    // Comandos iniciados por "!" continuam aceitos como prefixo padrão.
    await rejoinedRouter.handle({ ...context, text: '!ajuda' });
    assert.equal(sent.length, beforeHelp + 2);

    await rejoinedRouter.handle({ ...context, text: '#prefixo $' });
    assert.equal(db.getGroupPrefix(GROUP), '$');
    const beforeNewPrefixHelp = sent.length;
    await rejoinedRouter.handle({ ...context, text: '$ajuda' });
    assert.equal(sent.length, beforeNewPrefixHelp + 1);
    await rejoinedRouter.handle({ ...context, text: '!ajuda' });
    assert.equal(sent.length, beforeNewPrefixHelp + 2);
    await rejoinedRouter.handle({ ...context, text: '#ajuda' });
    assert.equal(sent.length, beforeNewPrefixHelp + 2);
  } finally {
    gameManager.endAll();
    db.close();
  }
});
