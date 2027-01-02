import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/db/database.js';
import { GameManager } from '../src/core/gameManager.js';
import {
  createRouter,
  levelUpCoinsForLevel,
  MARRIAGE_COST,
} from '../src/core/router.js';
import {
  JOBS,
  MARKET_ASSETS,
  MARKET_INTERVAL_MS,
  MAX_BET,
} from '../src/data/economy.js';

const GROUP = 'economia-nova@g.us';
const OWNER = '5511999990000@s.whatsapp.net';
const ALICE = '5511999990001@s.whatsapp.net';
const BOB = '5511999990002@s.whatsapp.net';

process.env.OWNER_JID = OWNER;

function createHarness() {
  const db = createDatabase(':memory:');
  const sent = [];
  const gameManager = new GameManager();
  let seq = 1;
  const transport = {
    async sendText(_jid, text, mentions = []) {
      sent.push({ type: 'text', text, mentions });
      return true;
    },
    async sendImage(_jid, image, caption, mentions = []) {
      sent.push({ type: 'image', image, caption, mentions });
      return true;
    },
    async getProfilePictureUrl() {
      return null;
    },
    getBotIds: () => [],
    isConnected: () => true,
  };
  const router = createRouter({
    games: [],
    gameManager,
    db,
    cooldownMs: 0,
    xpCooldownMs: 0,
  });
  const send = (text, {
    senderJid = ALICE,
    senderName = 'Alice',
    mentionedJids = [],
    repliedJid = null,
  } = {}) => router.handle({
    transport,
    groupJid: GROUP,
    senderJid,
    senderName,
    mentionedJids,
    repliedJid,
    text,
    isGroup: true,
    key: { id: `k-${seq++}` },
    msg: { message: { conversation: text } },
  });
  return {
    db,
    sent,
    send,
    router,
    cleanup() {
      gameManager.endAll();
      db.close();
    },
  };
}

async function withRandom(value, run) {
  const original = Math.random;
  let index = 0;
  Math.random = typeof value === 'function'
    ? value
    : () => {
      if (Array.isArray(value)) {
        const current = value[Math.min(index, value.length - 1)];
        index += 1;
        return current;
      }
      return value;
    };
  try {
    return await run();
  } finally {
    Math.random = original;
  }
}

async function withFakeClock(initialTime, run) {
  const original = Date.now;
  let now = initialTime;
  Date.now = () => now;
  try {
    return await run((elapsedMs) => {
      now += elapsedMs;
    });
  } finally {
    Date.now = original;
  }
}

test('level-up paga 500 + (nível * 100) por nível cruzado, inclusive via !dar xp', async () => {
  assert.equal(levelUpCoinsForLevel(2), 700);
  assert.equal(levelUpCoinsForLevel(3), 800);
  assert.equal(levelUpCoinsForLevel(20), 2_500);

  const t = createHarness();
  try {
    // 0 -> 1100 XP cruza os níveis 2, 3 e 4: 700 + 800 + 900 = 2400 moedas.
    await t.send('!dar @alice moedas 0 xp 1100', {
      senderJid: OWNER,
      mentionedJids: [ALICE],
    });
    let profile = t.db.getProfile(GROUP, ALICE);
    assert.equal(profile.xp, 1_100);
    assert.equal(profile.coins, 2_400);
    assert.match(t.sent.at(-1).text, /Subiu 3 níveis/);
    assert.match(t.sent.at(-1).text, /\+2400 moedas/);

    // 1100 -> 1500 XP cruza o nível 5: 500 + 500 = 1000 moedas.
    await t.send('!dar @alice moedas 0 xp 400', {
      senderJid: OWNER,
      mentionedJids: [ALICE],
    });
    profile = t.db.getProfile(GROUP, ALICE);
    assert.equal(profile.xp, 1_500);
    assert.equal(profile.coins, 3_400);
    assert.match(t.sent.at(-1).text, /\+1000 moedas/);
  } finally {
    t.cleanup();
  }
});

