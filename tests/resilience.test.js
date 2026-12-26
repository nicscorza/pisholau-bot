import test from 'node:test';
import assert from 'node:assert/strict';
import { createResilience } from '../src/core/resilience.js';
import { GameManager } from '../src/core/gameManager.js';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function setup() {
  const gameManager = new GameManager();
  const sent = [];
  const transport = {
    sendText: async (jid, text) => (sent.push({ jid, text }), true),
  };
  const game = {
    type: 'gartic',
    commands: ['dica', 'pular'],
    resume: async () => {},
  };
  const resilience = createResilience({
    games: [game],
    gameManager,
    handle: async () => {},
    getPrefix: () => '!',
    quietMs: 0,
  });
  return { gameManager, sent, transport, resilience };
}

test('aviso de reconexão não é enviado em grupo sem menção/reply ao bot', async () => {
  const { gameManager, sent, resilience } = setup();
  const session = gameManager.create('quiet@g.us', 'gartic', { mode: 'coop' });
  session.ctx = { transport: { sendText: async () => true }, groupJid: 'quiet@g.us' };
  session.startTurn(60_000, () => {});

  resilience.disconnected();
  resilience.synced();
  resilience.reconnected();
  await wait(30);
  assert.equal(sent.some(({ text }) => text.includes('conexão caiu')), false);
  session.end();
});

test('aviso de reconexão é enviado uma vez por grupo que interagiu com o bot', async () => {
  const { gameManager, sent, transport, resilience } = setup();
  const first = gameManager.create('group@g.us', 'gartic', { mode: 'solo', ownerId: 'a@s.whatsapp.net' });
  const second = gameManager.create('group@g.us', 'gartic', { mode: 'solo', ownerId: 'b@s.whatsapp.net' });
  for (const session of [first, second]) {
    session.ctx = { transport, groupJid: 'group@g.us' };
    session.startTurn(60_000, () => {});
  }
  const ctx = {
    transport,
    groupJid: 'group@g.us',
    senderJid: 'a@s.whatsapp.net',
    text: 'Pisholau',
    key: { id: 'mention-1' },
    isGroup: true,
    isBotMentioned: true,
  };
  await resilience.receive(ctx, 'notify');

  resilience.disconnected();
  resilience.synced();
  resilience.reconnected();
  await wait(30);
  const notices = sent.filter(({ text }) => text.includes('conexão caiu'));
  assert.equal(notices.length, 1);
  assert.equal(notices[0].jid, 'group@g.us');
  gameManager.endAll();
});

test('aviso de reconexão só vai para o grupo que teve interação', async () => {
  const { gameManager, sent, transport, resilience } = setup();
  const quiet = gameManager.create('quiet-2@g.us', 'gartic', { mode: 'coop' });
  const active = gameManager.create('active@g.us', 'gartic', { mode: 'coop' });
  for (const session of [quiet, active]) {
    session.ctx = { transport, groupJid: session.groupJid };
    session.startTurn(60_000, () => {});
  }
  await resilience.receive({
    transport,
    groupJid: 'active@g.us',
    senderJid: 'a@s.whatsapp.net',
    text: 'Pisholau',
    key: { id: 'mention-2' },
    isGroup: true,
    isReplyToBot: true,
  }, 'notify');

  resilience.disconnected();
  resilience.synced();
  resilience.reconnected();
  await wait(30);
  assert.deepEqual(
    sent.filter(({ text }) => text.includes('conexão caiu')).map(({ jid }) => jid),
    ['active@g.us'],
  );
  gameManager.endAll();
});
