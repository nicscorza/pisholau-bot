import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
  normalizeStickerFit,
} from '../src/utils/sticker.js';

test('normalizeStickerFit defaults to centered crop and recognizes every alias', () => {
  assert.equal(normalizeStickerFit(undefined), 'crop');
  assert.equal(normalizeStickerFit(''), 'crop');
  assert.equal(normalizeStickerFit('crop'), 'crop');
  assert.equal(normalizeStickerFit('cortar'), 'crop');
  assert.equal(normalizeStickerFit('inteiro'), 'pad');
  assert.equal(normalizeStickerFit('pad'), 'pad');
  assert.equal(normalizeStickerFit('esticar'), 'stretch');
  assert.equal(normalizeStickerFit('fill'), 'stretch');
});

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

test('!figsom requests a video and sends an audio sticker for a quoted video with sound', async () => {
  const db = createDatabase(':memory:');
  const directory = await mkdtemp(path.join(tmpdir(), 'pisholau-figsom-test-'));
  try {
    const router = createRouter({ games: [], gameManager: new GameManager(), db, cooldownMs: 0 });
    const sent = [];
    const videoPath = path.join(directory, 'source.mp4');
    const generated = spawnSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=red:s=16x16:d=2',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      videoPath,
    ]);
    assert.equal(generated.status, 0, generated.stderr.toString());
    const video = await readFile(videoPath);
    const stickers = [];
    const transport = {
      sendText: async (_jid, message) => sent.push(message),
      downloadMedia: async () => [video],
      sendSticker: async (_jid, sticker, sound) => {
        stickers.push({ sticker, sound });
        return true;
      },
    };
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
      text: '!figsom inteiro',
      msg: {
        message: {
          extendedTextMessage: {
            text: '!figsom',
            contextInfo: { quotedMessage: { videoMessage: { mimetype: 'video/mp4' } } },
          },
        },
      },
    });
    assert.equal(stickers.length, 1);
    assert.ok(stickers[0].sticker.length > 0);
    assert.ok(stickers[0].sound.length > 0);
    assert.ok(stickers[0].sound.length <= 1_000_000);
    assert.equal(stickers[0].sound.toString('ascii', 0, 4), 'OggS');
    assert.ok(stickers[0].sound.subarray(0, 512).includes('OpusHead'));
    const soundPath = path.join(directory, 'sound.ogg');
    await writeFile(soundPath, stickers[0].sound);
    const soundInfo = spawnSync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'stream=codec_name,channels,sample_rate',
      '-of', 'json',
      soundPath,
    ]);
    assert.equal(soundInfo.status, 0, soundInfo.stderr.toString());
    const audioStream = JSON.parse(soundInfo.stdout.toString()).streams[0];
    assert.equal(audioStream.codec_name, 'opus');
    assert.equal(audioStream.channels, 1);
    assert.equal(Number(audioStream.sample_rate), 48_000);
    assert.ok(stickers[0].sound.length <= 100_000);
    assert.doesNotMatch(sent.join('\n'), /ainda não são suportadas/);
  } finally {
    await rm(directory, { recursive: true, force: true });
    db.close();
  }
});

