import test from 'node:test';
import assert from 'node:assert/strict';
import { setConnectionAwareTimeout } from '../src/games/shared/connectionTimeout.js';

test('timeout de jogo é reagendado enquanto o transporte está desconectado', async () => {
  let connected = false;
  let ended = false;
  let calls = 0;
  const timers = [];
  const session = {
    ended: false,
    setTimeout(callback, delay) {
      const timer = { callback, delay };
      timers.push(timer);
      return timer;
    },
  };
  const ctx = { transport: { isConnected: () => connected } };

  setConnectionAwareTimeout(ctx, session, () => {
    calls++;
    ended = true;
  }, 60_000);

  assert.equal(timers[0].delay, 60_000);
  await timers[0].callback();
  assert.equal(calls, 0);
  assert.equal(ended, false);
  assert.equal(timers[1].delay, 15_000);

  connected = true;
  await timers[1].callback();
  assert.equal(calls, 1);
  assert.equal(ended, true);
});
