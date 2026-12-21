import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { downloadContentFromMessage, normalizeMessageContent } from '@whiskeysockets/baileys';
import WebP from 'node-webpmux';
import sharp from 'sharp';
import { errMsg, log } from '../core/logger.js';

const MAX_INPUT_SIZE = 16 * 1024 * 1024;
const MAX_OUTPUT_SIZE = 500 * 1024;
const MAX_VIDEO_SECONDS = 10;
const COOLDOWN_MS = 10_000;
const PROCESS_TIMEOUT_MS = 20_000;
const lastStickerAt = new Map();
const MAX_METADATA_LENGTH = 40;

function truncateMetadataText(value) {
  return [...String(value ?? '').trim()].slice(0, MAX_METADATA_LENGTH).join('');
}

export function createStickerMetadata(memberName = 'Jogador') {
  const name = String(memberName ?? '').trim() || 'Jogador';
  const publisherPrefix = 'Criado por: ';
  const publisherSuffix = ' • Dono: Níc';
  const availableNameLength = MAX_METADATA_LENGTH - [...publisherPrefix].length - [...publisherSuffix].length;
  const member = [...name].slice(0, availableNameLength).join('');
  return {
    'sticker-pack-id': 'pisholau-bot',
    'sticker-pack-name': '🤖 Pisholau Bot',
    'sticker-pack-publisher': `${publisherPrefix}${member}${publisherSuffix}`,
  };
}

export function parseStickerMetadata(text = '', memberName = 'Jogador') {
  text = String(text);
  const separator = text.indexOf('|');
  const pack = truncateMetadataText(separator < 0 ? text : text.slice(0, separator));
  const author = separator < 0
    ? truncateMetadataText(memberName) || 'Jogador'
    : truncateMetadataText(text.slice(separator + 1)) || truncateMetadataText(memberName) || 'Jogador';
  return pack ? {
    'sticker-pack-id': 'pisholau-bot',
    'sticker-pack-name': pack,
    'sticker-pack-publisher': author,
  } : null;
}

function makeExifData(metadata) {
  const json = Buffer.from(JSON.stringify(metadata), 'utf8');
  const exif = Buffer.from('49492a00080000000100415707000000000016000000', 'hex');
  exif.writeUInt32LE(json.length, 14);
  return Buffer.concat([exif, json]);
}

export async function injectStickerExif(webp, metadata, outputPath) {
  if (!outputPath) throw new Error('É necessário informar o caminho temporário do WebP');
  const image = new WebP.Image();
  await image.load(webp);
  image.exif = makeExifData(metadata);
  await image.save(outputPath);
  return readFile(outputPath);
}

function getQuotedSticker(message) {
  const content = normalizeMessageContent(message);
  const quoted = normalizeMessageContent(content?.extendedTextMessage?.contextInfo?.quotedMessage);
  return quoted?.stickerMessage ? { type: 'sticker', message: quoted.stickerMessage } : null;
}

export function getStickerMedia(message) {
  const content = normalizeMessageContent(message);
  for (const candidate of [content, normalizeMessageContent(content?.extendedTextMessage?.contextInfo?.quotedMessage)]) {
    if (candidate?.imageMessage) return { type: 'image', message: candidate.imageMessage };
    if (candidate?.videoMessage) return { type: 'video', message: candidate.videoMessage };
  }
  return null;
}

class StickerError extends Error {
  constructor(message, userMessage) {
    super(message);
    this.userMessage = userMessage;
  }
}

function runProcess(command, args) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      reject(error);
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error(`${command} excedeu o tempo limite`));
    }, PROCESS_TIMEOUT_MS);

    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    }

    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout = (stdout + chunk).slice(-4096);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-4096);
    });
    child.once('error', (error) => finish(error));
    child.once('close', (code) => {
      if (code === 0) finish(null, stdout.trim());
      else finish(new Error(`${command} terminou com código ${code}: ${stderr.trim()}`));
    });
  });
}

async function downloadMedia(media, transport) {
  if (Number(media.message.fileLength) > MAX_INPUT_SIZE) {
    throw new StickerError('Mídia excede o limite de entrada.', '⚠️ A mídia deve ter no máximo 16 MB.');
  }
  const stream = transport.downloadMedia
    ? await transport.downloadMedia(media.message, media.type)
    : await downloadContentFromMessage(media.message, media.type);
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > MAX_INPUT_SIZE) {
      throw new StickerError('Mídia excede o limite de entrada.', '⚠️ A mídia deve ter no máximo 16 MB.');
    }
    chunks.push(chunk);
  }
  if (!total) throw new StickerError('Mídia baixada vazia.', '⚠️ Não consegui ler essa mídia. Tente enviá-la novamente.');
  return Buffer.concat(chunks, total);
}

async function createStaticSticker(input) {
  const output = await sharp(input, { limitInputPixels: 40_000_000 })
    .rotate()
    .resize(512, 512, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 80 })
    .toBuffer();
  if (output.length > MAX_OUTPUT_SIZE) {
    throw new StickerError('Figurinha excede o limite de saída.', '⚠️ A figurinha ficou grande demais. Tente usar uma imagem menor.');
  }
  return output;
}

