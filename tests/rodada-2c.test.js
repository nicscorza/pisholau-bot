import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDatabase } from '../src/db/database.js';
import { GameManager } from '../src/core/gameManager.js';
import { createRouter, parseStickerCommandArgs } from '../src/core/router.js';
import {
  detectMediaTypeFromUrl,
  downloadPlaylistZip,
  MAX_PLAYLIST_ITEMS,
  PLAYLIST_TIMEOUT_MS,
} from '../src/utils/mediaDownloader.js';

const OWNER = '5511999990000@s.whatsapp.net';
const BOT = '5511999999999@s.whatsapp.net';
const ALICE = '5511999990002@s.whatsapp.net';
const BOB = '5511999990003@s.whatsapp.net';
const GROUP_A = 'rodada2c-a@g.us';

async function createHarness(routerOptions = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pisholau-r2c-'));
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
    async sendSticker(jid, sticker, sound) {
      sent.push({ type: 'sticker', jid, sticker, sound });
      return true;
    },
    async getGroupMetadata() {
      return {
        subject: 'Grupo Teste',
        participants: [
          { id: ALICE, notify: 'Alice' },
          { id: BOB, notify: 'Bob' },
          { id: BOT, notify: 'Pisholau' },
        ],
      };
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
    isAdmin: async () => false,
    ...overrides,
  });
  return {
    db,
    sent,
    handle,
    async cleanup() {
      gameManager.endAll();
      db.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test('playlist MP3 aceita até 100 faixas, timeout ampliado e continua se yt-dlp pular faixas indisponíveis', async () => {
  assert.equal(MAX_PLAYLIST_ITEMS, 100);
  assert.ok(PLAYLIST_TIMEOUT_MS >= 15 * 60 * 1000);

  const dir = await mkdtemp(path.join(os.tmpdir(), 'pisholau-pl-'));
  try {
    let seenArgs = null;
    const mockRun = async (command, args, opts) => {
      if (command === 'yt-dlp') {
        seenArgs = args;
        assert.equal(opts.allowNonZeroExit, true);
        const tracksDir = path.join(dir, 'tracks');
        await mkdir(tracksDir, { recursive: true });
        await writeFile(path.join(tracksDir, '001 - Faixa A.mp3'), Buffer.from('mp3-a'));
        await writeFile(path.join(tracksDir, '002 - Faixa B.mp3'), Buffer.from('mp3-b'));
        return {
          stdout: '',
          stderr: 'ERROR: [youtube] xyz: Video unavailable\nERROR: [youtube] abc: Private video',
          code: 1,
        };
      }
      if (command === 'zip') {
        const zipPath = args[2];
        await writeFile(zipPath, Buffer.from('fake-zip-bytes'));
        return { stdout: '', stderr: '', code: 0 };
      }
      throw new Error(`comando inesperado: ${command}`);
    };

    const res = await downloadPlaylistZip('https://www.youtube.com/playlist?list=PL123', dir, {
      run: mockRun,
    });
    assert.ok(seenArgs.includes('--yes-playlist'));
    assert.ok(seenArgs.includes('--ignore-errors'));
    assert.ok(seenArgs.includes('--no-abort-on-error'));
    assert.equal(seenArgs[seenArgs.indexOf('--playlist-end') + 1], '100');
    assert.equal(res.trackCount, 2);
    assert.equal(res.skippedCount, 2);
    assert.ok(res.size > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('downloadPlaylistZip lança NO_TRACKS quando nenhuma faixa pôde ser baixada', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pisholau-pl-empty-'));
  try {
    await assert.rejects(
      () => downloadPlaylistZip('https://www.youtube.com/playlist?list=PL456', dir, {
        run: async () => ({ stdout: '', stderr: 'ERROR: [youtube] 1: Private video', code: 1 }),
      }),
      (err) => err.code === 'NO_TRACKS' && /Private video/.test(err.message),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('!ajuda mostra comandos principais por categoria, IA e configs rápidas', async () => {
  const t = await createHarness();
  try {
    await t.handle('!ajuda', { senderJid: ALICE });
    const main = t.sent.at(-1).text;
    assert.match(main, /Conversar com a IA/);
    assert.match(main, /!xp on\/off/);
    assert.match(main, /!gartic/);
    assert.match(main, /!fig \[modo\] \[link\]/);
    assert.match(main, /!figsom \[modo\] \[link\]/);
    assert.match(main, /!daily/);
    assert.match(main, /!perfil/);
    assert.match(main, /!baixar <link>/);
    assert.match(main, /100/);
    assert.match(main, /!sorteio/);
    assert.match(main, /!sorteioitem/);
    assert.match(main, /!advertir/);
    assert.match(main, /!ping/);
    assert.doesNotMatch(main, /!ajuda dono/);

    await t.handle('!ajuda', { senderJid: OWNER });
    assert.match(t.sent.at(-1).text, /!ajuda dono/);
  } finally {
    await t.cleanup();
  }
});

test('parseStickerCommandArgs aceita link e modo em qualquer ordem', () => {
  assert.deepEqual(
    parseStickerCommandArgs(['inteiro', 'https://exemplo.com/video.mp4']),
    { url: 'https://exemplo.com/video.mp4', fit: 'inteiro' },
  );
  assert.deepEqual(
    parseStickerCommandArgs(['https://exemplo.com/video.mp4', 'inteiro']),
    { url: 'https://exemplo.com/video.mp4', fit: 'inteiro' },
  );
  assert.deepEqual(
    parseStickerCommandArgs(['esticar', 'https://exemplo.com/img.png']),
    { url: 'https://exemplo.com/img.png', fit: 'esticar' },
  );
  assert.deepEqual(
    parseStickerCommandArgs(['cortar']),
    { url: null, fit: 'cortar' },
  );
  assert.deepEqual(
    parseStickerCommandArgs([]),
    { url: null, fit: undefined },
  );
});

test('detectMediaTypeFromUrl distingue imagem e vídeo por extensão e Content-Type', async () => {
  assert.equal(await detectMediaTypeFromUrl('https://site.com/foto.png?size=large'), 'image');
  assert.equal(await detectMediaTypeFromUrl('https://site.com/foto.jpg'), 'image');
  assert.equal(await detectMediaTypeFromUrl('https://site.com/foto.webp'), 'image');
  assert.equal(await detectMediaTypeFromUrl('https://site.com/clip.mp4'), 'video');
  assert.equal(await detectMediaTypeFromUrl('https://site.com/anim.gif'), 'video');

  const headImage = async () => ({ headers: { get: () => 'image/jpeg; charset=utf-8' } });
  const headVideo = async () => ({ headers: { get: () => 'video/mp4' } });
  const headGif = async () => ({ headers: { get: () => 'image/gif' } });
  assert.equal(await detectMediaTypeFromUrl('https://site.com/media/123', { fetchFn: headImage }), 'image');
  assert.equal(await detectMediaTypeFromUrl('https://site.com/media/456', { fetchFn: headVideo }), 'video');
  assert.equal(await detectMediaTypeFromUrl('https://site.com/media/789', { fetchFn: headGif }), 'video');
});

test('!sorteio sorteia membro do grupo por padrão, !sorteioitem sorteia opções e !sorteio numero sorteia número', async () => {
  const t = await createHarness();
  try {
    await t.handle('!sorteio');
    const memberMsg = t.sent.at(-1);
    assert.match(memberMsg.text, /A pessoa sorteada foi @551199999000[23]!/);
    assert.equal(memberMsg.mentions.length, 1);
    assert.ok([ALICE, BOB].includes(memberMsg.mentions[0]));
    assert.notEqual(memberMsg.mentions[0], BOT);

    await t.handle('!sorteioitem pizza, lanche, sushi');
    assert.match(t.sent.at(-1).text, /Resultado: \*(pizza|lanche|sushi)\*!/);

    await t.handle('!sorteio item vermelho azul verde');
    assert.match(t.sent.at(-1).text, /Resultado: \*(vermelho|azul|verde)\*!/);

    await t.handle('!sorteio numero 1 10');
    assert.match(t.sent.at(-1).text, /entre \*1\* e \*10\*\): \*\d+\*/);

    await t.handle('!sorteio', { isGroup: false });
    assert.match(t.sent.at(-1).text, /só funciona em grupos/i);
  } finally {
    await t.cleanup();
  }
});
