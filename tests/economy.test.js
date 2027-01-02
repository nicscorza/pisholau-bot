import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { shopItems } from '../src/data/shopItems.js';
import { createDatabase } from '../src/db/database.js';
import { CARD_THEMES } from '../src/utils/profileCard.js';
import { GameManager } from '../src/core/gameManager.js';
import { createRouter } from '../src/core/router.js';
import { games } from '../src/games/index.js';
import { forcaGame } from '../src/games/forca.js';

const GROUP = 'economy@g.us';
const SENDER = '5511999999999@s.whatsapp.net';
const RECIPIENT = '5521888888888@s.whatsapp.net';

function createHarness() {
  const db = createDatabase(':memory:');
  const sent = [];
  const router = createRouter({ games, gameManager: new GameManager(), db, cooldownMs: 0 });
  const send = (text, senderJid = SENDER, mentionedJids = []) => router.handle({
    transport: {
      sendText: async (_group, message, mentions = []) => sent.push({ message, mentions }),
      sendImage: async (_group, image, message, mentions = []) =>
        sent.push({ type: 'image', image, message, mentions }),
    },
    groupJid: GROUP,
    senderJid,
    mentionedJids,
    text,
  });
  return { db, sent, send };
}

async function withFakeClock(initialTime, run) {
  const originalNow = Date.now;
  let now = initialTime;
  Date.now = () => now;
  try {
    await run((elapsedMs) => {
      now += elapsedMs;
    });
  } finally {
    Date.now = originalNow;
  }
}

