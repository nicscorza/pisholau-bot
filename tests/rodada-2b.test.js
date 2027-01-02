import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDatabase } from '../src/db/database.js';
import { GameManager } from '../src/core/gameManager.js';
import { createRouter, DIVORCE_COST, MARRIAGE_COST, parseAvisoArgs } from '../src/core/router.js';
import {
  fetchWeather,
  flipCoin,
  formatWeatherMessage,
  parseAndDrawLottery,
  parsePollInput,
  rollDice,
} from '../src/utils/utilities.js';
import {
  extractUrl,
  isPlaylistUrl,
} from '../src/utils/mediaDownloader.js';
import { GROUP_ROUND_INTERVAL, SOLO_GAME_INTERVAL } from '../src/games/shared/tips.js';

const OWNER = '5511999990000@s.whatsapp.net';
const BOT = '5511999999999@s.whatsapp.net';
const ADMIN = '5511999990001@s.whatsapp.net';
const ALICE = '5511999990002@s.whatsapp.net';
const BOB = '5511999990003@s.whatsapp.net';
const GROUP_A = 'rodada2b-a@g.us';
const GROUP_B = 'rodada2b-b@g.us';

async function createHarness(routerOptions = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pisholau-r2b-'));
  process.env.OWNER_JID = OWNER;
  process.env.OWNER_NAME = 'Nícolas';
  delete process.env.BOT_JID;
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const sent = [];
  let seq = 1;
  const transport = {
    async sendText(jid, text, mentions = [], quoted = null) {
      sent.push({ type: 'text', jid, text, mentions, quoted });
      return true;
    },
    async sendTextAndGetKey(jid, text, mentions = []) {
      const id = `m-${seq++}`;
      sent.push({ type: 'text', jid, text, mentions, keyId: id });
      return { remoteJid: jid, id, fromMe: true };
    },
    async sendImage(jid, image, caption, mentions = []) {
      sent.push({ type: 'image', jid, image, caption, mentions });
      return true;
    },
    async sendPoll(jid, poll) {
      sent.push({ type: 'poll', jid, poll });
      return true;
    },
    async getProfilePictureUrl() {
      return null;
    },
    getBotIds: () => [BOT],
    isConnected: () => true,
  };
  const router = createRouter({
    games: [],
    gameManager,
    db,
    cooldownMs: 0,
    xpCooldownMs: 0,
    pendingAiMentionsPath: path.join(dir, 'pending.json'),
    autoResponsesPath: path.join(dir, 'auto.json'),
    vipPhotosDir: path.join(dir, 'perfil_vip'),
    ...routerOptions,
  });
  const handle = (text, overrides = {}) => router.handle({
    transport,
    groupJid: GROUP_A,
    senderJid: ALICE,
    senderName: 'Alice',
    text,
    key: { id: `k-${seq++}` },
    msg: { message: { conversation: text } },
    isGroup: true,
    isAdmin: async () => overrides.senderJid === ADMIN,
    ...overrides,
  });
  return {
    db,
    router,
    transport,
    sent,
    handle,
    async cleanup() {
      gameManager.endAll();
      db.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test('custos de casamento/divórcio são 1000/150 e casamento real do dono com o bot é protegido', async () => {
  assert.equal(MARRIAGE_COST, 1000);
  assert.equal(DIVORCE_COST, 150);

  const t = await createHarness();
  try {
    const res = t.db.ensureOwnerBotMarriage(BOT, OWNER);
    assert.equal(res.ok, true);
    assert.equal(t.db.areMarried(OWNER, BOT), true);
    assert.equal(t.db.getProfile(GROUP_A, OWNER).married_to, BOT);
    assert.equal(t.db.getProfile(GROUP_A, BOT).married_to, OWNER);

    // Dono não consegue se divorciar do bot
    const d1 = t.db.divorceUser(OWNER, DIVORCE_COST);
    assert.equal(d1.ok, false);
    assert.equal(d1.reason, 'cannot_divorce_bot');

    await t.handle('!divorcio', { senderJid: OWNER, senderName: 'Nícolas' });
    assert.match(t.sent.at(-1).text, /eterno e inquebrável/i);

    // Ship entre dono e bot dá 100%
    await t.handle('!ship @bot', { senderJid: OWNER, senderName: 'Nícolas', mentionedJids: [BOT] });
    assert.match(t.sent.at(-1).caption, /100%/);

    // Dono ganha bônus de +10% XP mesmo sem o bot mandar mensagens
    for (let i = 0; i < 10; i++) {
      await t.handle(`ola ${i}`, { senderJid: OWNER, senderName: 'Nícolas' });
    }
    assert.equal(t.db.getProfile(GROUP_A, OWNER).xp, 11);
  } finally {
    await t.cleanup();
  }
});

test('!moedas alias e !ranking ricos (grupo e geral)', async () => {
  const t = await createHarness();
  try {
    t.db.recordGroupMessage(GROUP_A, ALICE, 'Alice', 1, Date.now());
    t.db.recordGroupMessage(GROUP_B, BOB, 'Bob', 1, Date.now());
    t.db.addRewards(GROUP_A, ALICE, { coins: 500, xp: 0 });
    t.db.addRewards(GROUP_B, BOB, { coins: 1200, xp: 0 });

    await t.handle('!moedas', { senderJid: ALICE });
    assert.match(t.sent.at(-1).text, /500 moedas/);

    await t.handle('!ranking ricos', { senderJid: ALICE });
    const groupRank = t.sent.at(-1).text;
    assert.match(groupRank, /mais ricos do grupo/i);
    assert.match(groupRank, /Alice/);
    assert.doesNotMatch(groupRank, /Bob/);

    await t.handle('!ranking ricos geral', { senderJid: ALICE });
    const globalRank = t.sent.at(-1).text;
    assert.match(globalRank, /mais ricos \(todos os grupos\)/i);
    assert.ok(globalRank.indexOf('Bob') < globalRank.indexOf('Alice'));
  } finally {
    await t.cleanup();
  }
});

test('!bot on/off é restrito apenas ao dono (admin comum bloqueado)', async () => {
  const t = await createHarness();
  try {
    await t.handle('!bot off', { senderJid: ADMIN });
    assert.match(t.sent.at(-1).text, /Apenas o dono do bot/);
    assert.equal(t.db.getGroupSettings(GROUP_A).bot_enabled, 1);

    await t.handle('!desativar', { senderJid: ADMIN });
    assert.match(t.sent.at(-1).text, /Apenas o dono do bot/);
    assert.equal(t.db.getGroupSettings(GROUP_A).bot_enabled, 1);

    await t.handle('!bot off', { senderJid: OWNER });
    assert.equal(t.db.getGroupSettings(GROUP_A).bot_enabled, 0);

    await t.handle('!ativar', { senderJid: ADMIN });
    assert.match(t.sent.at(-1).text, /Apenas o dono do bot/);
    assert.equal(t.db.getGroupSettings(GROUP_A).bot_enabled, 0);

    await t.handle('!ativar', { senderJid: OWNER });
    assert.equal(t.db.getGroupSettings(GROUP_A).bot_enabled, 1);
  } finally {
    await t.cleanup();
  }
});

test('intervalos de dicas foram reduzidos', () => {
  assert.equal(GROUP_ROUND_INTERVAL, 12);
  assert.equal(SOLO_GAME_INTERVAL, 3);
});

test('parseAvisoArgs e !aviso com --titulo, --em e --hora', async () => {
  const now = new Date('2026-12-27T12:00:00').getTime();
  const parsed1 = parseAvisoArgs('--titulo "MANUTENÇÃO" --em 30m Bot volta já', now);
  assert.equal(parsed1.title, 'MANUTENÇÃO');
  assert.equal(parsed1.message, 'Bot volta já');
  assert.equal(parsed1.scheduledAt, now + 30 * 60 * 1000);

  const parsed2 = parseAvisoArgs('--hora 18:30 --simular Lembrete geral', now);
  assert.equal(parsed2.title, 'AVISO');
  assert.equal(parsed2.simulate, true);
  assert.equal(parsed2.message, 'Lembrete geral');
  assert.ok(parsed2.scheduledAt > now);

  const t = await createHarness({
    getActiveGroups: async () => ['g1@g.us'],
    avisoDelayMs: 0,
  });
  try {
    await t.handle('!aviso --titulo "EVENTO" --em 2h --simular Torneio hoje!', { senderJid: OWNER });
    const sim = t.sent.at(-1).text;
    assert.match(sim, /EVENTO/);
    assert.match(sim, /Agendado para/);
    assert.match(sim, /Torneio hoje!/);
  } finally {
    await t.cleanup();
  }
});

test('novo !ajuda mostra essenciais e abre categorias (dono só para OWNER)', async () => {
  const t = await createHarness();
  try {
    await t.handle('!ajuda', { senderJid: ALICE });
    const main = t.sent.at(-1).text;
    assert.match(main, /pisholau/i);
    assert.match(main, /!xp — liga ou desliga o XP/);
    assert.match(main, /!jogos — liga ou desliga todos os jogos/);
    assert.match(main, /!ia — liga ou desliga a IA/);
    assert.match(main, /!individuais — liga ou desliga os jogos individuais/);
    assert.match(main, /!coop — libera, restringe ou desativa os cooperativos/);
    assert.doesNotMatch(main, /!ajuda dono/);

    await t.handle('!ajuda', { senderJid: OWNER });
    assert.match(t.sent.at(-1).text, /!ajuda dono/);

    await t.handle('!ajuda dono', { senderJid: OWNER });
    assert.match(t.sent.at(-1).text, /Comandos do Dono/);

    await t.handle('!downloads', { senderJid: ALICE });
    assert.match(t.sent.at(-1).text, /!baixar/);
    assert.match(t.sent.at(-1).text, /!mp3/);
    assert.doesNotMatch(t.sent.at(-1).text, /playlist|\.zip/i);

    await t.handle('!utilitarios', { senderJid: ALICE });
    assert.match(t.sent.at(-1).text, /!clima/);
    assert.match(t.sent.at(-1).text, /!sorteio/);
    assert.match(t.sent.at(-1).text, /!enquete/);

    await t.handle('!economia', { senderJid: ALICE });
    assert.match(t.sent.at(-1).text, /!moedas/);
    assert.match(t.sent.at(-1).text, /!ranking — usuários com mais moedas/);
  } finally {
    await t.cleanup();
  }
});

test('utilitários: sorteio, enquete, moeda, dado e clima', async () => {
  assert.deepEqual(
    parseAndDrawLottery('pizza, lanche, sushi', { randomFn: () => 0.4 }),
    { ok: true, kind: 'item', options: ['pizza', 'lanche', 'sushi'], result: 'lanche' },
  );
  assert.deepEqual(
    parseAndDrawLottery('1 100', { randomFn: () => 0 }),
    { ok: true, kind: 'number', min: 1, max: 100, result: 1 },
  );
  assert.deepEqual(
    parsePollInput('Jantar? | Pizza | Sushi'),
    { ok: true, name: 'Jantar?', values: ['Pizza', 'Sushi'], selectableCount: 1 },
  );
  assert.equal(flipCoin({ randomFn: () => 0.2 }), 'Cara');
  assert.equal(flipCoin({ randomFn: () => 0.8 }), 'Coroa');
  assert.deepEqual(rollDice('20', { randomFn: () => 0.99 }), { ok: true, sides: 20, result: 20 });

  const capturedOptions = [];
  const mockFetch = async (url, options) => {
    capturedOptions.push({ url, options });
    return {
      ok: true,
      async json() {
        if (url.includes('geocoding')) {
          return { results: [{ name: 'São Paulo', admin1: 'SP', country: 'Brasil', latitude: -23.5, longitude: -46.6 }] };
        }
        return {
          current: { temperature_2m: 24.4, apparent_temperature: 25.1, relative_humidity_2m: 60, wind_speed_10m: 12, weather_code: 1, precipitation: 0 },
          daily: { temperature_2m_min: [18], temperature_2m_max: [27], precipitation_probability_max: [15] },
        };
      },
    };
  };
  const wx = await fetchWeather('São Paulo', { fetchFn: mockFetch });
  assert.equal(wx.ok, true);
  assert.match(formatWeatherMessage(wx), /São Paulo.*24°C/s);
  assert.equal(capturedOptions.length, 2);
  assert.match(capturedOptions[0].options?.headers?.['User-Agent'] ?? '', /PisholauBot/);
  assert.ok(capturedOptions[0].options?.signal instanceof AbortSignal);

  const fallbackCalls = [];
  const fallbackFetch = async (url) => {
    fallbackCalls.push(url);
    if (url.includes('geocoding')) {
      const name = new URL(url).searchParams.get('name');
      if (name === 'Chapadao do Sul') {
        return {
          ok: true,
          async json() {
            return { results: [{ name: 'Chapadão do Sul', admin1: 'Mato Grosso do Sul', country: 'Brasil', latitude: -18.79, longitude: -52.62 }] };
          },
        };
      }
      return { ok: true, async json() { return {}; } };
    }
    return {
      ok: true,
      async json() {
        return { current: { temperature_2m: 28, weather_code: 0 }, daily: {} };
      },
    };
  };
  const fallbackWx = await fetchWeather('Chapadão do Sul - MS', { fetchFn: fallbackFetch });
  assert.equal(fallbackWx.ok, true);
  assert.match(fallbackWx.location, /Chapadão do Sul/);
  assert.equal(fallbackCalls.filter((u) => u.includes('geocoding')).length, 3);

  const notFoundWx = await fetchWeather('CidadeInexistente', {
    fetchFn: async () => ({ ok: true, async json() { return {}; } }),
  });
  assert.deepEqual(notFoundWx, { ok: false, error: 'not_found' });

  await assert.rejects(
    () => fetchWeather('São Paulo', {
      fetchFn: async (url) => ({
        ok: true,
        async json() {
          if (url.includes('geocoding')) {
            return { results: [{ name: 'São Paulo', latitude: -23.5, longitude: -46.6 }] };
          }
          return {};
        },
      }),
    }),
    /current ausente/,
  );

  const t = await createHarness();
  try {
    await t.handle('!enquete Melhor jogo? | Gartic | Forca | Termo');
    assert.equal(t.sent.at(-1).type, 'poll');
    assert.equal(t.sent.at(-1).poll.name, 'Melhor jogo?');
    assert.deepEqual(t.sent.at(-1).poll.values, ['Gartic', 'Forca', 'Termo']);

    await t.handle('!moeda');
    assert.match(t.sent.at(-1).text, /Cara|Coroa/);

    await t.handle('!dado 20');
    assert.match(t.sent.at(-1).text, /20.*lados/);
  } finally {
    await t.cleanup();
  }
});

test('mediaDownloader helpers detectam URLs e playlists', () => {
  assert.equal(extractUrl('olha https://youtu.be/abc123 aqui'), 'https://youtu.be/abc123');
  assert.equal(extractUrl('sem link'), null);
  assert.equal(isPlaylistUrl('https://www.youtube.com/playlist?list=PL123'), true);
  assert.equal(isPlaylistUrl('https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M'), true);
  assert.equal(isPlaylistUrl('https://www.youtube.com/watch?v=abc123'), false);
});

test('!mp3 avisa que baixa uma música por vez ao receber link de playlist', async () => {
  const t = await createHarness();
  try {
    await t.handle('!mp3 https://www.youtube.com/playlist?list=PL123');
    assert.equal(t.sent.length, 1);
    assert.equal(t.sent[0].type, 'text');
    assert.match(t.sent[0].text, /baixa uma música por vez/i);
    assert.match(t.sent[0].text, /nome ou o link da faixa/i);
    assert.doesNotMatch(t.sent[0].text, /\.zip|compactando/i);

    await t.handle('!mp3 https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M');
    assert.equal(t.sent.length, 2);
    assert.match(t.sent[1].text, /baixa uma música por vez/i);
  } finally {
    await t.cleanup();
  }
});
