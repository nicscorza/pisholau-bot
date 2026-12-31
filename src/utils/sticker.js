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
const MAX_AUDIO_OUTPUT_SIZE = 1_000_000;
const OUTPUT_METADATA_RESERVE = 1024;
const MAX_VIDEO_SECONDS = 10;
const ANIMATION_PROFILES = [
  { fps: 12, quality: 60 },
  { fps: 10, quality: 45 },
  { fps: 8, quality: 30 },
  { fps: 6, quality: 20 },
];
const ANIMATION_SCALES = [512, 384, 320];
const AGGRESSIVE_ANIMATION_PROFILES = [
  { scale: 256, fps: 6, quality: 15 },
  { scale: 256, fps: 5, quality: 10 },
  { scale: 224, fps: 5, quality: 8 },
];
const ANIMATION_COMPRESSION_STEPS = [
  ...ANIMATION_SCALES.flatMap((scale) => ANIMATION_PROFILES.map((profile) => ({ scale, ...profile }))),
  ...AGGRESSIVE_ANIMATION_PROFILES,
];
const ANIMATION_DURATIONS = [8, 6, 5, 4, 3, 2, 1];
const COOLDOWN_MS = 10_000;
const PROCESS_TIMEOUT_MS = 30_000;
const lastStickerAt = new Map();
const MAX_METADATA_LENGTH = 40;
const SUPPORTED_VIDEO_MIMETYPES = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/3gpp',
  'video/x-m4v',
  'image/gif',
  'video/gif',
]);
const VIDEO_CONVERSION_MESSAGE =
  'Ops! Esse vídeo não pôde ser convertido, tente um formato padrão como MP4, WEBM, MOV ou GIF.';
const IMAGE_CONVERSION_MESSAGE =
  'Ops! Essa imagem não pôde ser convertida, tente enviar em PNG, JPG ou WEBP.';

export function isSupportedStickerFit(fit) {
  const value = String(fit ?? '').toLocaleLowerCase('pt-BR').trim();
  return !value || ['crop', 'cortar', 'esticar', 'fill', 'inteiro', 'pad'].includes(value);
}

function stickerFitHelp(prefix, videoOnly = false) {
  const command = videoOnly ? 'figsom' : 'fig';
  const mediaPhrase = videoOnly ? 'Envie um vídeo' : 'Envie uma imagem ou vídeo';
  return (
    `📸 ${mediaPhrase} com *${prefix}${command}* ou responda à mídia com o comando.\n` +
    `Modos de corte: *cortar* (padrão, corta o centro em quadrado), ` +
    `*inteiro* (mantém tudo com fundo transparente) ou *esticar* (preenche o quadrado).\n` +
    `Formatos aceitos: imagens PNG, JPG ou WEBP; vídeos/GIF em MP4, WEBM ou MOV.`
  );
}

function isUnsupportedVideoMimetype(media) {
  const mimetype = String(media?.message?.mimetype ?? '').toLowerCase().split(';')[0].trim();
  if (!mimetype) return false;
  if (SUPPORTED_VIDEO_MIMETYPES.has(mimetype)) return false;
  // Alguns clientes enviam vídeos sem tipo específico; deixa o ffprobe decidir.
  if (mimetype === 'application/octet-stream' || mimetype === 'binary/octet-stream') return false;
  return mimetype.startsWith('video/') || mimetype.startsWith('image/');
}

function videoConversionError(cause) {
  const error = new StickerError('Falha ao converter vídeo ou GIF.', VIDEO_CONVERSION_MESSAGE);
  error.cause = cause;
  return error;
}