test('migra perfis e inventário legados para dados globais por usuário', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'pisholau-daily-migration-'));
  const dbPath = path.join(directory, 'legacy.db');
  const legacyDb = new Database(dbPath);
  legacyDb.exec(`
    CREATE TABLE user_profiles (
      group_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      user_name TEXT,
      coins INTEGER NOT NULL DEFAULT 0,
      hints INTEGER NOT NULL DEFAULT 0,
      skips INTEGER NOT NULL DEFAULT 0,
      last_daily_at TEXT DEFAULT NULL,
      daily_streak INTEGER NOT NULL DEFAULT 0,
      xp INTEGER NOT NULL DEFAULT 0,
      bio TEXT NOT NULL DEFAULT '',
      equipped_bg TEXT NOT NULL DEFAULT 'default',
      equipped_frame TEXT DEFAULT NULL,
      equipped_theme TEXT NOT NULL DEFAULT 'dark',
      PRIMARY KEY (group_id, user_id)
    );
    INSERT INTO user_profiles VALUES
      ('${GROUP}', '${SENDER}', 'Ana', 37, 2, 1, '2026-01-01T12:00:00.000Z', 2, 9, '', 'default', NULL, 'dark'),
      ('outro@g.us', '${SENDER}', 'Ana', 11, 3, 4, '2026-01-03T12:00:00.000Z', 5, 15, 'Bio global', 'oceano', 'moldura-ouro', 'purple'),
      ('${GROUP}', '${RECIPIENT}', 'Bia', 0, 0, 0, NULL, 0, 0, '', 'default', NULL, 'dark');
    CREATE TABLE user_items (
      group_jid TEXT NOT NULL,
      user_jid TEXT NOT NULL,
      item_id TEXT NOT NULL,
      purchased_at TEXT NOT NULL,
      PRIMARY KEY (group_jid, user_jid, item_id)
    );
    INSERT INTO user_items VALUES
      ('${GROUP}', '${SENDER}', 'noite-neon', '2026-01-01T00:00:00.000Z'),
      ('outro@g.us', '${SENDER}', 'noite-neon', '2026-01-02T00:00:00.000Z'),
      ('outro@g.us', '${SENDER}', 'oceano', '2026-01-03T00:00:00.000Z');
  `);
  legacyDb.close();

  try {
    const db = createDatabase(dbPath);
    const profile = db.getProfile('outro@g.us', SENDER);
    assert.equal(profile.coins, 48);
    assert.equal(profile.xp, 24);
    assert.equal(profile.last_daily_at, '2026-01-03T12:00:00.000Z');
    assert.equal(profile.daily_streak, 5);
    assert.equal(profile.hints, 5);
    assert.equal(profile.skips, 5);
    assert.equal(profile.bio, 'Bio global');
    assert.equal(profile.equipped_bg, 'oceano');
    assert.equal(profile.equipped_frame, 'moldura-ouro');
    assert.equal(profile.equipped_theme, 'purple');
    assert.equal(db.getEquippedTheme(GROUP, RECIPIENT), 'padrao');
    assert.deepEqual(db.listUserItems(GROUP, SENDER).map(({ item_id }) => item_id), ['noite-neon', 'oceano']);
    db.close();

    const migratedDb = new Database(dbPath);
    const profileColumns = new Map(
      migratedDb.pragma('table_info(user_profiles)').map(({ name, pk }) => [name, pk]),
    );
    assert.equal(profileColumns.get('user_jid'), 1);
    assert.equal(profileColumns.has('group_id'), false);
    assert.equal(profileColumns.has('user_id'), false);
    const itemColumns = new Map(
      migratedDb.pragma('table_info(user_items)').map(({ name, pk }) => [name, pk]),
    );
    assert.equal(itemColumns.get('user_jid'), 1);
    assert.equal(itemColumns.get('item_id'), 2);
    assert.equal(itemColumns.has('group_jid'), false);
    migratedDb.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('!daily concede recompensa no primeiro resgate e informa o cooldown', async () => {
  const { db, sent, send } = createHarness();
  const originalRandom = Math.random;
  Math.random = () => 0;
  await withFakeClock(Date.parse('2026-01-01T12:00:00.000Z'), async () => {
    try {
      await send('!daily');
      assert.match(sent[0].message, /150 moedas/);
      assert.match(sent[0].message, /Streak: \*1\* dia/);
      assert.equal(db.getProfile(GROUP, SENDER).coins, 150);
      assert.equal(db.getProfile(GROUP, SENDER).daily_streak, 1);

      await send('!daily');
      assert.match(sent[1].message, /resgatou seu daily/);
      assert.match(sent[1].message, /24h/);
      assert.equal(db.getProfile(GROUP, SENDER).coins, 150);
    } finally {
      Math.random = originalRandom;
      db.close();
    }
  });
});

test('!daily aumenta o streak e o bônus em resgates consecutivos', async () => {
  const { db, sent, send } = createHarness();
  const originalRandom = Math.random;
  Math.random = () => 0;
  await withFakeClock(Date.parse('2026-01-01T12:00:00.000Z'), async (advance) => {
    try {
      await send('!daily');
      advance(24 * 60 * 60 * 1000);
      await send('!daily');

      assert.match(sent[1].message, /175 moedas/);
      assert.match(sent[1].message, /Streak: \*2\* dias/);
      assert.equal(db.getProfile(GROUP, SENDER).coins, 325);
      assert.equal(db.getProfile(GROUP, SENDER).daily_streak, 2);
    } finally {
      Math.random = originalRandom;
      db.close();
    }
  });
});

test('!diario funciona como alias de !daily', async () => {
  const { db, sent, send } = createHarness();
  const originalRandom = Math.random;
  Math.random = () => 0;
  try {
    await send('!diario');

    assert.match(sent[0].message, /150 moedas/);
    assert.equal(db.getProfile(GROUP, SENDER).coins, 150);
  } finally {
    Math.random = originalRandom;
    db.close();
  }
});

test('!daily reinicia o streak após mais de 48 horas', async () => {
  const { db, sent, send } = createHarness();
  const originalRandom = Math.random;
  Math.random = () => 0;
  await withFakeClock(Date.parse('2026-01-01T12:00:00.000Z'), async (advance) => {
    try {
      await send('!daily');
      advance(48 * 60 * 60 * 1000 + 1);
      await send('!daily');

      assert.match(sent[1].message, /150 moedas/);
      assert.match(sent[1].message, /Streak: \*1\* dia/);
      assert.equal(db.getProfile(GROUP, SENDER).coins, 300);
      assert.equal(db.getProfile(GROUP, SENDER).daily_streak, 1);
    } finally {
      Math.random = originalRandom;
      db.close();
    }
  });
});

test('!money e !dinheiro consultam o saldo próprio e o de uma pessoa mencionada', async () => {
  const { db, sent, send } = createHarness();
  try {
    db.addRewards(GROUP, SENDER, { coins: 34 });
    db.addRewards(GROUP, RECIPIENT, { coins: 81 });

    await send('!money');
    await send('!dinheiro');
    await send('!money @Bia', SENDER, [RECIPIENT]);

    assert.match(sent[0].message, /34 moedas/);
    assert.match(sent[1].message, /34 moedas/);
    assert.match(sent[2].message, /@5521888888888.*81 moedas/);
    assert.deepEqual(sent[2].mentions, [RECIPIENT]);
  } finally {
    db.close();
  }
});

test('!loja lista os itens, o status de compra e o saldo', async () => {
  const { db, sent, send } = createHarness();
  try {
    db.addRewards(GROUP, SENDER, { coins: 1225 });
    db.purchaseItem(GROUP, SENDER, 'red', 1200);

    await send('!loja');

    assert.match(sent[0].message, /Temas de perfil custam de 🪙 1\.000 a 2\.500 moedas/);
    assert.match(sent[0].message, /red.*✅ Comprado/);
    assert.match(sent[0].message, /blue.*🪙 1500 moedas/);
    assert.match(sent[0].message, /padrao.*Grátis/);
    assert.match(sent[0].message, /dark.*1000 moedas/);
    assert.match(sent[0].message, /branco.*1000 moedas/);
    assert.match(sent[0].message, /Seu saldo: 25 moedas/);
    assert.match(sent[0].message, /Temas de perfil/);
    assert.doesNotMatch(sent[0].message, /noite-neon|oceano|cyber-roxo|dourado-dark/);
    assert.match(sent[0].message, /Itens para jogos/);
    assert.match(sent[0].message, /Fichas: 0/);
    assert.doesNotMatch(sent[0].message, /moldura/i);
    assert.ok(sent[0].message.startsWith(`🛍️ *Loja do Pisholau*\n@${SENDER.split('@')[0]}`));
    assert.deepEqual(sent[0].mentions, [SENDER]);
  } finally {
    db.close();
  }
});

test('tema dark continua equipado após reabrir o banco', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'pisholau-theme-migration-'));
  const dbPath = path.join(directory, 'profiles.db');
  try {
    const db = createDatabase(dbPath);
    assert.equal(db.getEquippedTheme(GROUP, SENDER), 'padrao');
    db.setEquippedTheme(GROUP, SENDER, 'dark');
    db.close();

    const reopenedDb = createDatabase(dbPath);
    assert.equal(reopenedDb.getEquippedTheme(GROUP, SENDER), 'dark');
    reopenedDb.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('catálogo oferece todos os temas pagos e consumíveis, sem backgrounds', () => {
  const themes = shopItems.filter(({ type }) => type === 'theme');
  const consumables = shopItems.filter(({ type }) => type === 'consumable');
  assert.deepEqual(
    themes.map(({ id }) => id),
    Object.keys(CARD_THEMES).filter((id) => id !== 'padrao'),
  );
  assert.ok(themes.every(({ price }) => Number.isInteger(price) && price >= 1000 && price <= 2500));
  assert.deepEqual(consumables.map(({ id, price }) => [id, price]), [['dica', 30], ['pulo', 40]]);
  assert.ok(shopItems.every(({ type }) => ['theme', 'consumable'].includes(type)));
  assert.ok(!shopItems.some(({ id }) =>
    ['noite-neon', 'oceano', 'cyber-roxo', 'dourado-dark'].includes(id)));
});

test('!comprar permite comprar várias fichas e !inventario mostra o saldo', async () => {
  const { db, sent, send } = createHarness();
  try {
    db.addRewards(GROUP, SENDER, { coins: 150 });
    await send('!comprar dica');
    await send('!comprar dica');
    await send('!comprar pulo');
    await send('!comprar pulo');

    assert.equal(db.getProfile(GROUP, SENDER).coins, 10);
    assert.deepEqual(db.getInventory(GROUP, SENDER), { hints: 2, skips: 2 });
    assert.equal(db.consumeItem(GROUP, SENDER, 'dica'), true);
    assert.equal(db.consumeItem(GROUP, SENDER, 'pulo'), true);
    assert.deepEqual(db.getInventory(GROUP, SENDER), { hints: 1, skips: 1 });

    await send('!inventario');
    assert.match(sent[4].message, /Dicas: \*1\*/);
    assert.match(sent[4].message, /Pulos: \*1\*/);
  } finally {
    db.close();
  }
});

test('Forca consome uma ficha de dica após usar a dica grátis', async () => {
  const db = createDatabase(':memory:');
  const sent = [];
  try {
    db.addRewards(GROUP, SENDER, { coins: 30 });
    assert.deepEqual(db.purchaseConsumable(GROUP, SENDER, 'dica', 30), { purchased: true });

    await forcaGame.onCommand({
      groupJid: GROUP,
      senderJid: SENDER,
      db,
      transport: {
        sendImage: async (...args) => sent.push(args),
        sendText: async (...args) => sent.push(args),
      },
    }, 'dica', {
      ownerId: SENDER,
      ended: false,
      state: {
        word: 'abacate',
        normalizedWord: 'abacate',
        category: 'fruta',
        guessedLetters: new Set(['a']),
        wrongLetters: new Set(),
        processing: false,
        hintUsed: true,
        over: false,
        warningTimer: null,
        timeoutTimer: null,
      },
    });

    assert.equal(db.getInventory(GROUP, SENDER).hints, 0);
    assert.match(sent[0][2], /Ficha de dica/);
  } finally {
    db.close();
  }
});

test('Forca devolve a ficha se o envio da dica falhar', async () => {
  const db = createDatabase(':memory:');
  const state = {
    word: 'abacate',
    normalizedWord: 'abacate',
    category: 'fruta',
    guessedLetters: new Set(['a']),
    wrongLetters: new Set(),
    processing: false,
    hintUsed: true,
    over: false,
    warningTimer: null,
    timeoutTimer: null,
  };
  db.addRewards(GROUP, SENDER, { coins: 30 });
  db.purchaseConsumable(GROUP, SENDER, 'dica', 30);
  try {
    await assert.rejects(
      forcaGame.onCommand({
        groupJid: GROUP,
        senderJid: SENDER,
        db,
        transport: {
          sendImage: async () => { throw new Error('envio falhou'); },
          sendText: async () => {},
        },
      }, 'dica', { ownerId: SENDER, ended: false, state }),
      /envio falhou/,
    );

    assert.equal(db.getInventory(GROUP, SENDER).hints, 1);
    assert.equal(state.hintUsed, true);
  } finally {
    db.close();
  }
});

test('!ver sem argumento mostra o uso e indica os temas', async () => {
  const { db, sent, send } = createHarness();
  try {
    await send('!ver');

    assert.match(sent[0].message, /Uso correto: \*!ver <tema>\*/);
    assert.match(sent[0].message, /\*!temas\*/);

    await send('!help');
    assert.match(sent[1].message, /!ver — pré-visualiza um tema/);
  } finally {
    db.close();
  }
});

test('!ver default envia a prévia do tema padrão sem alterar o perfil', async () => {
  const { db, sent, send } = createHarness();
  try {
    await send('!ver default');

    assert.equal(sent[0].type, 'image');
    assert.deepEqual([...sent[0].image.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.match(sent[0].message, /Prévia do tema/);
    assert.match(sent[0].message, /Grátis \(padrão\)/);
    assert.equal(db.getEquippedTheme(GROUP, SENDER), 'padrao');
    assert.equal(db.getEquippedBg(GROUP, SENDER), 'default');
  } finally {
    db.close();
  }
});

test('!ver tema válido envia prévia com avatar real e não altera tema equipado', async () => {
  const { db, sent, send } = createHarness();
  try {
    db.setEquippedBg(GROUP, SENDER, 'oceano');

    await send('!ver Rosa Bebê');

    assert.equal(sent[0].type, 'image');
    assert.deepEqual([...sent[0].image.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.match(sent[0].message, /Rosa Bebê.*rosa_bebe/);
    assert.match(sent[0].message, /1800 moedas/);
    assert.match(sent[0].message, /comprar rosa_bebe/);
    assert.equal(db.getEquippedTheme(GROUP, SENDER), 'padrao');
    assert.equal(db.getEquippedBg(GROUP, SENDER), 'oceano');
  } finally {
    db.close();
  }
});

test('!ver rejeita um ID inválido', async () => {
  const { db, sent, send } = createHarness();
  try {
    await send('!ver inexistente');

    assert.match(sent[0].message, /Tema inválido/);
    assert.match(sent[0].message, /\*!temas\*/);
    assert.equal(sent[0].type, undefined);
  } finally {
    db.close();
  }
});

test('!comprar desconta moedas, registra e equipa o tema', async () => {
  const { db, sent, send } = createHarness();
  try {
    db.addRewards(GROUP, SENDER, { coins: 1225 });

    await send('!comprar red');

    assert.match(sent[0].message, /comprou o tema \*Vermelho\* e já equipou/);
    assert.equal(db.getProfile(GROUP, SENDER).coins, 25);
    assert.equal(db.hasUserItem(GROUP, SENDER, 'red'), true);
    assert.equal(db.getEquippedTheme(GROUP, SENDER), 'red');
    assert.equal(db.listUserItems(GROUP, SENDER).length, 1);
  } finally {
    db.close();
  }
});

test('!comprar recusa saldo insuficiente e item já comprado sem cobrar', async () => {
  const { db, sent, send } = createHarness();
  try {
    db.addRewards(GROUP, SENDER, { coins: 99 });
    await send('!comprar red');
    assert.match(sent[0].message, /moedas suficientes/);
    assert.equal(db.getProfile(GROUP, SENDER).coins, 99);
    assert.equal(db.hasUserItem(GROUP, SENDER, 'red'), false);

    db.addRewards(GROUP, SENDER, { coins: 1101 });
    await send('!comprar red');
    assert.equal(db.getProfile(GROUP, SENDER).coins, 0);
    await send('!comprar red');

    assert.match(sent[2].message, /já possui esse item/);
    assert.equal(db.getProfile(GROUP, SENDER).coins, 0);
    assert.equal(db.listUserItems(GROUP, SENDER).length, 1);

    await send('!comprar noite-neon');
    assert.match(sent[3].message, /Não encontrei esse item/);
    assert.equal(db.getProfile(GROUP, SENDER).coins, 0);
  } finally {
    db.close();
  }
});

test('!equipar só equipa itens comprados e permite voltar ao background padrão', async () => {
  const { db, sent, send } = createHarness();
  try {
    await send('!equipar noite-neon');
    assert.match(sent[0].message, /precisa possuir/);

    db.addRewards(GROUP, SENDER, { coins: 140 });
    assert.deepEqual(db.purchaseItem(GROUP, SENDER, 'oceano', 140), { purchased: true });
    await send('!equipar oceano');
    assert.equal(db.getEquippedBg(GROUP, SENDER), 'oceano');
    assert.match(sent[1].message, /Oceano.*equipado/);

    await send('!equipar default');
    assert.equal(db.getEquippedBg(GROUP, SENDER), 'default');
    assert.match(sent[2].message, /Background padrão equipado/);
  } finally {
    db.close();
  }
});

test('!pagar transfere moedas sem taxa', async () => {
  const { db, sent, send } = createHarness();
  try {
    db.addRewards(GROUP, SENDER, { coins: 25 });
    await send('!pagar @Bia 7', SENDER, [RECIPIENT]);

    assert.match(sent[0].message, /pagou \*7 moedas\*/);
    assert.deepEqual(sent[0].mentions, [RECIPIENT]);
    assert.equal(db.getProfile(GROUP, SENDER).coins, 18);
    assert.equal(db.getProfile(GROUP, RECIPIENT).coins, 7);
  } finally {
    db.close();
  }
});

test('!pagar recusa saldo insuficiente, valor inválido e autotransferência', async () => {
  const { db, sent, send } = createHarness();
  try {
    db.addRewards(GROUP, SENDER, { coins: 5 });

    await send('!pagar @Bia 6', SENDER, [RECIPIENT]);
    assert.match(sent[0].message, /moedas suficientes/);
    assert.equal(db.getProfile(GROUP, SENDER).coins, 5);
    assert.equal(db.getProfile(GROUP, RECIPIENT).coins, 0);

    await send('!pagar @Bia 1.5', SENDER, [RECIPIENT]);
    assert.match(sent[1].message, /valor inteiro positivo/);
    await send('!pagar @Bia 0', SENDER, [RECIPIENT]);
    assert.match(sent[2].message, /inteiro positivo/);

    await send('!pagar @Ana 1', SENDER, [SENDER]);
    assert.match(sent[3].message, /não pode pagar a si mesmo/);
    assert.equal(db.getProfile(GROUP, SENDER).coins, 5);
  } finally {
    db.close();
  }
});

test('transferCoins rejeita valores que não sejam inteiros positivos', () => {
  const db = createDatabase(':memory:');
  try {
    for (const amount of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => db.transferCoins(GROUP, SENDER, RECIPIENT, amount), RangeError);
    }
  } finally {
    db.close();
  }
});
