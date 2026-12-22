import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDatabase } from '../src/db/database.js';
import { GameManager } from '../src/core/gameManager.js';
import { createRouter } from '../src/core/router.js';
import { bandeiraGame } from '../src/games/bandeira.js';
import { recordGroupRound, recordSoloGame } from '../src/games/shared/tips.js';

const GROUP = 'tips@g.us';
const PLAYER = 'player@s.whatsapp.net';

function tipContext(db, sent) {
  return {
    db,
    groupJid: GROUP,
    prefix: '!',
    transport: {
      async sendText(_jid, text) {
        sent.push(text);
        return true;
      },
    },
  };
}

test('dicas contam rodadas e jogos individuais por grupo e rodam em ciclo persistente', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'pisholau-tips-'));
  const dbPath = path.join(directory, 'tips.db');
  const sent = [];
  let db = createDatabase(dbPath);
  let ctx = tipContext(db, sent);

  try {
    for (let i = 0; i < 15; i++) await recordGroupRound(ctx);
    assert.equal(sent.length, 0);

    db.close();
    db = createDatabase(dbPath);
    ctx = tipContext(db, sent);
    for (let i = 15; i < 30; i++) await recordGroupRound(ctx);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /!loja/);
    assert.match(sent[0], /!comprar <id>/);

    for (let i = 0; i < 30; i++) await recordGroupRound(ctx);
    assert.equal(sent.length, 2);
    assert.match(sent[1], /!comprar dica ou !comprar pulo/);
    assert.match(sent[1], /Gartic e Bandeiras/);

    for (let i = 0; i < 4; i++) await recordSoloGame(ctx, {});
    assert.equal(sent.length, 2);
    const finishedSession = {};
    await recordSoloGame(ctx, finishedSession);
    await recordSoloGame(ctx, finishedSession);
    assert.equal(sent.length, 3);
    assert.match(sent[2], /!tema <id>/);

    for (let i = 0; i < 5; i++) await recordSoloGame(ctx, {});
    assert.equal(sent.length, 4);
    assert.match(sent[3], /!individuais off/);
    assert.match(sent[3], /!coop admin/);

    for (let i = 0; i < 30; i++) await recordGroupRound(ctx);
    assert.equal(sent.length, 5);
    assert.match(sent[4], /!loja/);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('aliases de Bandeiras iniciam o jogo e dica/pulo sem partida citam os dois jogos', async () => {
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const starts = [];
  const sent = [];
  const game = {
    ...bandeiraGame,
    start: async (_ctx, session) => starts.push(session.groupJid),
  };
  const router = createRouter({ games: [game], gameManager, db, cooldownMs: 0 });

  try {
    assert.deepEqual(
      ['flag', 'flags', 'bandeira', 'bandeiras'].filter((alias) => game.startCommands.includes(alias)).sort(),
      ['bandeira', 'bandeiras', 'flag', 'flags'],
    );

    for (const [index, command] of ['!flag', '!flags', '!bandeira', '!bandeiras'].entries()) {
      await router.handle({
        transport: { sendText: async (_jid, text) => sent.push(text) },
        groupJid: `alias-${index}@g.us`,
        senderJid: PLAYER,
        senderName: 'Jogador',
        isGroup: true,
        isAdmin: async () => false,
        text: command,
      });
    }

    assert.equal(starts.length, 4);
    await router.handle({
      transport: { sendText: async (_jid, text) => sent.push(text) },
      groupJid: GROUP,
      senderJid: PLAYER,
      senderName: 'Jogador',
      isGroup: true,
      text: '!dica',
    });
    await router.handle({
      transport: { sendText: async (_jid, text) => sent.push(text) },
      groupJid: GROUP,
      senderJid: PLAYER,
      senderName: 'Jogador',
      isGroup: true,
      text: '!pular',
    });
    assert.equal(sent.filter((text) => text.includes('Gartic ou Bandeira')).length, 2);
  } finally {
    gameManager.endAll();
    db.close();
  }
});