export function normalizeStickerFit(fit) {
  switch (String(fit ?? '').toLocaleLowerCase('pt-BR')) {
    case 'crop':
    case 'cortar':
      return 'crop';
    case 'esticar':
    case 'fill':
      return 'stretch';
    case 'inteiro':
    case 'pad':
      return 'pad';
    default:
      return 'crop';
  }
}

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
      stdout = (stdout + chunk).slice(-8192);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-8192);
    });
    child.once('error', (error) => {
      log.error(`[sticker] erro ao iniciar ${command}: ${errMsg(error)}`);
      finish(error);
    });
    child.once('close', (code) => {
      if (code === 0) finish(null, stdout.trim());
      else {
        const details = stderr.trim() || 'sem stderr';
        log.error(`[sticker] ${command} falhou (código ${code}): ${details}`);
        finish(new Error(`${command} terminou com código ${code}: ${details}`));
      }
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

async function createStaticSticker(input, fit) {
  const image = sharp(input, { limitInputPixels: 40_000_000 }).rotate();
  const mode = normalizeStickerFit(fit);
  const oriented = await image.clone().toBuffer({ resolveWithObject: true });
  const wasCropped = mode === 'crop' && oriented.info.width !== oriented.info.height;
  const output = await image
    .ensureAlpha()
    .resize(512, 512, {
      fit: mode === 'crop' ? 'cover' : mode === 'stretch' ? 'fill' : 'contain',
      ...(mode === 'pad' ? { background: { r: 0, g: 0, b: 0, alpha: 0 } } : {}),
    })
    .webp({ quality: 80, alphaQuality: 100 })
    .toBuffer();
  if (output.length > MAX_OUTPUT_SIZE) {
    throw new StickerError('Figurinha excede o limite de saída.', '⚠️ A figurinha ficou grande demais. Tente usar uma imagem menor.');
  }
  return { buffer: output, wasCropped };
}

export async function createAnimatedSticker(input, directory, { withSound = false, fit } = {}) {
  const inputPath = path.join(directory, 'input');
  const outputPath = path.join(directory, 'sticker.webp');
  const soundPath = path.join(directory, 'sound.ogg');
  const mode = normalizeStickerFit(fit);
  await writeFile(inputPath, input);
  let durationText;
  let dimensionsText;
  try {
    durationText = await runProcess('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      inputPath,
    ]);
    dimensionsText = await runProcess('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height',
      '-of', 'csv=s=x:p=0',
      inputPath,
    ]);
  } catch (error) {
    throw videoConversionError(error);
  }
  const duration = Number(durationText);
  if (!Number.isFinite(duration) || duration <= 0) {
    throw videoConversionError(new Error('duração de vídeo inválida'));
  }
  const [widthText, heightText] = String(dimensionsText).split('x');
  const originalWidth = Number(widthText);
  const originalHeight = Number(heightText);
  if (!Number.isFinite(originalWidth) || !Number.isFinite(originalHeight) || originalWidth <= 0 || originalHeight <= 0) {
    throw videoConversionError(new Error('stream de vídeo ausente ou inválido'));
  }
  let hasAudio = false;
  if (withSound) {
    // Valida o áudio antes de gastar tempo comprimindo o vídeo.
    try {
      const audioStream = await runProcess('ffprobe', [
        '-v', 'error',
        '-select_streams', 'a:0',
        '-show_entries', 'stream=codec_type',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        inputPath,
      ]);
      hasAudio = Boolean(audioStream.trim());
    } catch (error) {
      throw videoConversionError(error);
    }
    if (!hasAudio) {
      throw new StickerError('Vídeo sem faixa de áudio.', '🔊 O vídeo precisa ter áudio para criar uma figurinha com som.');
    }
  }
  const wasCropped = mode === 'crop'
    && Number.isFinite(originalWidth)
    && Number.isFinite(originalHeight)
    && originalWidth !== originalHeight;

  let sticker;
  const maximumDuration = Math.min(duration, MAX_VIDEO_SECONDS);
  const durations = [
    maximumDuration,
    ...ANIMATION_DURATIONS.filter((candidate) => candidate < maximumDuration),
  ];
  let selectedProfile;
  let selectedDuration;
  let conversionFailure = null;
  let hadConversionSuccess = false;
  for (const targetDuration of durations) {
    let durationHadSuccess = false;
    for (const { scale, fps, quality } of ANIMATION_COMPRESSION_STEPS) {
      try {
        await runProcess('ffmpeg', [
          '-hide_banner', '-loglevel', 'error', '-y',
          '-i', inputPath,
          '-map', '0:v:0',
          '-t', String(targetDuration),
          '-an', '-sn', '-dn',
          '-vf', mode === 'crop'
            ? `fps=${fps},scale=${scale}:${scale}:force_original_aspect_ratio=increase:flags=lanczos,crop=${scale}:${scale},scale=512:512,setsar=1,format=rgba`
            : mode === 'stretch'
              ? `fps=${fps},scale=${scale}:${scale}:flags=lanczos,scale=512:512,setsar=1,format=rgba`
              : `fps=${fps},scale=${scale}:${scale}:force_original_aspect_ratio=decrease:flags=lanczos,setsar=1,format=rgba,pad=${scale}:${scale}:(ow-iw)/2:(oh-ih)/2:color=0x00000000,scale=512:512`,
          '-loop', '0',
          '-c:v', 'libwebp',
          '-lossless', '0',
          '-q:v', String(quality),
          '-compression_level', '6',
          '-preset', 'default',
          '-threads', '2',
          outputPath,
        ]);
      } catch (error) {
        // Um perfil pode falhar (ex.: recurso indisponível no ffmpeg); tenta o próximo
        // perfil de compressão antes de desistir do vídeo inteiro.
        conversionFailure = error;
        continue;
      }
      durationHadSuccess = true;
      hadConversionSuccess = true;
      const outputInfo = await stat(outputPath);
      if (outputInfo.size <= MAX_OUTPUT_SIZE - OUTPUT_METADATA_RESERVE) {
        sticker = await readFile(outputPath);
        selectedProfile = { scale, fps, quality };
        selectedDuration = targetDuration;
        break;
      }
    }
    if (sticker) break;
    // Se o ffmpeg falhou em todos os perfis deste trecho, encurtar o vídeo não resolve.
    if (!durationHadSuccess) break;
  }
  if (!sticker && !hadConversionSuccess && conversionFailure) throw videoConversionError(conversionFailure);
  if (!sticker) {
    throw new StickerError('Figurinha excede o limite de saída.', '⚠️ A figurinha animada ficou grande demais. Tente usar um vídeo menor.');
  }
  let sound;
  if (withSound) {
    if (!hasAudio) {
      throw new StickerError('Vídeo sem faixa de áudio.', '🔊 O vídeo precisa ter áudio para criar uma figurinha com som.');
    }
    try {
      await runProcess('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', inputPath,
        '-map', '0:a?',
        '-vn', '-sn', '-dn',
        '-t', String(selectedDuration),
        '-c:a', 'libopus',
        '-b:a', '32k',
        '-ac', '1',
        '-ar', '48000',
        '-f', 'ogg',
        soundPath,
      ]);
    } catch (error) {
      throw videoConversionError(error);
    }
    try {
      sound = await readFile(soundPath);
    } catch (error) {
      throw videoConversionError(error);
    }
    if (!sound.length) {
      throw new StickerError('Vídeo sem faixa de áudio.', '🔊 O vídeo precisa ter áudio compatível para criar uma figurinha com som.');
    }
    if (sound.length > MAX_AUDIO_OUTPUT_SIZE) {
      throw new StickerError('Áudio da figurinha excede o limite de saída.', '⚠️ O áudio do vídeo ficou grande demais para enviar como figurinha com som.');
    }
  }
  return {
    buffer: sticker,
    wasTrimmed: duration > MAX_VIDEO_SECONDS || selectedDuration < duration,
    wasDurationReduced: selectedDuration < maximumDuration,
    durationUsed: selectedDuration,
    compressionProfile: selectedProfile,
    wasCropped,
    ...(sound ? { sound } : {}),
  };
}