test('empregos têm custos e faixas definidos, com bloqueio por nível, cooldown e crime', async () => {
  assert.deepEqual(
    JOBS.map(({ number, name, minLevel, cost, work, crime }) => ({
      number, name, minLevel, cost, work, crime,
    })),
    [
      { number: 1, name: 'Panfleteiro/Bico', minLevel: 1, cost: 0, work: [50, 100], crime: [200, 300] },
      { number: 2, name: 'Entregador de App', minLevel: 3, cost: 400, work: [120, 200], crime: [300, 450] },
      { number: 3, name: 'Barbeiro/Cabeleireiro', minLevel: 6, cost: 1_200, work: [250, 400], crime: [450, 700] },
      { number: 4, name: 'Chef de Restaurante', minLevel: 10, cost: 3_000, work: [450, 700], crime: [700, 1_100] },
      { number: 5, name: 'Dono de Franquia', minLevel: 15, cost: 7_500, work: [800, 1_200], crime: [1_100, 1_700] },
      { number: 6, name: 'Magnata/Herdeiro', minLevel: 20, cost: 18_000, work: [1_500, 2_200], crime: [1_800, 2_800] },
    ],
  );

  const t = createHarness();
  const base = Date.parse('2027-01-01T12:00:00.000Z');
  try {
    await withFakeClock(base, async (advance) => {
      await t.send('!empregos');
      const list = t.sent.at(-1).text;
      assert.match(list, /Panfleteiro\/Bico/);
      assert.match(list, /Entregador de App/);
      assert.match(list, /Magnata\/Herdeiro/);
      assert.match(list, /18\.?000|18000/);

      await t.send('!emprego entregador');
      assert.match(t.sent.at(-1).text, /exige nível \*3\*/);
      assert.equal(t.db.getProfile(GROUP, ALICE).job_id, 'panfleteiro');

      t.db.addRewards(GROUP, ALICE, { coins: 1_000, xp: 500 });

      await withRandom(0, () => t.send('!trabalhar'));
      assert.equal(t.db.getProfile(GROUP, ALICE).coins, 1_050);
      assert.match(t.sent.at(-1).text, /50 moedas/);
      assert.match(t.sent.at(-1).text, /Panfleteiro\/Bico/);

      await t.send('!trabalhar');
      assert.match(t.sent.at(-1).text, /Descanse/);
      assert.equal(t.db.getProfile(GROUP, ALICE).coins, 1_050);

      advance(30 * 60 * 1000);
      await withRandom(0, () => t.send('!trabalhar'));
      assert.equal(t.db.getProfile(GROUP, ALICE).coins, 1_100);

      await t.send('!emprego 2');
      assert.equal(t.db.getProfile(GROUP, ALICE).job_id, 'entregador');
      assert.equal(t.db.getProfile(GROUP, ALICE).coins, 700);
      assert.match(t.sent.at(-1).text, /Entregador de App/);

      advance(30 * 60 * 1000);
      await withRandom(0, () => t.send('!trabalhar'));
      assert.equal(t.db.getProfile(GROUP, ALICE).coins, 820);
      assert.match(t.sent.at(-1).text, /120 moedas/);

      await withRandom(0, () => t.send('!crime'));
      assert.equal(t.db.getProfile(GROUP, ALICE).coins, 1_120);
      assert.match(t.sent.at(-1).text, /Crime bem-sucedido/);
      assert.match(t.sent.at(-1).text, /\*300 moedas\*/);

      await t.send('!crime');
      assert.match(t.sent.at(-1).text, /Tente o crime de novo em \*1h\*/);

      advance(60 * 60 * 1000);
      await withRandom(0.6, () => t.send('!crime'));
      assert.equal(t.db.getProfile(GROUP, ALICE).coins, 964);
      assert.match(t.sent.at(-1).text, /Deu ruim/);
      assert.match(t.sent.at(-1).text, /Prejuízo: \*156 moedas\*/);

      // Sem saldo, a multa é limitada a zero e a carteira nunca fica negativa.
      await withRandom(0.6, () => t.send('!crime', { senderJid: BOB, senderName: 'Bob' }));
      assert.equal(t.db.getProfile(GROUP, BOB).coins, 0);
      assert.match(t.sent.at(-1).text, /Prejuízo: \*0 moedas\*/);
    });
  } finally {
    t.cleanup();
  }
});

