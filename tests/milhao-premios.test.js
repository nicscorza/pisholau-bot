import test from 'node:test';
import assert from 'node:assert/strict';
import { GameManager } from '../src/core/gameManager.js';
import { createDatabase } from '../src/db/database.js';
import { milhaoGame } from '../src/games/milhao.js';

function match(onText, db = { recordTipProgress: () => null }) {
  const session = new GameManager().create('g@g.us', 'milhao');
  const sent = [];
  const ctx = {
    db,
    groupJid: 'g@g.us',
    senderJid: 'p@s.whatsapp.net',
    senderName: 'P',
    transport: {
      async sendText(_jid, text) {
        sent.push(text);
        await onText?.(text, ctx, session);
        return true;
      },
    },
  };
  return { ctx, session, sent };
}

const answer = (session) => String.fromCharCode(65 + session.data.question.correctIndex);

test('parar paga somente o que já foi garantido', async () => {
  const { ctx, session, sent } = match();
  await milhaoGame.start(ctx, session);
  assert.match(sent.at(-1), /Parar: R\$ 0 {2}· {2}❌ Errar: R\$ 0/);
  await milhaoGame.onMessage({ ...ctx, text: answer(session) }, session);
  assert.match(sent.at(-1), /VALENDO R\$ 2\.000/);
  assert.match(sent.at(-1), /Parar: R\$ 1\.000 {2}· {2}❌ Errar: R\$ 500/);
  await milhaoGame.onStop(ctx, session);
  assert.match(sent.at(-1), /conquistado:\* R\$ 1\.000/);
  assert.match(sent.at(-1), /Recompensa em moedas:\* 38 moedas/);
  assert.match(sent.at(-1), /fictícios/i);
});

test('parar durante a pausa após acertar paga o valor recém-garantido', async () => {
  const { ctx, session, sent } = match(async (text, context, current) => {
    if (text.includes('CERTA RESPOSTA')) await milhaoGame.onStop(context, current);
  });
  await milhaoGame.start(ctx, session);
  await milhaoGame.onMessage({ ...ctx, text: answer(session) }, session);
  assert.match(sent.at(-1), /conquistado:\* R\$ 1\.000/);
});

test('Show do Milhão escala a recompensa em moedas de 20 a 300 conforme o progresso', async () => {
  const db = createDatabase(':memory:');
  const { ctx, session, sent } = match(null, db);
  const originalTimeout = globalThis.setTimeout;
  session.startTurn = () => {};
  globalThis.setTimeout = (callback, ...args) => {
    queueMicrotask(() => callback(...args));
    return 0;
  };

  try {
    await milhaoGame.start(ctx, session);
    const startMsg = sent.find((text) => text.includes('SHOW DO MILHÃO'));
    assert.match(startMsg, /R\$.*fictícios/i);
    assert.match(startMsg, /não entram no saldo real/i);
    assert.match(startMsg, /20 a 300 moedas/);

    for (let question = 0; question < 16; question++) {
      const expectedBalance = Math.round(20 + ((question + 1) / 16) * 280);
      await milhaoGame.onMessage({ ...ctx, text: answer(session) }, session);
      assert.equal(db.getProfile(ctx.groupJid, ctx.senderJid).coins, expectedBalance);
    }
    assert.equal(db.getProfile(ctx.groupJid, ctx.senderJid).coins, 300);
    assert.equal(db.getProfile(ctx.groupJid, ctx.senderJid).xp, 0);
    assert.match(sent.at(-1), /GANHAR O MILHÃO/i);
    assert.match(sent.at(-1), /\+300 moedas/);
    assert.match(sent.at(-1), /fictícios/i);
    assert.match(sent.at(-1), /não entram no saldo real/i);
  } finally {
    globalThis.setTimeout = originalTimeout;
    session.end();
    db.close();
  }
});

test('derrota no Show do Milhão deixa claro que os R$ são fictícios', async () => {
  const db = createDatabase(':memory:');
  const { ctx, session, sent } = match(null, db);
  session.startTurn = () => {};
  try {
    await milhaoGame.start(ctx, session);
    const correct = session.data.question.correctIndex;
    const wrong = (correct + 1) % 4;
    await milhaoGame.onMessage({ ...ctx, text: String.fromCharCode(65 + wrong) }, session);
    assert.match(sent.at(-1), /Resposta errada/);
    assert.match(sent.at(-1), /fictícios/i);
    assert.match(sent.at(-1), /não entram no saldo real/i);
  } finally {
    session.end();
    db.close();
  }
});
