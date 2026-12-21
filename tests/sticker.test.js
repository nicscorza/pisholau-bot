import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createDatabase } from '../src/db/database.js';
import { GameManager } from '../src/core/gameManager.js';
import { createRouter } from '../src/core/router.js';
import {
  createAnimatedSticker,
  createStickerMetadata,
  getStickerMedia,
  injectStickerExif,
  parseStickerMetadata,
} from '../src/utils/sticker.js';

function getExifJson(webp) {
  for (let offset = 12; offset < webp.length;) {
    const type = webp.toString('ascii', offset, offset + 4);
    const size = webp.readUInt32LE(offset + 4);
    if (type === 'EXIF') {
      const data = webp.subarray(offset + 8, offset + 8 + size);
      const jsonOffset = data.readUInt32LE(18);
      const jsonLength = data.readUInt32LE(14);
      return JSON.parse(data.toString('utf8', jsonOffset, jsonOffset + jsonLength));
    }
    offset += 8 + size + (size % 2);
  }
  assert.fail('WebP não contém chunk EXIF');
}

test('getStickerMedia recognizes current and quoted image/video messages', () => {
  assert.deepEqual(getStickerMedia({ imageMessage: {} }), { type: 'image', message: {} });
  assert.deepEqual(getStickerMedia({ videoMessage: {} }), { type: 'video', message: {} });
  assert.deepEqual(
    getStickerMedia({
      extendedTextMessage: {
        text: '!fig',
        contextInfo: { quotedMessage: { videoMessage: { mimetype: 'video/mp4' } } },
      },
    }),
    { type: 'video', message: { mimetype: 'video/mp4' } },
  );
  assert.equal(getStickerMedia({ conversation: '!fig' }), null);
});

test('!fig and aliases give usage instructions when no media is attached or quoted', async () => {
  const db = createDatabase(':memory:');
  const router = createRouter({ games: [], gameManager: new GameManager(), db, cooldownMs: 0 });
  const sent = [];
  for (const text of ['!fig', '!s', '!sticker']) {
    await router.handle({
      transport: { sendText: async (_jid, message) => sent.push(message) },
      groupJid: 'group',
      senderJid: 'user',
      text,
    });
  }
  assert.equal(sent.length, 3);
  assert.ok(sent.every((message) => message.includes('responda à mídia')));
  db.close();
});

test('!figsom requests a video and reports unsupported audio stickers for quoted videos', async () => {
  const db = createDatabase(':memory:');
  const router = createRouter({ games: [], gameManager: new GameManager(), db, cooldownMs: 0 });
  const sent = [];
  const transport = { sendText: async (_jid, message) => sent.push(message) };
  await router.handle({
    transport,
    groupJid: 'group',
    senderJid: 'user',
    text: '!figsom',
  });
  assert.match(sent.at(-1), /Envie um vídeo/);

  await router.handle({
    transport,
    groupJid: 'group',
    senderJid: 'user',
    text: '!figsom',
    msg: {
      message: {
        extendedTextMessage: {
          text: '!figsom',
          contextInfo: { quotedMessage: { videoMessage: { mimetype: 'video/mp4' } } },
        },
      },
    },
  });
  assert.match(sent.at(-1), /ainda não são suportadas/);
  db.close();
});

