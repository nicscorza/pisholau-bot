// Testes do modo sobrevivência (tempos acelerados). O env precisa ser definido ANTES do import do Gartic.
process.env.GARTIC_TIME_SCALE = '0.02'; // rodada = 1,2s · intervalo = 60ms · pausa = 16ms

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

const reportDir = await mkdtemp(path.join(os.tmpdir(), 'gartic-reports-'));
process.env.GARTIC_REPORTS_PATH = path.join(reportDir, 'gartic_reports.json');
after(() => rm(reportDir, { recursive: true, force: true }));

const { createDatabase } = await import('../src/db/database.js');
const { GameManager } = await import('../src/core/gameManager.js');
const { createRouter } = await import('../src/core/router.js');
const { games } = await import('../src/games/index.js');
const { loadWords } = await import('../src/games/gartic/index.js');

function setup(group, { cooldownMs = 0, sendImage } = {}) {
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const router = createRouter({ games, gameManager, db, prefix: '!', cooldownMs });
  const sent = [];
  const imagePaths = [];
  const reactions = [];
  const imageKeys = [];
  let imageId = 0;
  const transport = {
    sendText: async (_j, text) => (sent.push(text), true),
    sendImage: async (_j, imagePath, caption) => {
      imagePaths.push(imagePath);
      sent.push(`[img] ${caption}`);
      return sendImage?.();
    },
    async sendImageAndGetKey(jid, imagePath, caption) {
      const result = await this.sendImage(jid, imagePath, caption);
      if (result === false) return false;
      const key = { id: `gartic-image-${++imageId}`, fromMe: true };
      imageKeys.push(key);
      return key;
    },
    react: async (_j, _k, emoji) => (reactions.push(emoji), true),
  };
  let id = 0;
  const say = (user, text, { admin = false, quotedKey = null } = {}) =>
    router.handle({
      transport,
      groupJid: group,
      senderJid: `${user}@s.whatsapp.net`,
      senderName: user,
      text,
      key: { id: ++id },
      quotedKey,
      isGroup: true,
      isAdmin: async () => admin,
    });
  const waitFor = async (cond, ms = 3000) => {
    const t0 = Date.now();
    while (!cond()) {
      if (Date.now() - t0 > ms) throw new Error('timeout no teste');
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const round = () => gameManager.get(group)?.data.round;
  const readyRound = async (prevId = 0) => {
    await waitFor(() => round()?.ready && round().id > prevId);
    return round();
  };
  return { db, gameManager, sent, imagePaths, imageKeys, reactions, say, waitFor, round, readyRound };
}

test('carrega as seis categorias usando pt e imagens existentes por slug', () => {
  const words = loadWords();
  const expected = ['objetos', 'comidas', 'animais', 'lugares', 'profissoes', 'transportes'];
  assert.deepEqual([...new Set(words.map(({ categoria }) => categoria))].sort(), expected.sort());
  assert.ok(words.every(({ resposta, imagem }) => resposta && existsAsset(imagem)));
  assert.ok(words.some(({ resposta, categoria, imagem }) =>
    categoria === 'objetos' && resposta === 'Âncora' && imagem === 'desenhos/objetos/ancora.jpg'));
});

test('reportar exige responder à imagem e só aceita report depois que a rodada acaba', async () => {
  const t = setup('g-report@g.us');
  await t.say('ana', '!reportar');
  assert.ok(t.sent.at(-1).includes('Responda diretamente à imagem'));

  await t.say('ana', '!gartic');
  const round = await t.readyRound();
  assert.equal(Buffer.isBuffer(t.imagePaths[0]), true);
  assert.ok(existsAsset(round.entry.imagem));
  const metadata = await sharp(t.imagePaths[0]).metadata();
  assert.equal(metadata.width, 1024);
  assert.equal(metadata.height, 1024);
  const imageIndex = t.sent.findIndex((message) => message.startsWith('[img] '));
  assert.equal(t.sent[imageIndex], '[img] ');
  assert.equal(
    t.sent[imageIndex + 1],
    `🎨 *GARTIC — Rodada ${round.id}* | 🔥 0\n` +
      '⏱️ 1s · 💡 Dicas: 3/3 · ⏭️ Pulos: 3/3\n' +
      '🪙 +15 moedas por acerto — digite a resposta!\n\n' +
      '⚠️ _Desenho/resposta sem sentido? Depois que a rodada acabar, responda esta imagem com *!reportar*_',
  );

  await t.say('bia', '!reportar traço sem sentido', { quotedKey: t.imageKeys[0] });
  assert.match(t.sent.at(-1), /depois que a rodada acabar/);
  await t.say('ana', '!parar', { admin: true });
  await t.say('bia', '!reportar traço sem sentido', { quotedKey: t.imageKeys[0] });
  await t.say('caio', '!reportar', { quotedKey: t.imageKeys[0] });

  const reports = JSON.parse(await readFile(process.env.GARTIC_REPORTS_PATH, 'utf8'));
  assert.equal(reports.length, 2);
  assert.equal(reports[0].chatId, 'g-report@g.us');
  assert.equal(reports[0].user, 'bia@s.whatsapp.net');
  assert.equal(reports[0].arquivo, round.entry.imagem);
  assert.equal(reports[0].palavra, round.entry.resposta);
  assert.equal(reports[0].motivo, 'traço sem sentido');
  assert.ok(Number.isFinite(Date.parse(reports[0].data)));
  assert.equal(reports[1].motivo, 'sem motivo informado');
  assert.equal(reports[1].arquivo, round.entry.imagem);
  assert.ok(t.sent.some((message) => message.includes('✅ Report registrado para revisão! Valeu pelo aviso.')));
  assert.ok(!t.sent.some((message) =>
    message.includes(round.entry.resposta) || message.includes(round.entry.imagem)));

  t.db.close();
});

test('rodadas com menos de 15 segundos não agendam avisos de tempo', async () => {
  const t = setup('g-short-round@g.us');
  await t.say('ana', '!gartic');
  await t.readyRound();
  const turn = t.gameManager.get('g-short-round@g.us').turn;
  assert.deepEqual(turn.warnings.filter(({ atMs }) => atMs > 0), []);
  assert.equal(turn.timers.length, 1); // somente o prazo final da rodada
  await t.say('ana', '!parar', { admin: true });
});

test('dois acertos simultâneos pontuam uma vez e avançam uma rodada', async () => {
  const t = setup('g1@g.us');
  await t.say('ana', '!gartic');
  const r1 = await t.readyRound();
  await Promise.all([t.say('ana', r1.entry.resposta), t.say('bia', r1.entry.resposta)]);
  assert.equal(t.gameManager.get('g1@g.us').data.solved, 1);
  assert.equal(t.db.getRanking('g1@g.us', 'gartic').length, 1); // só um jogador venceu uma rodada
  const r2 = await t.readyRound(r1.id); // exatamente uma próxima rodada
  assert.equal(r2.id, r1.id + 1);
  assert.notEqual(r2.entry.id, r1.entry.id);
  await t.say('ana', '!parar', { admin: true });
});

test('acerto que chega enquanto o envio da imagem termina não é descartado', async () => {
  let releaseImage;
  const imageDelivery = new Promise((resolve) => {
    releaseImage = resolve;
  });
  const t = setup('g7@g.us', { sendImage: () => imageDelivery });
  const start = t.say('ana', '!gartic');
  await t.waitFor(() => t.sent.some((message) => message.startsWith('[img]')));

  const round = t.round();
  assert.equal(round.ready, true);
  await t.say('bia', round.entry.resposta);
  assert.equal(t.db.getRanking('g7@g.us', 'gartic')[0].user_name, 'bia');

  releaseImage(true);
  await start;
  await t.readyRound(round.id);
  await t.say('ana', '!parar', { admin: true });
});

test('palpite correto não é bloqueado pelo cooldown de outro comando', async () => {
  const t = setup('g8@g.us', { cooldownMs: 60_000 });
  await t.say('ana', '!gartic');
  const round = await t.readyRound();
  await t.say('bia', '!ajuda');
  await t.say('bia', round.entry.resposta);

  assert.equal(t.db.getRanking('g8@g.us', 'gartic')[0].user_name, 'bia');
  await t.say('ana', '!parar', { admin: true });
});

test('!parar: não-admin é recusado; admin encerra e funciona na transição entre rodadas', async () => {
  const t = setup('g2@g.us');
  await t.say('ana', '!gartic');
  const r1 = await t.readyRound();
  await t.say('ana', r1.entry.resposta);
  await t.say('bia', '!parar', { admin: false });
  assert.ok(t.sent.some((s) => s.includes('Só admins')));
  assert.ok(t.gameManager.has('g2@g.us'));
  // ainda na transição (rodada fechada): admin consegue parar e nenhuma rodada nova nasce
  await t.say('ana', '!parar', { admin: true });
  assert.equal(t.gameManager.has('g2@g.us'), false);
  const count = t.sent.filter((s) => s.startsWith('[img]')).length;
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(t.sent.filter((s) => s.startsWith('[img]')).length, count);
  assert.ok(t.sent.some((s) => s.includes('FIM DA PARTIDA')));
  assert.equal(t.db.getRecord('g2@g.us', 'gartic').best_rounds, 1);
});

test('limites: 3 dicas e 3 pulos por partida; pular não encerra a partida', async () => {
  const t = setup('g3@g.us');
  const unlock = () => {
    t.gameManager.get('g3@g.us').openedAt = Date.now() - 60_000;
  };
  await t.say('ana', '!gartic');
  let r = await t.readyRound();
  for (let i = 1; i <= 3; i++) {
    unlock();
    await t.say('ana', '!pular');
    r = await t.readyRound(r.id);
  }
  assert.ok(t.gameManager.has('g3@g.us'));
  unlock();
  await t.say('ana', '!pular');
  assert.ok(t.sent.some((s) => s.includes('Não há mais pulos')));
  assert.equal(round(t).id, r.id); // continua na mesma rodada

  unlock();
  await t.say('ana', '!dica');
  assert.ok(t.sent.some((s) => s.includes('Categoria:') && /\(\d+ letras\)/.test(s)));
  assert.equal(t.gameManager.get('g3@g.us').data.hintsLeft, 2);
  assert.equal(round(t).hintLevel, 1);
  await t.say('ana', '!dica'); // só uma dica por rodada
  assert.match(t.sent.at(-1), /já teve sua dica/);
  assert.equal(t.gameManager.get('g3@g.us').data.hintsLeft, 2);
  await t.say('ana', '!parar', { admin: true });
});

test('ficha de pulo comprada é consumida após os pulos grátis do Gartic', async () => {
  const t = setup('g6@g.us');
  const ana = 'ana@s.whatsapp.net';
  t.db.addRewards('g6@g.us', ana, { coins: 40 });
  await t.say('ana', '!comprar pulo');
  assert.equal(t.db.getInventory('g6@g.us', ana).skips, 1);

  await t.say('ana', '!gartic');
  const unlock = () => {
    t.gameManager.get('g6@g.us').openedAt = Date.now() - 60_000;
  };
  let r = await t.readyRound();
  for (let i = 0; i < 3; i++) {
    unlock();
    await t.say('ana', '!pular');
    r = await t.readyRound(r.id);
  }
  unlock();
  await t.say('ana', '!pular');
  const next = await t.readyRound(r.id);

  assert.equal(next.id, r.id + 1);
  assert.equal(t.db.getInventory('g6@g.us', ana).skips, 0);
  assert.ok(t.sent.some((message) => message.includes('Ficha de pulo usada')));
  await t.say('ana', '!parar', { admin: true });
});


function round(t) {
  return t.round();
}

test('tempo esgotado encerra a partida, revela a resposta e salva o recorde', async () => {
  const t = setup('g4@g.us');
  await t.say('ana', '!gartic');
  const r1 = await t.readyRound();
  await t.say('ana', r1.entry.resposta);
  const r2 = await t.readyRound(r1.id);
  await t.waitFor(() => t.sent.some((m) => m.includes('FIM DA PARTIDA')), 4000); // r2 estoura o tempo
  assert.ok(t.sent.some((s) => s.includes('Tempo esgotado') && s.includes(r2.entry.resposta.toUpperCase())));
  const rec = t.db.getRecord('g4@g.us', 'gartic');
  assert.equal(rec.best_rounds, 1);
  assert.ok(t.sent.some((s) => s.includes('NOVO RECORDE')));
});

test('banco acabou: reseta o histórico e continua', async () => {
  const t = setup('g5@g.us');
  await t.say('ana', '!gartic');
  const r = await t.readyRound();
  for (const { resposta } of loadWords()) t.gameManager.get('g5@g.us').data.usedIds.add(resposta);
  await t.say('ana', r.entry.resposta);
  await t.readyRound(r.id);
  assert.ok(t.sent.some((s) => s.includes('Embaralhando')));
  await t.say('ana', '!parar', { admin: true });
});

test('recordes no banco: são separados por jogo e só sobem', () => {
  const db = createDatabase(':memory:');
  assert.equal(db.saveMatchResult('g', 'gartic', 5).newRoundsRecord, true);
  const lower = db.saveMatchResult('g', 'gartic', 3);
  assert.equal(lower.newRoundsRecord, false);
  assert.equal(db.getRecord('g', 'gartic').best_rounds, 5);
  assert.equal(db.getRecord('g', 'bandeira'), null);
  assert.equal(db.saveMatchResult('vazio', 'gartic', 0).newRoundsRecord, false);
  assert.equal(db.getRecord('vazio', 'gartic'), null);
});

function existsAsset(image) {
  return existsSync(new URL(`../assets/gartic/${image}`, import.meta.url));
}