test('banco protege do roubo, respeita cooldown e multa nunca deixa saldo negativo', async () => {
  const t = createHarness();
  const base = Date.parse('2027-01-02T12:00:00.000Z');
  try {
    await withFakeClock(base, async (advance) => {
      t.db.addRewards(GROUP, ALICE, { coins: 300, xp: 0 });
      t.db.addRewards(GROUP, BOB, { coins: 1_500, xp: 0 });

      await t.send('!depositar 200');
      assert.equal(t.db.getProfile(GROUP, ALICE).coins, 100);
      assert.equal(t.db.getProfile(GROUP, ALICE).bank_balance, 200);

      await t.send('!depositar tudo');
      assert.equal(t.db.getProfile(GROUP, ALICE).coins, 0);
      assert.equal(t.db.getProfile(GROUP, ALICE).bank_balance, 300);

      await t.send('!sacar 100');
      assert.equal(t.db.getProfile(GROUP, ALICE).coins, 100);
      assert.equal(t.db.getProfile(GROUP, ALICE).bank_balance, 200);

      await t.send('!sacar tudo');
      assert.equal(t.db.getProfile(GROUP, ALICE).coins, 300);
      assert.equal(t.db.getProfile(GROUP, ALICE).bank_balance, 0);

      await t.send('!depositar 1000', { senderJid: BOB, senderName: 'Bob' });
      assert.equal(t.db.getProfile(GROUP, BOB).coins, 500);
      assert.equal(t.db.getProfile(GROUP, BOB).bank_balance, 1_000);

      // Sucesso: leva 20% da carteira (100) e não encosta no banco.
      await withRandom(0, () => t.send('!roubar @bob', { mentionedJids: [BOB] }));
      assert.equal(t.db.getProfile(GROUP, ALICE).coins, 400);
      assert.equal(t.db.getProfile(GROUP, BOB).coins, 400);
      assert.equal(t.db.getProfile(GROUP, BOB).bank_balance, 1_000);
      assert.match(t.sent.at(-1).text, /\*100 moedas\*/);

      await t.send('!roubar @bob', { mentionedJids: [BOB] });
      assert.match(t.sent.at(-1).text, /recentemente/);
      assert.equal(t.db.getProfile(GROUP, ALICE).coins, 400);

      advance(60 * 60 * 1000);
      // Falha: paga multa de até 100 moedas para a vítima.
      await withRandom(0.99, () => t.send('!roubar @bob', { mentionedJids: [BOB] }));
      assert.equal(t.db.getProfile(GROUP, ALICE).coins, 300);
      assert.equal(t.db.getProfile(GROUP, BOB).coins, 500);
      assert.equal(t.db.getProfile(GROUP, BOB).bank_balance, 1_000);
      assert.match(t.sent.at(-1).text, /multa de \*100 moedas\*/);

      // Carteira zerada: a multa é 0 e o banco segue intacto.
      await t.send('!depositar tudo');
      assert.equal(t.db.getProfile(GROUP, ALICE).coins, 0);
      assert.equal(t.db.getProfile(GROUP, ALICE).bank_balance, 300);
      advance(60 * 60 * 1000);
      await withRandom(0.99, () => t.send('!roubar @bob', { mentionedJids: [BOB] }));
      assert.equal(t.db.getProfile(GROUP, ALICE).coins, 0);
      assert.equal(t.db.getProfile(GROUP, ALICE).bank_balance, 300);
      assert.equal(t.db.getProfile(GROUP, BOB).coins, 500);
      assert.match(t.sent.at(-1).text, /multa de \*0 moedas\*/);
    });
  } finally {
    t.cleanup();
  }
});

