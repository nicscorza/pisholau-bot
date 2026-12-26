process.env.GARTIC_TIME_SCALE = '1';
process.env.GARTIC_REPORTS_PATH = `/tmp/gartic-reports-test-${process.pid}.json`;

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { after } from 'node:test';

await rm(process.env.GARTIC_REPORTS_PATH, { force: true });
const { createDatabase } = await import('../src/db/database.js');
const { GameManager } = await import('../src/core/gameManager.js');
const { garticGame } = await import('../src/games/gartic/index.js');

after(async () => {
  await rm(process.env.GARTIC_REPORTS_PATH, { force: true });
  await rm(`${process.env.GARTIC_REPORTS_PATH}.tmp`, { force: true });
});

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
      [
        '⏳ Faltam 30 segundos!\n' +
          '💡 *!dica* e ⏭️ *!pular* já estão liberados!\n' +
          '💡 Dicas: 3/3 · ⏭️ Pulos: 3/3 (na partida)\n' +
          '🎒 Fichas extras são individuais — dá para comprar dicas e pulos na loja (*!loja*).',
        '⏳ Faltam 15 segundos!',
      ],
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

test('report em resposta salva o desenho citado mesmo após a rodada avançar', async () => {
  const { ctx, sent, db } = createContext('g-report-quoted@g.us');
  const session = createManualSession('g-report-quoted@g.us');
  try {
    await garticGame.start(ctx, session);
    const firstRound = session.data.round;
    const firstMessageId = 'gartic-image-1';
    session.openedAt = Date.now() - 30_001;
    await garticGame.onCommand(ctx, 'pular', session);
    const nextRoundTimer = session.timers.findLast(({ delay }) => delay === 3_000);
    await nextRoundTimer.handle.callback();
    assert.notEqual(session.data.round.entry.imagem, firstRound.entry.imagem);

    await garticGame.onCommand(
      { ...ctx, quotedKey: { id: firstMessageId } },
      'reportar',
      null,
      ['imagem', 'incorreta'],
    );

    const reports = JSON.parse(await readFile(process.env.GARTIC_REPORTS_PATH, 'utf8'));
    assert.equal(reports.at(-1).arquivo, firstRound.entry.imagem);
    assert.equal(reports.at(-1).palavra, firstRound.entry.resposta);
    assert.equal(reports.at(-1).motivo, 'imagem incorreta');
    assert.equal(sent.at(-1), '✅ Report registrado para revisão! Valeu pelo aviso.');
    assert.ok(!sent.at(-1).includes(firstRound.entry.resposta));
    assert.ok(!sent.at(-1).includes(firstRound.entry.imagem));
  } finally {
    db.close();
  }
});

test('report sem resposta à imagem não escolhe uma rodada automaticamente', async () => {
  const { ctx, sent, db } = createContext('g-report-no-quote@g.us');
  try {
    await garticGame.onCommand(ctx, 'reportar', null);
    assert.match(sent.at(-1), /Responda diretamente à imagem/);

    await garticGame.onCommand(
      { ...ctx, quotedKey: { id: 'imagem-desconhecida' } },
      'reportar',
      null,
    );
    assert.match(sent.at(-1), /Não foi possível identificar essa imagem/);
  } finally {
    db.close();
  }
});

test('!dica e !pular só liberam depois de 30 segundos do início da rodada', async () => {
  const { ctx, sent, db } = createContext('g-unlock@g.us');
  const session = createManualSession('g-unlock@g.us');
  try {
    await garticGame.start(ctx, session);
    const round = session.data.round;
    await garticGame.onCommand(ctx, 'dica', session);
    assert.match(sent.at(-1), /só libera depois de 30 segundos/);
    await garticGame.onCommand(ctx, 'pular', session);
    assert.match(sent.at(-1), /só libera depois de 30 segundos/);
    assert.equal(session.data.hintsLeft, 3);
    assert.equal(session.data.skipsLeft, 3);
    assert.equal(round.closed, false);

    session.openedAt = Date.now() - 30_001;
    await garticGame.onCommand(ctx, 'dica', session);
    assert.match(sent.at(-1), /Categoria:/);
    assert.match(sent.at(-1), /\(\d+ letras\)/);
    assert.equal(session.data.hintsLeft, 2);
    assert.equal(round.hintLevel, 1);
    assert.equal(round.revealed.size, Math.min(2, Math.max(0, [...round.entry.resposta].filter((char) => /[\p{L}\p{N}]/u.test(char)).length - 1)));
  } finally {
    session.end();
    db.close();
  }
});

test('cada rodada só permite uma dica, mesmo com dicas restantes na partida', async () => {
  const { ctx, sent, db } = createContext('g-one-hint@g.us');
  const session = createManualSession('g-one-hint@g.us');
  try {
    await garticGame.start(ctx, session);
    session.openedAt = Date.now() - 30_001;
    await garticGame.onCommand(ctx, 'dica', session);
    await garticGame.onCommand(ctx, 'dica', session);
    assert.match(sent.at(-1), /já teve sua dica/);
    assert.equal(session.data.hintsLeft, 2);
  } finally {
    session.end();
    db.close();
  }
});

test('retomada após queda soma somente 15s ao tempo restante da rodada', async () => {
  const { ctx: baseCtx, db } = createContext('g-resume@g.us');
  const gameManager = new GameManager();
  const session = gameManager.create('g-resume@g.us', 'gartic', { mode: 'coop' });
  const ctx = { ...baseCtx, gameManager };
  session.ctx = ctx;
  try {
    await garticGame.start(ctx, session);
    const previousTurn = session.turn;
    assert.ok(previousTurn);
    gameManager.pauseAll();
    const remainingMs = previousTurn.remainingMs;
    assert.ok(Number.isFinite(remainingMs) && remainingMs > 0);
    assert.equal(session.needsResume, true);

    gameManager.online = true;
    await garticGame.resume(session.ctx, session);
    assert.equal(session.turn.ms, remainingMs + 15_000);
    assert.equal(session.needsResume, false);
  } finally {
    session.end();
    db.close();
  }
});

function createContext(groupJid) {
  const db = createDatabase(':memory:');
  const sent = [];
  let imageId = 0;
  const ctx = {
    db,
    groupJid,
    senderJid: 'ana@s.whatsapp.net',
    senderName: 'Ana',
    key: { id: 'test' },
    transport: {
      sendText: async (_jid, text) => (sent.push(text), true),
      sendImage: async () => true,
      sendImageAndGetKey: async () => ({ id: `gartic-image-${++imageId}`, fromMe: true }),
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