export async function createSticker(ctx, { videoOnly = false, memberName = 'Jogador', fit } = {}) {
  const prefix = ctx.prefix ?? '!';
  const media = getStickerMedia(ctx.msg?.message);
  if (!media) {
    await ctx.transport.sendText(ctx.groupJid, stickerFitHelp(prefix, videoOnly));
    return;
  }
  if (videoOnly && media.type !== 'video') {
    await ctx.transport.sendText(ctx.groupJid, `🎞️ ${prefix}figsom funciona com vídeo. Envie um vídeo ou responda a um com o comando.`);
    return;
  }
  if (!isSupportedStickerFit(fit)) {
    await ctx.transport.sendText(
      ctx.groupJid,
      `❓ Modo de corte não reconhecido. ${stickerFitHelp(prefix, videoOnly)}`,
    );
    return;
  }
  if (media.type === 'video' && isUnsupportedVideoMimetype(media)) {
    await ctx.transport.sendText(ctx.groupJid, `😕 ${VIDEO_CONVERSION_MESSAGE}`);
    return;
  }

  const now = Date.now();
  if (await isOnCooldown(ctx, now)) return;

  let directory;
  try {
    const input = await downloadMedia(media, ctx.transport);
    directory = await mkdtemp(path.join(tmpdir(), 'pisholau-sticker-'));
    let result;
    if (media.type === 'image') {
      try {
        result = { ...await createStaticSticker(input, fit), wasTrimmed: false };
      } catch (error) {
        if (error instanceof StickerError) throw error;
        const conversion = new StickerError('Falha ao converter imagem.', IMAGE_CONVERSION_MESSAGE);
        conversion.cause = error;
        throw conversion;
      }
    } else {
      result = await createAnimatedSticker(input, directory, { withSound: videoOnly, fit });
    }
    result.buffer = await injectStickerExif(
      result.buffer,
      createStickerMetadata(memberName),
      path.join(directory, 'sticker-with-metadata.webp'),
    );
    if (result.buffer.length > MAX_OUTPUT_SIZE) {
      throw new StickerError('Figurinha excede o limite de saída.', '⚠️ A figurinha ficou grande demais para enviar.');
    }
    const sent = await ctx.transport.sendSticker(ctx.groupJid, result.buffer, result.sound);
    if (!sent) {
      await ctx.transport.sendText(ctx.groupJid, '😕 Não consegui enviar a figurinha. Tente novamente.');
    } else {
      const notices = [];
      if (result.wasDurationReduced) {
        notices.push(`✂️ Vídeo reduzido para ${result.durationUsed}s para caber no limite do WhatsApp.`);
      } else if (result.wasTrimmed) {
        notices.push(videoOnly
          ? '✂️ A animação e o áudio usam os 10 primeiros segundos do vídeo.'
          : '✂️ O vídeo tinha mais de 10s; usei apenas os 10 primeiros segundos.');
      }
      if (normalizeStickerFit(fit) === 'crop' && result.wasCropped) {
        const command = videoOnly ? `${prefix}figsom inteiro` : `${prefix}fig inteiro`;
        notices.push(`💡 Se cortou algum detalhe, envie com ${command} para manter a imagem toda.`);
      }
      if (notices.length) await ctx.transport.sendText(ctx.groupJid, notices.join(' '));
    }
  } catch (error) {
    const causeDetail = error?.cause ? ` | causa: ${errMsg(error.cause)}` : '';
    log.error(`[${ctx.groupJid}] falha ao criar figurinha: ${errMsg(error)}${causeDetail}`);
    const message = error instanceof StickerError
      ? error.userMessage
      : media.type === 'video'
        ? `😕 ${VIDEO_CONVERSION_MESSAGE}`
        : `😕 ${IMAGE_CONVERSION_MESSAGE}`;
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

/**
 * Converte um buffer de imagem já baixado (ex.: via !fig <link>) em figurinha estática.
 */
export async function createStickerFromImageBuffer(ctx, inputBuffer, {
  memberName = 'Jogador',
  fit,
} = {}) {
  const prefix = ctx.prefix ?? '!';
  if (!isSupportedStickerFit(fit)) {
    await ctx.transport.sendText(
      ctx.groupJid,
      `❓ Modo de corte não reconhecido. ${stickerFitHelp(prefix, false)}`,
    );
    return false;
  }
  let directory;
  try {
    directory = await mkdtemp(path.join(tmpdir(), 'pisholau-sticker-img-'));
    const staticResult = await createStaticSticker(inputBuffer, fit);
    const buffer = await injectStickerExif(
      staticResult.buffer,
      createStickerMetadata(memberName),
      path.join(directory, 'sticker-with-metadata.webp'),
    );
    if (buffer.length > MAX_OUTPUT_SIZE) {
      throw new StickerError('Figurinha excede o limite de saída.', '⚠️ A figurinha ficou grande demais para enviar.');
    }
    const sent = await ctx.transport.sendSticker(ctx.groupJid, buffer);
    if (!sent) {
      await ctx.transport.sendText(ctx.groupJid, '😕 Não consegui enviar a figurinha. Tente novamente.');
      return false;
    }
    if (normalizeStickerFit(fit) === 'crop' && staticResult.wasCropped) {
      await ctx.transport.sendText(
        ctx.groupJid,
        `💡 Se cortou algum detalhe, envie com ${prefix}fig inteiro para manter a imagem toda.`,
      );
    }
    return true;
  } catch (error) {
    const causeDetail = error?.cause ? ` | causa: ${errMsg(error.cause)}` : '';
    log.error(`[${ctx.groupJid}] falha ao criar figurinha de imagem por link: ${errMsg(error)}${causeDetail}`);
    const message = error instanceof StickerError
      ? error.userMessage
      : `😕 ${IMAGE_CONVERSION_MESSAGE}`;
    await ctx.transport.sendText(ctx.groupJid, message);
    return false;
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}

/**
 * Converte um buffer de vídeo já baixado (ex.: via !baixar ou !fig <link>) em figurinha animada.
 */
export async function createStickerFromVideoBuffer(ctx, inputBuffer, {
  memberName = 'Jogador',
  fit,
  withSound = false,
} = {}) {
  const prefix = ctx.prefix ?? '!';
  if (!isSupportedStickerFit(fit)) {
    await ctx.transport.sendText(ctx.groupJid, stickerFitHelp(prefix, withSound));
    return false;
  }
  let directory;
  try {
    directory = await mkdtemp(path.join(tmpdir(), 'pisholau-sticker-dl-'));
    const result = await createAnimatedSticker(inputBuffer, directory, { withSound, fit });
    result.buffer = await injectStickerExif(
      result.buffer,
      createStickerMetadata(memberName),
      path.join(directory, 'sticker-with-metadata.webp'),
    );
    if (result.buffer.length > MAX_OUTPUT_SIZE) {
      throw new StickerError('Figurinha excede o limite de saída.', '⚠️ A figurinha ficou grande demais para enviar.');
    }
    const sent = await ctx.transport.sendSticker(ctx.groupJid, result.buffer, result.sound);
    if (!sent) {
      await ctx.transport.sendText(ctx.groupJid, '😕 Não consegui enviar a figurinha. Tente novamente.');
      return false;
    }
    const notices = [];
    if (result.wasDurationReduced) {
      notices.push(`✂️ Vídeo reduzido para ${result.durationUsed}s para caber no limite do WhatsApp.`);
    } else if (result.wasTrimmed) {
      notices.push(withSound
        ? '✂️ A animação e o áudio usam os 10 primeiros segundos do vídeo.'
        : '✂️ O vídeo tinha mais de 10s; usei apenas os 10 primeiros segundos.');
    }
    if (notices.length) await ctx.transport.sendText(ctx.groupJid, notices.join(' '));
    return true;
  } catch (error) {
    const causeDetail = error?.cause ? ` | causa: ${errMsg(error.cause)}` : '';
    log.error(`[${ctx.groupJid}] falha ao criar figurinha de link: ${errMsg(error)}${causeDetail}`);
    const message = error instanceof StickerError
      ? error.userMessage
      : `😕 ${VIDEO_CONVERSION_MESSAGE}`;
    await ctx.transport.sendText(ctx.groupJid, message);
    return false;
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}