test('pix valida valor, destino e saldo; depósito e saque zero são bloqueados', async () => {
  const t = createHarness();
  try {
    t.db.addRewards(GROUP, ALICE, { coins: 500, xp: 0 });

    await t.send('!pix @bob 0', { mentionedJids: [BOB] });
    assert.match(t.sent.at(-1).text, /maior que zero/);
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 500);
    assert.equal(t.db.getProfile(GROUP, BOB).coins, 0);

    await t.send('!pix @alice 100', { mentionedJids: [ALICE] });
    assert.match(t.sent.at(-1).text, /para si mesmo/);
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 500);

    await t.send('!pix @bob 501', { mentionedJids: [BOB] });
    assert.match(t.sent.at(-1).text, /Saldo insuficiente/);
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 500);
    assert.equal(t.db.getProfile(GROUP, BOB).coins, 0);

    await t.send('!pix @bob 200', { mentionedJids: [BOB] });
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 300);
    assert.equal(t.db.getProfile(GROUP, BOB).coins, 200);
    assert.match(t.sent.at(-1).text, /Pix de \*200 moedas\*/);

    await t.send('!depositar 0');
    assert.match(t.sent.at(-1).text, /valor inteiro positivo/);
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 300);

    await t.send('!depositar 100');
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 200);
    assert.equal(t.db.getProfile(GROUP, ALICE).bank_balance, 100);

    await t.send('!sacar 0');
    assert.match(t.sent.at(-1).text, /valor inteiro positivo/);
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 200);
    assert.equal(t.db.getProfile(GROUP, ALICE).bank_balance, 100);
  } finally {
    t.cleanup();
  }
});

test('cara/coroa e slot pagam prêmios corretos e respeitam teto e saldo', async () => {
  const t = createHarness();
  try {
    t.db.addRewards(GROUP, ALICE, { coins: 1_000, xp: 0 });

    await withRandom(0, () => t.send('!cara 100'));
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 1_100);
    assert.match(t.sent.at(-1).text, /ganhou \*200 moedas\*/);

    await withRandom(0, () => t.send('!coroa 100'));
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 1_000);
    assert.match(t.sent.at(-1).text, /perdeu a aposta/);

    await withRandom(0, () => t.send('!slot 100'));
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 1_400);
    assert.match(t.sent.at(-1).text, /Três iguais/);
    assert.match(t.sent.at(-1).text, /500 moedas/);

    await withRandom([0, 0, 0.2], () => t.send('!slot 100'));
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 1_500);
    assert.match(t.sent.at(-1).text, /Dois iguais/);
    assert.match(t.sent.at(-1).text, /200 moedas/);

    await withRandom([0, 0.2, 0.4], () => t.send('!slot 100'));
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 1_400);
    assert.match(t.sent.at(-1).text, /Nenhuma combinação/);

    for (const command of ['!cara 5001', '!coroa 5001', '!slot 5001']) {
      await t.send(command);
      assert.match(t.sent.at(-1).text, new RegExp(`aposta máxima é de \\*${MAX_BET} moedas`));
    }
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 1_400);

    await t.send('!slot 0');
    assert.match(t.sent.at(-1).text, /valor inteiro positivo/);
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 1_400);

    await t.send('!cara 5000');
    assert.match(t.sent.at(-1).text, /moedas suficientes/);
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 1_400);
  } finally {
    t.cleanup();
  }
});

