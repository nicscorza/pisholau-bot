import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDatabase } from '../src/db/database.js';
import { GameManager } from '../src/core/gameManager.js';
import { createRouter } from '../src/core/router.js';
import { games } from '../src/games/index.js';
import { fetchWeather } from '../src/utils/utilities.js';
import { downloadVideo } from '../src/utils/mediaDownloader.js';
import { createAnimatedSticker } from '../src/utils/sticker.js';
import {
  createWhatsAppTransport,
  normalizeOutgoingContent,
} from '../src/core/connection.js';

const OWNER = '5511999990000@s.whatsapp.net';
const BOT = '5511999999999@s.whatsapp.net';
const ALICE = '5511999990001@s.whatsapp.net';
const BOB = '5511999990002@s.whatsapp.net';
const CAROL = '5511999990003@s.whatsapp.net';
const DAVE = '5511999990004@s.whatsapp.net';
const DAVE_LID = '256740427841637@lid';
const GROUP = 'grupo-finais@g.us';
const GROUP_B = 'grupo-finais-b@g.us';

process.env.OWNER_JID = OWNER;

async function createHarness({ metadata = null } = {}) {
  const db = createDatabase(':memory:');
  const sent = [];
  const gameManager = new GameManager();
  let sequence = 1;
  const transport = {
    async sendText(jid, text, mentions = [], quoted = null) {
      sent.push({ type: 'text', jid, text, mentions, quoted });
      return true;
    },
    async sendTextAndGetKey(jid, text, mentions = []) {
      const key = { remoteJid: jid, id: `key-${sequence++}`, fromMe: true };
      sent.push({ type: 'text', jid, text, mentions, key });
      return key;
    },
    async sendImage(jid, image, caption, mentions = []) {
      sent.push({ type: 'image', jid, image, caption, mentions });
      return true;
    },
    async getProfilePictureUrl() {
      return null;
    },
    async getGroupMetadata(jid) {
      if (typeof metadata === 'function') return metadata(jid);
      if (metadata && jid === GROUP) return metadata;
      throw new Error('metadata indisponível');
    },
    getBotIds: () => [BOT],
    isConnected: () => true,
  };
  const router = createRouter({
    games,
    gameManager,
    db,
    cooldownMs: 0,
    xpCooldownMs: 0,
  });
  const handle = (text, overrides = {}) => router.handle({
    transport,
    groupJid: GROUP,
    senderJid: OWNER,
    senderName: 'Dono',
    text,
    key: { id: `msg-${sequence++}` },
    msg: { message: { conversation: text } },
    isGroup: true,
    ...overrides,
  });
  return {
    db,
    sent,
    handle,
    async cleanup() {
      gameManager.endAll();
      db.close();
    },
  };
}

const lastText = (t) => t.sent.at(-1)?.text ?? t.sent.at(-1)?.caption ?? '';

test('!dar sem menção aplica no próprio dono e aceita moedas/xp por palavra-chave', async () => {
  const t = await createHarness();
  try {
    await t.handle('!dar moedas 500', { senderJid: OWNER });
    assert.equal(t.db.getProfile(GROUP, OWNER).coins, 500);
    assert.match(lastText(t), /recebeu \*500 moedas\*/);
    assert.deepEqual(t.sent.at(-1).mentions, [OWNER]);

    await t.handle('!dar xp 200', { senderJid: OWNER });
    // 0 -> 200 XP sobe para o nível 2 e paga a recompensa de 700 moedas.
    assert.equal(t.db.getProfile(GROUP, OWNER).xp, 200);
    assert.equal(t.db.getProfile(GROUP, OWNER).coins, 1200);
    assert.match(lastText(t), /\+700 moedas/);

    await t.handle('!dar @alice moedas 300 xp 0', {
      senderJid: OWNER,
      mentionedJids: [ALICE],
    });
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 300);
    assert.deepEqual(t.sent.at(-1).mentions, [ALICE]);

    // Mantém a forma posicional antiga: @pessoa <moedas> [xp].
    await t.handle('!dar @bob 120', {
      senderJid: OWNER,
      mentionedJids: [BOB],
    });
    assert.equal(t.db.getProfile(GROUP, BOB).coins, 120);
    assert.equal(t.db.getProfile(GROUP, BOB).xp, 0);

    await t.handle('!dar moedas 10', { senderJid: ALICE });
    assert.match(lastText(t), /Apenas o dono/);
    assert.equal(t.db.getProfile(GROUP, OWNER).coins, 1200);
  } finally {
    await t.cleanup();
  }
});