test('8-second high-motion videos fit the animated sticker output limit', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pisholau-sticker-motion-test-'));
  try {
    const generated = spawnSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=512x512:rate=24:duration=8',
      '-vf', 'noise=alls=60:allf=t+u',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '34',
      '-pix_fmt', 'yuv420p', '-threads', '2',
      path.join(directory, 'source.mp4'),
    ]);
    assert.equal(generated.status, 0, generated.stderr.toString());
    const input = await readFile(path.join(directory, 'source.mp4'));
    assert.ok(input.length < 16 * 1024 * 1024);
    const result = await createAnimatedSticker(input, directory);
    const sticker = await injectStickerExif(
      result.buffer,
      createStickerMetadata('Maria'),
      path.join(directory, 'sticker-with-metadata.webp'),
    );
    assert.equal(result.wasTrimmed, false);
    assert.ok(sticker.length <= 500 * 1024);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('12-second detailed HD videos adapt compression and duration to fit with EXIF', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pisholau-sticker-hd-test-'));
  try {
    const sourcePath = path.join(directory, 'source.mp4');
    const generated = spawnSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=24:duration=12',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12',
      '-vf', 'scale=320:180:flags=neighbor,noise=alls=100:allf=t+u,scale=1280:720:flags=neighbor',
      '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast',
      '-b:v', '10M', '-maxrate', '10M', '-bufsize', '20M',
      '-pix_fmt', 'yuv420p', '-threads', '2', '-c:a', 'aac', '-b:a', '64k',
      sourcePath,
    ]);
    assert.equal(generated.status, 0, generated.stderr.toString());
    const input = await readFile(sourcePath);
    assert.ok(input.length < 16 * 1024 * 1024);

    const result = await createAnimatedSticker(input, directory, { withSound: true });
    const sticker = await injectStickerExif(
      result.buffer,
      createStickerMetadata('Maria'),
      path.join(directory, 'sticker-with-metadata.webp'),
    );
    const stickerPath = path.join(directory, 'verified.webp');
    await writeFile(stickerPath, sticker);
    const probe = spawnSync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'stream=codec_name,width,height',
      '-of', 'json',
      stickerPath,
    ]);
    assert.equal(probe.status, 0, probe.stderr.toString());
    const videoStream = JSON.parse(probe.stdout.toString()).streams[0];
    assert.equal(videoStream.codec_name, 'webp_anim');
    assert.equal(Number(videoStream.width), 512);
    assert.equal(Number(videoStream.height), 512);
    assert.ok(sticker.length <= 500 * 1024);
    assert.deepEqual(getExifJson(sticker)['sticker-pack-name'], '🤖 Pisholau Bot');

    const soundPath = path.join(directory, 'sound.ogg');
    await writeFile(soundPath, result.sound);
    const soundProbe = spawnSync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      soundPath,
    ]);
    assert.equal(soundProbe.status, 0, soundProbe.stderr.toString());
    assert.ok(Number(soundProbe.stdout.toString().trim()) <= result.durationUsed + 0.1);
    t.diagnostic(
      `Perfil usado: ${result.compressionProfile.scale}px, ${result.compressionProfile.fps} fps, q:v ${result.compressionProfile.quality}; duração: ${result.durationUsed}s.`,
    );
    assert.ok(result.compressionProfile.scale <= 256 || result.wasDurationReduced);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('animated framing modes output 512x512 without FFmpeg errors', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pisholau-sticker-framing-test-'));
  try {
    const generated = spawnSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=red:s=64x128:d=1',
      '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      path.join(directory, 'portrait.mp4'),
    ]);
    assert.equal(generated.status, 0, generated.stderr.toString());
    const input = await readFile(path.join(directory, 'portrait.mp4'));

    for (const fit of [undefined, 'crop', 'esticar', 'inteiro']) {
      const { buffer } = await createAnimatedSticker(input, directory, { fit });
      const outputPath = path.join(directory, `${fit ?? 'crop-default'}.webp`);
      await writeFile(outputPath, buffer);
      const probe = spawnSync('ffprobe', [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=width,height',
        '-of', 'csv=s=x:p=0',
        outputPath,
      ]);
      assert.equal(probe.status, 0, probe.stderr.toString());
      assert.equal(probe.stdout.toString().trim(), '512x512');

      if (fit === 'inteiro') {
        const decoded = spawnSync('ffmpeg', [
          '-hide_banner', '-loglevel', 'error',
          '-i', outputPath,
          '-frames:v', '1',
          '-pix_fmt', 'rgba',
          '-f', 'rawvideo',
          'pipe:1',
        ]);
        assert.equal(decoded.status, 0, decoded.stderr.toString());
        const transparentPixelAlpha = decoded.stdout[((256 * 512) * 4) + 3];
        assert.equal(transparentPixelAlpha, 0);
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('!fig applies framing modes to images and keeps the output square', async () => {
  const db = createDatabase(':memory:');
  const router = createRouter({ games: [], gameManager: new GameManager(), db, cooldownMs: 0 });
  const image = await sharp({
    create: { width: 64, height: 128, channels: 3, background: '#ff0000' },
  }).png().toBuffer();
  const stickers = [];
  const sentTexts = [];
  try {
    for (const [index, text] of ['!fig', '!fig cortar', '!fig fill', '!fig pad'].entries()) {
      await router.handle({
        transport: {
          downloadMedia: async () => [image],
          sendSticker: async (_jid, sticker) => {
            stickers.push({ text, sticker });
            return true;
          },
          sendText: async (_jid, message) => sentTexts.push({ text, message }),
        },
        groupJid: 'group',
        senderJid: `sticker-framing-${index}`,
        text,
        msg: { message: { imageMessage: { mimetype: 'image/png' } } },
      });
    }

    assert.equal(stickers.length, 4);
    for (const { sticker } of stickers) {
      const { width, height } = await sharp(sticker).metadata();
      assert.equal(width, 512);
      assert.equal(height, 512);
    }
    const padded = await sharp(stickers[3].sticker).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    assert.equal(padded.data[(256 * padded.info.width) * padded.info.channels + 3], 0);
    assert.equal(padded.data[3], 0);
    assert.equal(padded.data[((padded.info.height - 1) * padded.info.width) * padded.info.channels + 3], 0);
    assert.ok(sentTexts.some(({ text, message }) => text === '!fig' && /cortou algum detalhe/.test(message)));
    assert.ok(sentTexts.some(({ text, message }) => text === '!fig cortar' && /cortou algum detalhe/.test(message)));
    assert.ok(!sentTexts.some(({ text }) => text === '!fig pad'));
  } finally {
    db.close();
  }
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
  const db = createDatabase(':memory:');
  const directory = await mkdtemp(path.join(tmpdir(), 'pisholau-sticker-test-'));
  try {
    const router = createRouter({ games: [], gameManager: new GameManager(), db, cooldownMs: 0 });
    const generated = spawnSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=red:s=64x128:d=11',
      '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      path.join(directory, 'source.mp4'),
    ]);
    assert.equal(generated.status, 0, generated.stderr.toString());
    const input = await readFile(path.join(directory, 'source.mp4'));
    const events = [];
    await router.handle({
      transport: {
        downloadMedia: async () => [input],
        sendSticker: async (_jid, sticker) => {
          events.push({ type: 'sticker', sticker });
          return true;
        },
        sendText: async (_jid, text) => events.push({ type: 'text', text }),
      },
      groupJid: 'group',
      senderJid: 'sticker-cut-duration-user',
      text: '!fig crop',
      msg: { message: { videoMessage: { mimetype: 'video/mp4' } } },
    });
    assert.deepEqual(events.map(({ type }) => type), ['sticker', 'text']);
    assert.match(events[1].text, /10 primeiros segundos/);
    assert.match(events[1].text, /cortou algum detalhe/);
    assert.equal((events[1].text.match(/10 primeiros segundos/g) ?? []).length, 1);
    const outputPath = path.join(directory, 'sticker-output.webp');
    const taggedSticker = events[0].sticker;
    await writeFile(outputPath, taggedSticker);
    const probe = spawnSync('ffprobe', [
      '-v', 'error',
      '-count_frames', '-select_streams', 'v:0',
      '-show_entries', 'stream=nb_read_frames',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      outputPath,
    ]);
    assert.equal(probe.status, 0, probe.stderr.toString());
    assert.equal(Number(probe.stdout.toString().trim()), 120);
    assert.ok(taggedSticker.length <= 500 * 1024);
    assert.deepEqual(getExifJson(taggedSticker)['sticker-pack-name'], '🤖 Pisholau Bot');
  } finally {
    await rm(directory, { recursive: true, force: true });
    db.close();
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