test('x1 exige aceite do alvo e distribui a aposta atomicamente', async () => {
  const t = createHarness();
  try {
    t.db.addRewards(GROUP, ALICE, { coins: 1_000, xp: 0 });
    t.db.addRewards(GROUP, BOB, { coins: 1_000, xp: 0 });

    await t.send('!x1 @bob 200', { mentionedJids: [BOB] });
    assert.match(t.sent.at(-1).text, /DESAFIO X1/);
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 1_000);
    assert.equal(t.db.getProfile(GROUP, BOB).coins, 1_000);

    await withRandom(0, () => t.send('!aceitar @alice', {
      senderJid: BOB,
      senderName: 'Bob',
      mentionedJids: [ALICE],
    }));
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 1_200);
    assert.equal(t.db.getProfile(GROUP, BOB).coins, 800);
    assert.match(t.sent.at(-1).text, /X1 RESOLVIDO/);
    assert.match(t.sent.at(-1).text, /\*400 moedas\*/);

    await t.send('!x1 @bob 100', { mentionedJids: [BOB] });
    await withRandom(0.99, () => t.send('!x1 aceitar', {
      senderJid: BOB,
      senderName: 'Bob',
    }));
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 1_100);
    assert.equal(t.db.getProfile(GROUP, BOB).coins, 900);

    await t.send('!x1 @alice 100', { mentionedJids: [ALICE] });
    assert.match(t.sent.at(-1).text, /a si mesmo/);

    await t.send('!x1 @bob 5001', { mentionedJids: [BOB] });
    assert.match(t.sent.at(-1).text, new RegExp(`aposta máxima é de \\*${MAX_BET} moedas`));
  } finally {
    t.cleanup();
  }
});

test('blackjack paga natural 2,5x, vitória 2x, empate e estouro, com uma mão por vez', async () => {
  const t = createHarness();
  try {
    t.db.addRewards(GROUP, ALICE, { coins: 1_000, xp: 0 });

    await t.send('!blackjack 5001');
    assert.match(t.sent.at(-1).text, new RegExp(`aposta máxima é de \\*${MAX_BET} moedas`));
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 1_000);

    await t.send('!blackjack 0');
    assert.match(t.sent.at(-1).text, /valor inteiro positivo/);
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 1_000);

    // Math.random fixo em 0 dá A♠ + K♣ para o jogador e Q♣ + J♣ para a banca.
    await withRandom(0, () => t.send('!blackjack 100'));
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 1_150);
    assert.match(t.sent.at(-1).text, /BLACKJACK NATURAL/);
    assert.match(t.sent.at(-1).text, /Recebeu \*250 moedas/);

    // 0.0965: jogador 6♠+5♠ (11), banca Q♣+J♣ (20), próxima carta 10♣.
    await withRandom(0.0965, () => t.send('!blackjack 100'));
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 1_050);
    await t.send('!blackjack 100');
    assert.match(t.sent.at(-1).text, /já tem uma partida de blackjack ativa/);
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 1_050);

    await t.send('!pedir');
    assert.match(t.sent.at(-1).text, /10♣/);
    assert.match(t.sent.at(-1).text, /\(21\)/);
    await t.send('!parar');
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 1_250);
    assert.match(t.sent.at(-1).text, /Você venceu/);
    assert.match(t.sent.at(-1).text, /Recebeu \*200 moedas/);

    // 0.184: jogador e banca empatam em 20; aposta devolvida.
    await withRandom(0.184, () => t.send('!blackjack 100'));
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 1_150);
    await t.send('!parar');
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 1_250);
    assert.match(t.sent.at(-1).text, /Empate/);
    assert.match(t.sent.at(-1).text, /Aposta devolvida: \*100 moedas/);

    // 0.021: jogador 2♠+K♣ (12), próxima carta 10♣ estoura em 22.
    await withRandom(0.021, () => t.send('!blackjack 100'));
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 1_150);
    await t.send('!pedir');
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 1_150);
    assert.match(t.sent.at(-1).text, /estourou/);
    assert.match(t.sent.at(-1).text, /Perdeu a aposta/);
  } finally {
    t.cleanup();
  }
});