test('!tirar é exclusivo do dono, aceita alvo próprio e nunca deixa saldo negativo', async () => {
  const t = await createHarness();
  try {
    t.db.addRewards(GROUP, OWNER, { coins: 550, xp: 200 });
    t.db.addRewards(GROUP, ALICE, { coins: 100, xp: 50 });

    await t.handle('!tirar moedas 1000', { senderJid: OWNER });
    assert.equal(t.db.getProfile(GROUP, OWNER).coins, 0);
    assert.equal(t.db.getProfile(GROUP, OWNER).xp, 200);
    assert.match(lastText(t), /perdeu \*550 moedas\*/);
    assert.match(lastText(t), /limitado a zero/);
    assert.deepEqual(t.sent.at(-1).mentions, [OWNER]);

    await t.handle('!tirar xp 9999', { senderJid: OWNER });
    assert.equal(t.db.getProfile(GROUP, OWNER).xp, 0);
    assert.equal(t.db.getProfile(GROUP, OWNER).coins, 0);
    assert.match(lastText(t), /perdeu \*0 moedas\* e \*200 XP\*/);

    await t.handle('!tirar @alice moedas 40 xp 20', {
      senderJid: OWNER,
      mentionedJids: [ALICE],
    });
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 60);
    assert.equal(t.db.getProfile(GROUP, ALICE).xp, 30);

    await t.handle('!tirar moedas 10', { senderJid: ALICE });
    assert.match(lastText(t), /Apenas o dono/);
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 60);
  } finally {
    await t.cleanup();
  }
});

test('!darvip sem duração vira vitalício; duração explícita aceita 30d/30 e token inválido é recusado', async () => {
  const t = await createHarness();
  try {
    await t.handle('!darvip @alice', { senderJid: OWNER, mentionedJids: [ALICE] });
    const lifetime = t.db.getVipUser(ALICE);
    assert.equal(lifetime.tier, 'vip');
    assert.equal(lifetime.expires_at, null);
    assert.equal(t.db.isVip(ALICE), true);
    assert.match(lastText(t), /vitalício/i);
    assert.match(lastText(t), /sem expiração/i);

    await t.handle('!darvip @bob 30d', { senderJid: OWNER, mentionedJids: [BOB] });
    const bobVip = t.db.getVipUser(BOB);
    assert.ok(bobVip.expires_at);
    const bobDays = (Date.parse(bobVip.expires_at) - Date.now()) / 86_400_000;
    assert.ok(bobDays > 29.9 && bobDays <= 30.01, `esperado ~30 dias, veio ${bobDays}`);
    assert.match(lastText(t), /por 30 dias/);

    await t.handle('!darvip @carol 15', { senderJid: OWNER, mentionedJids: [CAROL] });
    assert.ok(t.db.getVipUser(CAROL).expires_at);
    assert.match(lastText(t), /por 15 dias/);

    await t.handle('!darvip @dave 30x', { senderJid: OWNER, mentionedJids: [DAVE] });
    assert.equal(t.db.getVipUser(DAVE), null);
    assert.match(lastText(t), /duração deve ser/);
  } finally {
    await t.cleanup();
  }
});