test('stickers receive the default pack and publisher EXIF metadata', async () => {
  const webp = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#ff0000' } })
    .webp()
    .toBuffer();
  assert.equal(createStickerMetadata()['sticker-pack-publisher'], 'Criado por: Jogador • Dono: Níc');
  const directory = await mkdtemp(path.join(tmpdir(), 'pisholau-sticker-exif-test-'));
  try {
    const sticker = await injectStickerExif(
      webp,
      createStickerMetadata('Maria'),
      path.join(directory, 'sticker.webp'),
    );
    assert.deepEqual(getExifJson(sticker), {
      'sticker-pack-id': 'pisholau-bot',
      'sticker-pack-name': '🤖 Pisholau Bot',
      'sticker-pack-publisher': 'Criado por: Maria • Dono: Níc',
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('sticker rename metadata supports package-only input and limits package and author lengths', () => {
  assert.deepEqual(parseStickerMetadata('Meu pacote', 'Maria'), {
    'sticker-pack-id': 'pisholau-bot',
    'sticker-pack-name': 'Meu pacote',
    'sticker-pack-publisher': 'Maria',
  });
  const metadata = parseStickerMetadata(`${'P'.repeat(45)} | ${'A'.repeat(45)}`, 'Maria');
  assert.equal([...metadata['sticker-pack-name']].length, 40);
  assert.equal([...metadata['sticker-pack-publisher']].length, 40);
});

test('animated stickers are cut to the first 10 seconds', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pisholau-sticker-test-'));
  try {
    const generated = spawnSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=red:s=16x16:d=11',
      '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      path.join(directory, 'source.mp4'),
    ]);
    assert.equal(generated.status, 0, generated.stderr.toString());
    const input = await readFile(path.join(directory, 'source.mp4'));
    const result = await createAnimatedSticker(input, directory);
    const outputPath = path.join(directory, 'sticker-output.webp');
    const taggedSticker = await injectStickerExif(
      result.buffer,
      createStickerMetadata('Maria'),
      outputPath,
    );
    const probe = spawnSync('ffprobe', [
      '-v', 'error', '-count_frames', '-select_streams', 'v:0',
      '-show_entries', 'stream=nb_read_frames', '-of', 'default=noprint_wrappers=1:nokey=1',
      outputPath,
    ]);
    assert.equal(probe.status, 0, probe.stderr.toString());
    assert.equal(result.wasTrimmed, true);
    assert.equal(Number(probe.stdout.toString().trim()), 100);
    assert.deepEqual(getExifJson(taggedSticker)['sticker-pack-name'], '🤖 Pisholau Bot');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('!renomear and !rename explain usage when no quoted sticker is provided', async () => {
  const db = createDatabase(':memory:');
  const router = createRouter({ games: [], gameManager: new GameManager(), db, cooldownMs: 0 });
  const sent = [];
  for (const text of ['!renomear', '!rename Pacote | Autor']) {
    await router.handle({
      transport: { sendText: async (_jid, message) => sent.push(message) },
      groupJid: 'group',
      senderJid: 'user',
      text,
    });
  }
  assert.equal(sent.length, 2);
  assert.ok(sent.every((message) => message.includes('Responda a uma figurinha')));
  db.close();
});

test('!renomear and !rename send quoted stickers with the requested metadata', async () => {
  const db = createDatabase(':memory:');
  const router = createRouter({ games: [], gameManager: new GameManager(), db, cooldownMs: 0 });
  const sourceSticker = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#00ff00' } })
    .webp()
    .toBuffer();
  const sentStickers = [];
  const sentTexts = [];
  const transport = {
    sendText: async (_jid, message) => sentTexts.push(message),
    downloadMedia: async () => [sourceSticker],
    sendSticker: async (_jid, sticker) => {
      sentStickers.push(sticker);
      return true;
    },
  };

  for (const { senderJid, text } of [
    { senderJid: 'renamer1', text: '!renomear Meu Pacote | Autora' },
    { senderJid: 'renamer2', text: '!rename Só Pacote' },
  ]) {
    await router.handle({
      transport,
      groupJid: 'group',
      senderJid,
      senderName: 'Maria',
      text,
      msg: {
        message: {
          extendedTextMessage: {
            contextInfo: { quotedMessage: { stickerMessage: { mimetype: 'image/webp' } } },
          },
        },
      },
    });
  }

  assert.equal(sentStickers.length, 2);
  assert.deepEqual(getExifJson(sentStickers[0]), {
    'sticker-pack-id': 'pisholau-bot',
    'sticker-pack-name': 'Meu Pacote',
    'sticker-pack-publisher': 'Autora',
  });
  assert.deepEqual(getExifJson(sentStickers[1]), {
    'sticker-pack-id': 'pisholau-bot',
    'sticker-pack-name': 'Só Pacote',
    'sticker-pack-publisher': 'Maria',
  });
  assert.deepEqual(sentTexts, []);
  db.close();
});