test('Mini-Bolsa atualiza por hora, mantém faixas, notícias e nunca derruba o TES', () => {
  const t = createHarness();
  const base = Date.now();
  try {
    assert.deepEqual(
      MARKET_ASSETS.map(({ code }) => code),
      ['TES', 'LAN', 'FUT', 'PSC'],
    );

    const first = t.db.getMarket(base + 1_000, () => 0.5);
    assert.deepEqual(
      first.assets.map(({ code, price }) => [code, price]),
      [['TES', 100], ['LAN', 50], ['FUT', 25], ['PSC', 10]],
    );
    assert.ok(first.nextUpdateMs > 0 && first.nextUpdateMs <= MARKET_INTERVAL_MS);

    const updated = t.db.getMarket(base + MARKET_INTERVAL_MS + 1_000, () => 0.5);
    const byCode = Object.fromEntries(updated.assets.map((asset) => [asset.code, asset]));
    assert.ok(byCode.TES.variation >= 1 && byCode.TES.variation <= 3);
    assert.ok(byCode.TES.price > 100);
    assert.ok(byCode.LAN.variation >= -4 && byCode.LAN.variation <= 6);
    assert.ok(byCode.FUT.variation >= -10 && byCode.FUT.variation <= 14);
    assert.ok(byCode.PSC.variation >= -25 && byCode.PSC.variation <= 35);
    for (const asset of updated.assets) {
      assert.ok(asset.news && asset.news.length > 0);
      assert.notEqual(
        asset.updated_at,
        first.assets.find(({ code }) => code === asset.code).updated_at,
      );
    }

    // TES nunca cai, mesmo em vários ciclos seguidos.
    const later = t.db.getMarket(base + MARKET_INTERVAL_MS * 6 + 1_000, () => 0);
    const tesLater = later.assets.find(({ code }) => code === 'TES');
    assert.ok(tesLater.price > byCode.TES.price);
    assert.ok(tesLater.variation >= 1 && tesLater.variation <= 3);
  } finally {
    t.cleanup();
  }
});

test('!bolsa, !comprar e !vender operam com carteira/banco e ações não são roubadas', async () => {
  const t = createHarness();
  const base = Date.now();
  const originalNow = Date.now;
  Date.now = () => base;
  try {
    t.db.addRewards(GROUP, ALICE, { coins: 1_000, xp: 0 });

    await withRandom(0.5, () => t.send('!bolsa'));
    const bolsa = t.sent.at(-1).text;
    assert.match(bolsa, /Mini-Bolsa Pisholau/);
    assert.match(bolsa, /TES/);
    assert.match(bolsa, /LAN/);
    assert.match(bolsa, /FUT/);
    assert.match(bolsa, /PSC/);
    assert.match(bolsa, /(▲|▼)/);
    assert.match(bolsa, /Próxima atualização/);
    assert.match(bolsa, /1 ciclo por hora/);

    await withRandom(0.5, () => t.send('!comprar TES 250'));
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 800);
    assert.equal(t.db.getInvestments(ALICE)[0].code, 'TES');
    assert.equal(t.db.getInvestments(ALICE)[0].quantity, 2);
    assert.match(t.sent.at(-1).text, /\*2\* cotas de \*TES\*/);
    assert.match(t.sent.at(-1).text, /Total investido: \*200 moedas\*/);

    await t.send('!depositar 700');
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 100);
    assert.equal(t.db.getProfile(GROUP, ALICE).bank_balance, 700);

    await withRandom(0.5, () => t.send('!comprar LAN 500'));
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 0);
    assert.equal(t.db.getProfile(GROUP, ALICE).bank_balance, 300);
    const lan = t.db.getInvestments(ALICE).find(({ code }) => code === 'LAN');
    assert.equal(lan.quantity, 10);

    await withRandom(0.5, () => t.send('!vender TES 1'));
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 100);
    assert.equal(t.db.getInvestments(ALICE).find(({ code }) => code === 'TES').quantity, 1);

    await withRandom(0.5, () => t.send('!vender lan tudo'));
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 600);
    assert.equal(t.db.getProfile(GROUP, ALICE).bank_balance, 300);
    assert.equal(t.db.getInvestments(ALICE).some(({ code }) => code === 'LAN'), false);

    // Roubo mexe só na carteira; cotas da Mini-Bolsa ficam intactas.
    await withRandom(0, () => t.send('!roubar @alice', {
      senderJid: BOB,
      senderName: 'Bob',
      mentionedJids: [ALICE],
    }));
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 480);
    assert.equal(t.db.getProfile(GROUP, BOB).coins, 120);
    assert.equal(t.db.getInvestments(ALICE).find(({ code }) => code === 'TES').quantity, 1);
  } finally {
    Date.now = originalNow;
    t.cleanup();
  }
});

