import test from 'node:test';
import assert from 'node:assert/strict';
import { GameManager } from '../src/core/gameManager.js';

test('prazo é pausado e retomado; timeout verifica a conexão antes de encerrar', async () => {
  let alive = false;
  let ended = false;
  const timers = [];
  const gameManager = new GameManager();
  const session = gameManager.create('timeout@g.us', 'test');
  gameManager.graceMs = 0;
  gameManager.checkAlive = async () => alive;
  session.setTimeout = (callback, delay) => {
    const timer = { callback, delay, cleared: false };
    timers.push(timer);
    return timer;
  };
  session.clearTimer = (timer) => {
    timer.cleared = true;
  };

  const expire = () => {
    ended = true;
  };
  session.startTurn(60_000, expire);
  gameManager.pauseAll();
  assert.equal(timers[0].cleared, true);
  assert.equal(session.needsResume, true);

  gameManager.resume = async (resumed) => resumed.startTurn(60_000, expire, { keepOpenedAt: true });
  gameManager.online = true;
  session.startTurn(60_000, expire, { keepOpenedAt: true });
  await timers[1].callback();
  assert.equal(ended, false);
  assert.equal(session.needsResume, true);
  assert.equal(timers[2].delay, 3_000);

  alive = true;
  await timers[2].callback();
  await timers[3].callback();
  assert.equal(ended, true);
});