test('dono mantém o casamento oficial com o Pisholau e pode ter um casamento extra exibido no perfil', async () => {
  const t = await createHarness();
  try {
    t.db.ensureOwnerBotMarriage(BOT, OWNER);
    t.db.addRewards(GROUP, OWNER, { coins: 1000, xp: 0 });
    t.db.addRewards(GROUP, ALICE, { coins: 1000, xp: 0 });

    await t.handle('!casar @alice', { senderJid: OWNER, mentionedJids: [ALICE] });
    assert.match(lastText(t), /PEDIDO DE CASAMENTO/);
    await t.handle('!aceitar @owner', {
      senderJid: ALICE,
      senderName: 'Alice',
      mentionedJids: [OWNER],
    });

    assert.equal(t.db.getMarriage(OWNER).partner_jid, BOT, 'casamento oficial com o bot preservado');
    assert.equal(t.db.getExtraMarriage(OWNER).partner_jid, ALICE);
    assert.equal(t.db.getDisplayMarriage(OWNER).partner_jid, ALICE);
    assert.equal(t.db.getProfile(GROUP, OWNER).married_to, ALICE);
    assert.equal(t.db.areMarried(OWNER, ALICE), true);
    assert.equal(t.db.areMarried(OWNER, BOT), true);
    // O dono tem acesso VIP, então o casamento sai de graça (custo 0).
    assert.equal(t.db.getProfile(GROUP, OWNER).coins, 1000);
    assert.equal(t.db.getProfile(GROUP, ALICE).coins, 1000);

    await t.handle('!perfil', { senderJid: OWNER });
    assert.match(lastText(t), /Casado\(a\) com @5511999990001/);
    assert.ok(t.sent.at(-1).mentions.includes(ALICE));
    assert.ok(!t.sent.at(-1).mentions.includes(BOT));

    // Um segundo casamento extra é bloqueado.
    t.db.addRewards(GROUP, BOB, { coins: 1000, xp: 0 });
    await t.handle('!casar @bob', { senderJid: OWNER, mentionedJids: [BOB] });
    assert.match(lastText(t), /já é casado\(a\)/);
    assert.equal(t.db.getExtraMarriage(OWNER).partner_jid, ALICE);

    // Divórcio remove primeiro o extra e mantém o casamento oficial com o Pisholau.
    await t.handle('!divorcio', { senderJid: OWNER });
    assert.equal(t.db.getExtraMarriage(OWNER), null);
    assert.equal(t.db.getMarriage(OWNER).partner_jid, BOT);
    assert.equal(t.db.getProfile(GROUP, OWNER).married_to, BOT);

    await t.handle('!perfil', { senderJid: OWNER });
    assert.match(lastText(t), /Casado\(a\) com @5511999999999/);
    assert.ok(t.sent.at(-1).mentions.includes(BOT));
  } finally {
    await t.cleanup();
  }
});

test('!podio sorteia 3 membros distintos, ignora bots e exibe 1º/2º/3º', async () => {
  const metadata = {
    subject: 'Grupo Pódio',
    participants: [
      { id: BOT, name: 'Pisholau' },
      { id: ALICE, name: 'Alice' },
      { id: DAVE_LID, jid: DAVE, name: 'Dave' },
      { id: BOB, name: 'Bob' },
      { id: CAROL, name: 'Carol' },
    ],
  };
  const t = await createHarness({ metadata });
  try {
    await t.handle('!podio');
    const message = t.sent.at(-1);
    assert.equal(message.type, 'text');
    assert.match(message.text, /Pódio sorteado/);
    assert.match(message.text, /1º lugar/);
    assert.match(message.text, /2º lugar/);
    assert.match(message.text, /3º lugar/);
    assert.equal(message.mentions.length, 3);
    assert.equal(new Set(message.mentions).size, 3);
    assert.ok(!message.mentions.includes(BOT));
    assert.ok(!message.mentions.some((jid) => jid.endsWith('@lid')), 'deve preferir menção de telefone clicável');

    await t.handle('!sorteio podio melhores do mês');
    assert.match(lastText(t), /melhores do mês/);
  } finally {
    await t.cleanup();
  }
});