export async function createAnimatedSticker(input, directory) {
  const inputPath = path.join(directory, 'input');
  const outputPath = path.join(directory, 'sticker.webp');
  await writeFile(inputPath, input);
  const durationText = await runProcess('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    inputPath,
  ]);
  const duration = Number(durationText);
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new StickerError('Duração de vídeo inválida.', '⚠️ Não consegui ler a duração do vídeo.');
  }

  await runProcess('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', inputPath,
    '-t', String(MAX_VIDEO_SECONDS),
    '-an',
    '-vf', 'fps=10,scale=512:512:force_original_aspect_ratio=decrease:flags=lanczos,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,format=yuva420p',
    '-loop', '0',
    '-c:v', 'libwebp',
    '-lossless', '0',
    '-q:v', '65',
    '-preset', 'picture',
    '-threads', '2',
    outputPath,
  ]);
  const outputInfo = await stat(outputPath);
  if (outputInfo.size > MAX_OUTPUT_SIZE) {
    throw new StickerError('Figurinha excede o limite de saída.', '⚠️ A figurinha animada ficou grande demais. Tente usar um vídeo menor.');
  }
  return { buffer: await readFile(outputPath), wasTrimmed: duration > MAX_VIDEO_SECONDS };
}

export async function createSticker(ctx, { videoOnly = false, memberName = 'Jogador' } = {}) {
  const media = getStickerMedia(ctx.msg?.message);
  if (!media) {
    const acceptedMedia = videoOnly ? 'um vídeo' : 'uma imagem ou vídeo';
    await ctx.transport.sendText(ctx.groupJid, `📸 Envie ${acceptedMedia} com ${ctx.prefix}${videoOnly ? 'figsom' : 'fig'}, ou responda à mídia com o comando.`);
    return;
  }
  if (videoOnly && media.type !== 'video') {
    await ctx.transport.sendText(ctx.groupJid, `🎞️ ${ctx.prefix}figsom funciona com vídeo. Envie um vídeo ou responda a um com o comando.`);
    return;
  }
  if (videoOnly) {
    await ctx.transport.sendText(
      ctx.groupJid,
      '🔊 Figurinhas com som ainda não são suportadas pela versão atual do Baileys. Atualize o Baileys quando esse formato estiver disponível.',
    );
    return;
  }

  const now = Date.now();
  if (await isOnCooldown(ctx, now)) return;

  let directory;
  try {
    const input = await downloadMedia(media, ctx.transport);
    directory = await mkdtemp(path.join(tmpdir(), 'pisholau-sticker-'));
    const result = media.type === 'image'
      ? { buffer: await createStaticSticker(input), wasTrimmed: false }
      : await createAnimatedSticker(input, directory);
    result.buffer = await injectStickerExif(
      result.buffer,
      createStickerMetadata(memberName),
      path.join(directory, 'sticker-with-metadata.webp'),
    );
    if (result.buffer.length > MAX_OUTPUT_SIZE) {
      throw new StickerError('Figurinha excede o limite de saída.', '⚠️ A figurinha ficou grande demais para enviar.');
    }
    const sent = await ctx.transport.sendSticker(ctx.groupJid, result.buffer);
    if (!sent) {
      await ctx.transport.sendText(ctx.groupJid, '😕 Não consegui enviar a figurinha. Tente novamente.');
    } else if (result.wasTrimmed) {
      await ctx.transport.sendText(ctx.groupJid, '✂️ O vídeo tinha mais de 10s; usei apenas os 10 primeiros segundos.');
    }
  } catch (error) {
    log.error(`[${ctx.groupJid}] falha ao criar figurinha: ${errMsg(error)}`);
    const message = error instanceof StickerError
      ? error.userMessage
      : '😕 Não consegui criar a figurinha. Verifique a mídia e tente novamente.';
    await ctx.transport.sendText(ctx.groupJid, message);
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}

async function isOnCooldown(ctx, now = Date.now()) {
  const cooldownKey = [ctx.senderJid, ...(ctx.senderAltJids ?? [])].sort().join('|');
  const previous = lastStickerAt.get(cooldownKey) ?? 0;
  if (now - previous < COOLDOWN_MS) {
    await ctx.transport.sendText(ctx.groupJid, '⏳ Aguarde 10 segundos antes de criar outra figurinha.');
    return true;
  }
  lastStickerAt.set(cooldownKey, now);
  if (lastStickerAt.size > 5000) {
    for (const [user, timestamp] of lastStickerAt) {
      if (now - timestamp > COOLDOWN_MS * 6) lastStickerAt.delete(user);
    }
  }
  return false;
}

export async function renameSticker(ctx, text, memberName = 'Jogador') {
  const quotedSticker = getQuotedSticker(ctx.msg?.message);
  const metadata = parseStickerMetadata(text, memberName);
  if (!quotedSticker || !metadata) {
    await ctx.transport.sendText(
      ctx.groupJid,
      `Responda a uma figurinha com: ${ctx.prefix ?? '!'}renomear Pacote | Autor`,
    );
    return;
  }
  if (await isOnCooldown(ctx)) return;

  let directory;
  try {
    const input = await downloadMedia(quotedSticker, ctx.transport);
    directory = await mkdtemp(path.join(tmpdir(), 'pisholau-sticker-'));
    const outputPath = path.join(directory, 'renamed.webp');
    const output = await injectStickerExif(input, metadata, outputPath);
    if (output.length > MAX_OUTPUT_SIZE) {
      throw new StickerError('Figurinha excede o limite de saída.', '⚠️ A figurinha ficou grande demais para enviar.');
    }
    const sent = await ctx.transport.sendSticker(ctx.groupJid, output);
    if (!sent) await ctx.transport.sendText(ctx.groupJid, '😕 Não consegui enviar a figurinha. Tente novamente.');
  } catch (error) {
    log.error(`[${ctx.groupJid}] falha ao renomear figurinha: ${errMsg(error)}`);
    const message = error instanceof StickerError
      ? error.userMessage
      : '😕 Não consegui renomear a figurinha. Tente novamente.';
    await ctx.transport.sendText(ctx.groupJid, message);
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}
