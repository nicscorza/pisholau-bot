process.env.GARTIC_TIME_SCALE = '1';

import test from 'node:test';
import assert from 'node:assert/strict';

const { createDatabase } = await import('../src/db/database.js');
const { garticGame } = await import('../src/games/gartic/index.js');

test('avisos automáticos são enviados 30 e 15 segundos antes do fim da rodada', async () => {
  const { ctx, sent, db } = createContext('g-warning@g.us');
  const session = createManualSession('g-warning@g.us');
  try {
    await garticGame.start(ctx, session);
    const round = session.data.round;
    const warningDelays = round.warningTimers.map((timer) =>
      session.timers.find(({ handle }) => handle === timer).delay);
    assert.deepEqual(warningDelays, [30_000, 45_000]);

    await Promise.all(round.warningTimers.map((timer) => timer.callback()));
    assert.deepEqual(
      sent.filter((message) => message.startsWith('⏳ Faltam')),
      ['⏳ Faltam 30 segundos!', '⏳ Faltam 15 segundos!'],
    );
  } finally {
    db.close();
  }
});

test('acertar cancela os avisos pendentes da rodada', async () => {
  const { ctx, sent, db } = createContext('g-warning-cancel@g.us');
  const session = createManualSession('g-warning-cancel@g.us');
  try {
    await garticGame.start(ctx, session);
    const round = session.data.round;
    await garticGame.onMessage({ ...ctx, text: round.entry.resposta }, session);

    assert.ok(round.warningTimers.every((timer) =>
      session.timers.find(({ handle }) => handle === timer).cleared));
    for (const timer of round.warningTimers) {
      if (!session.timers.find(({ handle }) => handle === timer).cleared) await timer.callback();
    }
    assert.equal(sent.some((message) => message.startsWith('⏳ Faltam')), false);
  } finally {
    db.close();
  }
});

function createContext(groupJid) {
  const db = createDatabase(':memory:');
  const sent = [];
  const ctx = {
    db,
    groupJid,
    senderJid: 'ana@s.whatsapp.net',
    senderName: 'Ana',
    key: { id: 'test' },
    transport: {
      sendText: async (_jid, text) => (sent.push(text), true),
      sendImage: async () => true,
      react: async () => true,
    },
  };
  return { ctx, sent, db };
}

function createManualSession(groupJid) {
  return {
    groupJid,
    ended: false,
    data: null,
    timers: [],
    setTimeout(callback, delay) {
      const handle = { callback, delay };
      this.timers.push({ handle, delay, cleared: false });
      return handle;
    },
    clearTimer(handle) {
      const timer = this.timers.find(({ handle: scheduled }) => scheduled === handle);
      if (timer) timer.cleared = true;
    },
    end() {
      if (this.ended) return null;
      this.ended = true;
      return this;
    },
  };
}