test('ranking de grupos agrega vitórias por jogo e usa nome do grupo com fallback seguro', async () => {
  const metadata = (jid) => {
    if (jid === GROUP) return { subject: 'Grupo Alpha', participants: [] };
    throw new Error('sem metadados');
  };
  const t = await createHarness({ metadata });
  try {
    t.db.addWin(GROUP, 'gartic', ALICE, 'Alice');
    t.db.addWin(GROUP, 'gartic', BOB, 'Bob');
    t.db.addWin(GROUP_B, 'gartic', ALICE, 'Alice');
    t.db.addWin(GROUP_B, 'gartic', ALICE, 'Alice');
    t.db.addWin(GROUP_B, 'gartic', ALICE, 'Alice');
    t.db.addWin(GROUP_B, 'forca', BOB, 'Bob');

    assert.deepEqual(
      t.db.getGroupRanking('gartic').map(({ group_id, wins }) => [group_id, wins]),
      [[GROUP_B, 3], [GROUP, 2]],
    );

    await t.handle('!ranking grupos gartic');
    const message = lastText(t);
    assert.match(message, /Ranking de grupos — Gartic/);
    assert.ok(message.indexOf(GROUP_B) < message.indexOf('Grupo Alpha'), 'ordena pelo total de vitórias');
    assert.match(message, /3 acertos/);
    assert.match(message, /2 acertos/);

    await t.handle('!ranking grupos');
    assert.match(lastText(t), /Ranking de grupos por jogo/);
    assert.match(lastText(t), /Ranking de grupos — Gartic/);
    assert.match(lastText(t), /Ranking de grupos — Forca/);
  } finally {
    await t.cleanup();
  }
});

test('clima aceita cidade e estado sem vírgula (UF e nome do estado)', async () => {
  const seen = [];
  const fetchFor = (successName) => async (url) => {
    if (url.includes('geocoding')) {
      const name = new URL(url).searchParams.get('name');
      seen.push(name);
      if (name === successName) {
        return {
          ok: true,
          async json() {
            return { results: [{ name: successName, admin1: 'SP', country: 'Brasil', latitude: -22, longitude: -47.9 }] };
          },
        };
      }
      return { ok: true, async json() { return {}; } };
    }
    return {
      ok: true,
      async json() {
        return { current: { temperature_2m: 25, weather_code: 0 }, daily: {} };
      },
    };
  };

  seen.length = 0;
  const sp = await fetchWeather('São Carlos SP', { fetchFn: fetchFor('São Carlos') });
  assert.equal(sp.ok, true);
  assert.deepEqual(seen, ['São Carlos SP', 'São Carlos']);

  seen.length = 0;
  const ms = await fetchWeather('Chapadão do Sul MS', { fetchFn: fetchFor('Chapadao do Sul') });
  assert.equal(ms.ok, true);
  assert.deepEqual(seen, ['Chapadão do Sul MS', 'Chapadão do Sul', 'Chapadao do Sul']);

  seen.length = 0;
  const fullState = await fetchWeather('São Carlos São Paulo', { fetchFn: fetchFor('São Carlos') });
  assert.equal(fullState.ok, true);
  assert.deepEqual(seen, ['São Carlos São Paulo', 'São Carlos']);
});

test('normalização de menções transforma LID e @número cru em menção de telefone clicável', async () => {
  const phoneDigits = ALICE.split('@')[0];
  const lidDigits = DAVE_LID.split('@')[0];
  const resolvePhone = (jid) => (jid === DAVE_LID ? DAVE : jid);

  assert.deepEqual(
    normalizeOutgoingContent({ text: `oi @${lidDigits}`, mentions: [DAVE_LID] }, resolvePhone),
    { text: `oi @${DAVE.split('@')[0]}`, mentions: [DAVE] },
  );
  assert.deepEqual(
    normalizeOutgoingContent({ text: `oi @${phoneDigits}` }, resolvePhone),
    { text: `oi @${phoneDigits}`, mentions: [ALICE] },
  );
  assert.deepEqual(
    normalizeOutgoingContent({ image: Buffer.from('x'), caption: `olha @${phoneDigits}` }, resolvePhone),
    { image: Buffer.from('x'), caption: `olha @${phoneDigits}`, mentions: [ALICE] },
  );
  // Sem menção e sem @número, o conteúdo permanece intacto.
  const plain = { text: 'mensagem normal' };
  assert.equal(normalizeOutgoingContent(plain, resolvePhone), plain);

  let delivered = null;
  const transport = createWhatsAppTransport(
    () => ({
      async sendMessage(_jid, message) {
        delivered = message;
        return { key: { id: 'x' } };
      },
    }),
    () => true,
    null,
    null,
    resolvePhone,
  );
  await transport.sendText('grupo', `oi @${lidDigits}`, [DAVE_LID]);
  assert.equal(delivered.text, `oi @${DAVE.split('@')[0]}`);
  assert.deepEqual(delivered.mentions, [DAVE]);
  // Mantém o contrato antigo de não enviar a chave mentions quando não há menções.
  await transport.sendTextAndGetKey('grupo', 'sem menção');
  assert.deepEqual(delivered, { text: 'sem menção' });
});