test('!saldo resume carteira, banco, emprego, bolsa e cooldowns; !ricos soma tudo', async () => {
  const t = createHarness();
  try {
    t.db.recordGroupActivity(GROUP, ALICE, 'Alice');
    t.db.recordGroupActivity(GROUP, BOB, 'Bob');
    t.db.addRewards(GROUP, ALICE, { coins: 100, xp: 0 });
    t.db.addRewards(GROUP, BOB, { coins: 500, xp: 0 });

    await t.send('!depositar 200', { senderJid: BOB, senderName: 'Bob' });
    await withRandom(0.5, () => t.send('!comprar TES 100', {
      senderJid: BOB,
      senderName: 'Bob',
    }));
    await withRandom(0, () => t.send('!trabalhar'));

    await t.send('!saldo');
    const saldoAlice = t.sent.at(-1).text;
    assert.match(saldoAlice, /Carteira: \*150 moedas/);
    assert.match(saldoAlice, /Banco: \*0 moedas/);
    assert.match(saldoAlice, /Emprego: \*Panfleteiro\/Bico/);
    assert.match(saldoAlice, /Nenhuma posição na Mini-Bolsa/);
    assert.match(saldoAlice, /Trabalhar: em/);
    assert.match(saldoAlice, /Crime: pronto/);

    await t.send('!saldo', { senderJid: BOB, senderName: 'Bob' });
    const saldoBob = t.sent.at(-1).text;
    assert.match(saldoBob, /Carteira: \*200 moedas/);
    assert.match(saldoBob, /Banco: \*200 moedas/);
    assert.match(saldoBob, /Mini-Bolsa \(estimado\): \*100 moedas/);
    assert.match(saldoBob, /TES\* — 1 cota/);

    await withRandom(0.5, () => t.send('!ricos'));
    const ricos = t.sent.at(-1).text;
    assert.match(ricos, /Bob — \*500 moedas\*/);
    assert.match(ricos, /👛 200 \+ 🏦 200 \+ 📈 100/);
    assert.match(ricos, /Alice — \*150 moedas\*/);
  } finally {
    t.cleanup();
  }
});

test('!casar desconta 1000 moedas de cada participante', async () => {
  assert.equal(MARRIAGE_COST, 1_000);
  const t = createHarness();
  try {
    t.db.addRewards(GROUP, ALICE, { coins: 1_500, xp: 0 });
    t.db.addRewards(GROUP, BOB, { coins: 1_500, xp: 0 });
    t.db.setUserName(ALICE, 'Alice');
    t.db.setUserName(BOB, 'Bob');

    await t.send('!casar @bob', { mentionedJids: [BOB] });
    assert.match(t.sent.at(-1).text, /PEDIDO DE CASAMENTO/);

    await t.send('!aceitar @alice', {
      senderJid: BOB,
      senderName: 'Bob',
      mentionedJids: [ALICE],
    });
    assert.equal(t.db.areMarried(ALICE, BOB), true);
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 500);
    assert.equal(t.db.getProfile(GROUP, BOB).coins, 500);
    const celebration = t.sent.at(-1);
    assert.match(celebration.caption ?? celebration.text, /CASAMENTO REALIZADO/);
    assert.match(celebration.caption ?? celebration.text, /1000 moedas/);
  } finally {
    t.cleanup();
  }
});
