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
    const warningDelays = session.turn.warnings.map(({ atMs }) => atMs);
    assert.deepEqual(warningDelays, [30_000, 45_000]);

    await Promise.all(session.turn.warnings.map(({ fn }) => fn()));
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
    const turn = session.turn;
    await garticGame.onMessage({ ...ctx, text: round.entry.resposta }, session);

    assert.ok(turn.timers.every((timer) =>
      session.timers.find(({ handle }) => handle === timer).cleared));
    for (const { fn } of turn.warnings) await fn();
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
    turn: null,
    deliver(send) {
      return Promise.resolve(send()).then((result) => result === false ? 'failed' : 'sent');
    },
    setTimeout(callback, delay) {
      const handle = { callback, delay };
      this.timers.push({ handle, delay, cleared: false });
      return handle;
    },
    clearTimer(handle) {
      const timer = this.timers.find(({ handle: scheduled }) => scheduled === handle);
      if (timer) timer.cleared = true;
    },
    startTurn(ms, onExpire, { warnings = [] } = {}) {
      this.stopTurn();
      this.turn = { ms, onExpire, warnings, timers: [] };
      for (const { atMs, fn } of warnings) {
        if (atMs > 0) this.turn.timers.push(this.setTimeout(fn, atMs));
      }
      this.turn.timers.push(this.setTimeout(onExpire, ms));
    },
    stopTurn() {
      for (const timer of this.turn?.timers ?? []) this.clearTimer(timer);
      this.turn = null;
    },
    end() {
      if (this.ended) return null;
      this.ended = true;
      return this;
    },
  };
}