test('downloadVideo não usa seletor fixo de 50M, usa o caminho impresso e valida tamanho/erros', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pisholau-dl-test-'));
  try {
    const chosen = path.join(dir, 'video-escolhido.mp4');
    await writeFile(path.join(dir, 'aaa-outro.mp4'), Buffer.from('outro'));
    let seenArgs = null;
    const run = async (command, args) => {
      assert.equal(command, 'yt-dlp');
      seenArgs = args;
      await writeFile(chosen, Buffer.from('video-bytes'));
      return {
        stdout: `[youtube] baixando\n${chosen}\n`,
        stderr: '',
        code: 0,
      };
    };
    const result = await downloadVideo('https://youtu.be/abc', dir, { run });
    assert.equal(result.fileName, 'video-escolhido.mp4');
    assert.equal(result.buffer.toString(), 'video-bytes');
    assert.equal(result.filePath, chosen);
    const formatIndex = seenArgs.indexOf('-f');
    assert.ok(formatIndex >= 0);
    assert.doesNotMatch(seenArgs[formatIndex + 1], /filesize<50M/i);
    assert.match(seenArgs[formatIndex + 1], /height<=1080/);
    assert.ok(seenArgs.includes('--max-filesize'));
    assert.deepEqual(seenArgs.slice(seenArgs.indexOf('--print'), seenArgs.indexOf('--print') + 2), [
      '--print',
      'after_move:filepath',
    ]);

    // Arquivo final acima do limite é apagado e classificado.
    const tooBig = path.join(dir, 'grande.mp4');
    await assert.rejects(
      () => downloadVideo('https://youtu.be/abc', dir, {
        maxBytes: 4,
        run: async () => {
          await writeFile(tooBig, Buffer.from('1234567890'));
          return { stdout: `${tooBig}\n`, stderr: '', code: 0 };
        },
      }),
      (error) => error.code === 'VIDEO_TOO_LARGE',
    );
    await assert.rejects(() => access(tooBig));

    // Erro anti-bot do yt-dlp é classificado para o router explicar a causa.
    await assert.rejects(
      () => downloadVideo('https://youtu.be/abc', dir, {
        run: async () => {
          const error = new Error('yt-dlp falhou (código 1): ERROR: Sign in to confirm you\'re not a bot');
          error.stderr = 'ERROR: Sign in to confirm you\'re not a bot. Use --cookies';
          error.exitCode = 1;
          throw error;
        },
      }),
      (error) => error.code === 'YOUTUBE_ANTIBOT',
    );

    // Timeout continua identificável como ETIMEDOUT.
    await assert.rejects(
      () => downloadVideo('https://youtu.be/abc', dir, {
        run: async () => {
          const error = new Error('yt-dlp excedeu o tempo limite');
          error.code = 'ETIMEDOUT';
          throw error;
        },
      }),
      (error) => error.code === 'ETIMEDOUT',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('figsom valida áudio antes de converter e informa quando o vídeo não tem som', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pisholau-figsom-sem-audio-'));
  try {
    const videoPath = path.join(dir, 'sem-audio.mp4');
    const generated = spawnSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=blue:s=32x32:d=1',
      '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      videoPath,
    ]);
    assert.equal(generated.status, 0, generated.stderr.toString());
    const input = await readFile(videoPath);
    await assert.rejects(
      () => createAnimatedSticker(input, dir, { withSound: true }),
      (error) => /precisa ter áudio/i.test(error.userMessage ?? ''),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
