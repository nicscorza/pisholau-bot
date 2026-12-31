// Download de vídeos, imagens e músicas individuais (MP3) via yt-dlp.
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { log } from '../core/logger.js';

export const MAX_VIDEO_DOWNLOAD_BYTES = 50 * 1024 * 1024; // 50 MB
export const MAX_IMAGE_DOWNLOAD_BYTES = 16 * 1024 * 1024; // 16 MB
export const MAX_AUDIO_DOWNLOAD_BYTES = 25 * 1024 * 1024; // 25 MB
export const DOWNLOAD_TIMEOUT_MS = 120_000;

const IMAGE_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.bmp', '.avif', '.tiff', '.tif', '.jfif',
]);
const VIDEO_EXTENSIONS = new Set([
  '.mp4', '.webm', '.mov', '.m4v', '.3gp', '.mkv', '.avi', '.gif', '.flv',
]);

export function extractUrl(text) {
  const match = String(text ?? '').match(/https?:\/\/[^\s<>'"]+/i);
  return match ? match[0] : null;
}

export function parseSpotifyUrl(url) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (!host.includes('spotify.com')) return null;
    const match = parsed.pathname.match(/^\/(?:intl-[a-z-]+\/)?track\/([a-zA-Z0-9]+)/i);
    if (!match) return null;
    return { type: 'track', id: match[1] };
  } catch {
    return null;
  }
}

export function isSpotifyUrl(url) {
  return parseSpotifyUrl(url) !== null;
}

export function parseTwitterStatusUrl(url) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const isTwitterHost =
      host === 'x.com' ||
      host === 'twitter.com' ||
      host === 'mobile.twitter.com' ||
      host === 'fxtwitter.com' ||
      host === 'vxtwitter.com';
    if (!isTwitterHost) return null;
    const match = parsed.pathname.match(/^\/([^/]+)\/status\/(\d+)/i);
    if (!match) return null;
    return { username: match[1], statusId: match[2] };
  } catch {
    return null;
  }
}

export function isPlaylistUrl(url) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    if (host.includes('youtube.com') || host.includes('youtu.be') || host.includes('music.youtube.com')) {
      return pathname === '/playlist' || (parsed.searchParams.has('list') && !parsed.searchParams.has('v'));
    }
    if (host.includes('spotify.com')) {
      return pathname.includes('/playlist/') || pathname.includes('/album/');
    }
    if (host.includes('soundcloud.com')) {
      return pathname.includes('/sets/');
    }
    return pathname.includes('/playlist');
  } catch {
    return false;
  }
}

function runBin(command, args, { timeoutMs = DOWNLOAD_TIMEOUT_MS, allowNonZeroExit = false } = {}) {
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
      const err = new Error(`${command} excedeu o tempo limite (${Math.round(timeoutMs / 1000)}s)`);
      err.stderr = stderr.trim();
      err.stdout = stdout.trim();
      err.code = 'ETIMEDOUT';
      log.error(`[media] ${command} timeout após ${Math.round(timeoutMs / 1000)}s. stderr: ${err.stderr.slice(-1000) || '(vazio)'}`);
      finish(err);
    }, timeoutMs);

    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    }

    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout = (stdout + chunk).slice(-65_536);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-65_536);
    });
    child.once('error', finish);
    child.once('close', (code) => {
      const trimmedOut = stdout.trim();
      const trimmedErr = stderr.trim();
      if (code === 0 || allowNonZeroExit) {
        if (code !== 0) {
          log.warn(`[media] ${command} terminou com código ${code} (continuando). stderr: ${trimmedErr.slice(-1500) || '(vazio)'}`);
        }
        finish(null, { stdout: trimmedOut, stderr: trimmedErr, code });
      } else {
        log.error(`[media] ${command} falhou (código ${code}). stderr: ${trimmedErr.slice(-2000) || trimmedOut.slice(-1000) || '(vazio)'}`);
        const err = new Error(`${command} falhou (código ${code}): ${(trimmedErr || trimmedOut).slice(-600)}`);
        err.stderr = trimmedErr;
        err.stdout = trimmedOut;
        err.exitCode = code;
        finish(err);
      }
    });
  });
}

const YOUTUBE_ANTIBOT_PATTERN =
  /sign in to confirm (?:that )?you(?:['’]re| are) not a bot/i;

export function isYouTubeAntiBotError(errorOrMessage) {
  const text = typeof errorOrMessage === 'string'
    ? errorOrMessage
    : [
        errorOrMessage?.stderr,
        errorOrMessage?.message,
        errorOrMessage?.cause?.message,
      ].filter(Boolean).join('\n');
  return YOUTUBE_ANTIBOT_PATTERN.test(text);
}

/**
 * Detecta se uma URL aponta para imagem ou vídeo/GIF (pela extensão ou Content-Type via HEAD).
 * Retorna 'image' ou 'video'.
 */
export async function detectMediaTypeFromUrl(url, { fetchFn = globalThis.fetch } = {}) {
  if (!url) return 'video';
  try {
    const parsed = new URL(url);
    const ext = path.extname(parsed.pathname).toLowerCase();
    if (IMAGE_EXTENSIONS.has(ext)) return 'image';
    if (VIDEO_EXTENSIONS.has(ext)) return 'video';
  } catch {
    return 'video';
  }
  if (typeof fetchFn !== 'function') return 'video';
  try {
    const res = await fetchFn(url, {
      method: 'HEAD',
      redirect: 'follow',
      signal: AbortSignal.timeout(5_000),
    });
    const contentType = String(res?.headers?.get?.('content-type') ?? '')
      .toLowerCase()
      .split(';')[0]
      .trim();
    if (contentType === 'image/gif') return 'video';
    if (contentType.startsWith('image/')) return 'image';
    if (contentType.startsWith('video/')) return 'video';
  } catch {
    // HEAD pode ser bloqueado por alguns servidores; segue como vídeo via yt-dlp.
  }
  return 'video';
}

/**
 * Inspeciona uma URL para criação de figurinha (incluindo posts do X/Twitter via fxtwitter).
 * Retorna `{ kind: 'image', imageUrl }`, `{ kind: 'video', videoUrl }`, ou `{ kind: 'none', reason }`.
 */
export async function resolveStickerMediaFromUrl(url, { fetchFn = globalThis.fetch } = {}) {
  const twitter = parseTwitterStatusUrl(url);
  if (twitter && typeof fetchFn === 'function') {
    const apiUrl = `https://api.fxtwitter.com/${encodeURIComponent(twitter.username)}/status/${encodeURIComponent(twitter.statusId)}`;
    try {
      const res = await fetchFn(apiUrl, {
        headers: { Accept: 'application/json', 'User-Agent': 'PisholauBot/1.0' },
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        const data = await res.json();
        const media = data?.tweet?.media;
        const videos = Array.isArray(media?.videos) ? media.videos : [];
        const photos = Array.isArray(media?.photos) ? media.photos : [];
        const all = Array.isArray(media?.all) ? media.all : [];
        const hasVideo = videos.length > 0 || all.some((item) => item?.type === 'video' || item?.type === 'gif');
        if (hasVideo) {
          return { kind: 'video', videoUrl: url };
        }
        const photoUrl = photos[0]?.url || all.find((item) => item?.type === 'photo')?.url;
        if (photoUrl) {
          return { kind: 'image', imageUrl: photoUrl };
        }
        if (data?.tweet) {
          return { kind: 'none', reason: 'no_media' };
        }
      }
    } catch {
      // Se a consulta à API falhar temporariamente, segue com a detecção padrão.
    }
  }
  const mediaType = await detectMediaTypeFromUrl(url, { fetchFn });
  if (mediaType === 'image') {
    return { kind: 'image', imageUrl: url };
  }
  return { kind: 'video', videoUrl: url };
}

/**
 * Baixa uma imagem direta via HTTP(S) com limite de tamanho.
 */
export async function downloadImageFromUrl(url, {
  maxBytes = MAX_IMAGE_DOWNLOAD_BYTES,
  fetchFn = globalThis.fetch,
} = {}) {
  const res = await fetchFn(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ao baixar imagem`);
  }
  const contentType = String(res.headers?.get?.('content-type') ?? '')
    .toLowerCase()
    .split(';')[0]
    .trim();
  if (contentType && contentType !== 'application/octet-stream' && !contentType.startsWith('image/')) {
    throw new Error(`URL não retornou imagem (Content-Type: ${contentType})`);
  }
  const contentLength = Number(res.headers?.get?.('content-length') ?? 0);
  if (contentLength > maxBytes) {
    throw new Error(`Imagem excede o limite de ${Math.round(maxBytes / (1024 * 1024))} MB.`);
  }
  const arrayBuffer = await res.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  if (!buffer.length) throw new Error('Imagem baixada está vazia.');
  if (buffer.length > maxBytes) {
    throw new Error(`Imagem excede o limite de ${Math.round(maxBytes / (1024 * 1024))} MB.`);
  }
  return { buffer, size: buffer.length, contentType: contentType || 'image/jpeg' };
}

export async function createDownloadTempDir(prefix = 'pisholau-dl-') {
  return mkdtemp(path.join(tmpdir(), prefix));
}

export async function cleanupTempDir(dir) {
  if (!dir) return;
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}

/**
 * Baixa um vídeo de link (YouTube, TikTok, Instagram, X/Twitter, etc.) via yt-dlp.
 */
const TOO_LARGE_PATTERN = /(?:file is larger than max-filesize|larger than max-filesize|exceeds the maximum file size|file is larger than the maximum)/i;

function tooLargeError(maxBytes) {
  const error = new Error(`Vídeo excede o limite de ${Math.round(maxBytes / (1024 * 1024))} MB.`);
  error.code = 'VIDEO_TOO_LARGE';
  return error;
}

function annotateDownloadError(error, { maxBytes } = {}) {
  if (!error || typeof error !== 'object') return error;
  const output = [error.stderr, error.stdout, error.message].filter(Boolean).join('\n');
  if (!error.code && isYouTubeAntiBotError(error)) error.code = 'YOUTUBE_ANTIBOT';
  if (!error.code && TOO_LARGE_PATTERN.test(output)) {
    error.code = 'VIDEO_TOO_LARGE';
    error.message = `Vídeo excede o limite de ${Math.round(maxBytes / (1024 * 1024))} MB.`;
  }
  return error;
}

async function resolveDownloadedFile(outputDir, stdout, { extensions = null, label = 'arquivo' } = {}) {
  const printed = String(stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let index = printed.length - 1; index >= 0; index--) {
    const line = printed[index];
    if (!line || line.startsWith('[')) continue;
    const candidate = path.isAbsolute(line) ? line : path.resolve(line);
    try {
      const info = await stat(candidate);
      if (info.isFile()) return candidate;
    } catch {
      // linha de log ou caminho removido; tenta a próxima
    }
  }
  const files = (await readdir(outputDir))
    .filter((file) => !file.endsWith('.part') && !file.endsWith('.ytdl') && !file.endsWith('.temp'));
  const matching = extensions
    ? files.filter((file) => extensions.includes(path.extname(file).toLowerCase()))
    : files;
  const chosen = matching[0] ?? files[0];
  if (!chosen) {
    const error = new Error(`Nenhum ${label} gerado pelo yt-dlp.`);
    error.code = 'DOWNLOAD_EMPTY';
    throw error;
  }
  return path.join(outputDir, chosen);
}

export async function downloadVideo(url, outputDir, {
  maxBytes = MAX_VIDEO_DOWNLOAD_BYTES,
  forSticker = false,
  run = runBin,
} = {}) {
  const outputTemplate = path.join(outputDir, 'video.%(ext)s');
  const format = forSticker
    ? 'best[height<=720][ext=mp4]/bestvideo[height<=720][ext=mp4]+bestaudio/best[height<=720]/best'
    : 'best[height<=1080][ext=mp4]/bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=1080]+bestaudio/best[height<=1080]/best';
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--max-filesize', String(maxBytes),
    '-f', format,
    '--merge-output-format', 'mp4',
    '-o', outputTemplate,
    '--print', 'after_move:filepath',
    url,
  ];
  let result;
  try {
    result = await run('yt-dlp', args, { timeoutMs: DOWNLOAD_TIMEOUT_MS });
  } catch (error) {
    throw annotateDownloadError(error, { maxBytes });
  }
  const resultText = [result?.stdout, result?.stderr].filter(Boolean).join('\n');
  if (TOO_LARGE_PATTERN.test(resultText)) throw tooLargeError(maxBytes);
  const filePath = await resolveDownloadedFile(outputDir, result?.stdout, {
    extensions: VIDEO_EXTENSIONS,
    label: 'arquivo de vídeo',
  });
  const info = await stat(filePath);
  if (info.size > maxBytes) {
    await rm(filePath, { force: true }).catch(() => {});
    throw tooLargeError(maxBytes);
  }
  if (!info.size) {
    await rm(filePath, { force: true }).catch(() => {});
    const error = new Error('Arquivo de vídeo baixado está vazio.');
    error.code = 'DOWNLOAD_EMPTY';
    throw error;
  }
  const buffer = await readFile(filePath);
  if (buffer.length > maxBytes) {
    await rm(filePath, { force: true }).catch(() => {});
    throw tooLargeError(maxBytes);
  }
  return { filePath, buffer, size: info.size, fileName: path.basename(filePath) };
}

/**
 * Extrai título e artista de um link público de faixa individual do Spotify
 * via embed público e oEmbed, sem passar a URL DRM para o yt-dlp.
 */
export async function extractSpotifyTracks(url, {
  fetchFn = globalThis.fetch,
} = {}) {
  const parsed = parseSpotifyUrl(url);
  if (!parsed) {
    throw new Error('Link do Spotify inválido. Envie o link de uma faixa individual.');
  }
  if (typeof fetchFn !== 'function') {
    throw new Error('Fetch indisponível para consultar o Spotify.');
  }

  const tracks = [];
  const embedUrl = `https://open.spotify.com/embed/track/${parsed.id}`;
  try {
    const res = await fetchFn(embedUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
        'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.ok) {
      const html = await res.text();
      const nextDataMatch = html.match(/<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
      if (nextDataMatch) {
        const nextData = JSON.parse(nextDataMatch[1]);
        const entity = nextData?.props?.pageProps?.state?.data?.entity;
        if (entity) {
          const title = String(entity.name ?? entity.title ?? '').trim();
          const artists = Array.isArray(entity.artists)
            ? entity.artists.map((a) => a?.name).filter(Boolean).join(', ')
            : String(entity.subtitle ?? '').trim();
          if (title) {
            tracks.push({ title, artist: artists });
          }
        }
      }
    }
  } catch (error) {
    log.warn(`[media] falha ao ler embed do Spotify (${embedUrl}): ${error?.message ?? error}`);
  }

  if (!tracks.length) {
    try {
      const oembedRes = await fetchFn(
        `https://open.spotify.com/oembed?url=${encodeURIComponent(`https://open.spotify.com/track/${parsed.id}`)}`,
        { signal: AbortSignal.timeout(10_000) },
      );
      if (oembedRes.ok) {
        const oembed = await oembedRes.json();
        const title = String(oembed?.title ?? '').trim();
        if (title) tracks.push({ title, artist: '' });
      }
    } catch {
      // Ignora fallback oEmbed se falhar.
    }
  }

  if (!tracks.length) {
    const err = new Error('Não foi possível extrair a faixa desse link do Spotify. Verifique se o link é público.');
    err.code = 'SPOTIFY_TRACK_NOT_FOUND';
    throw err;
  }

  return tracks;
}

/**
 * Baixa uma música individual (link ou busca por texto) e converte para MP3 via yt-dlp.
 */
export async function downloadAudioMp3(queryOrUrl, outputDir, {
  maxBytes = MAX_AUDIO_DOWNLOAD_BYTES,
  run = runBin,
  fetchFn = globalThis.fetch,
} = {}) {
  let effectiveQuery = queryOrUrl;
  if (isSpotifyUrl(queryOrUrl)) {
    const [track] = await extractSpotifyTracks(queryOrUrl, { fetchFn });
    effectiveQuery = track.artist ? `${track.artist} - ${track.title}` : track.title;
  }
  const target = /^https?:\/\//i.test(effectiveQuery) ? effectiveQuery : `ytsearch1:${effectiveQuery}`;
  const outputTemplate = path.join(outputDir, '%(title).60s.%(ext)s');
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--max-filesize', String(maxBytes),
    '-x',
    '--audio-format', 'mp3',
    '--audio-quality', '5',
    '-o', outputTemplate,
    '--print', 'after_move:filepath',
    target,
  ];
  let result;
  try {
    result = await run('yt-dlp', args, { timeoutMs: DOWNLOAD_TIMEOUT_MS });
  } catch (error) {
    throw annotateDownloadError(error, { maxBytes });
  }
  const resultText = [result?.stdout, result?.stderr].filter(Boolean).join('\n');
  if (TOO_LARGE_PATTERN.test(resultText)) {
    const error = new Error(`Áudio excede o limite de ${Math.round(maxBytes / (1024 * 1024))} MB.`);
    error.code = 'AUDIO_TOO_LARGE';
    throw error;
  }
  const filePath = await resolveDownloadedFile(outputDir, result?.stdout, {
    extensions: ['.mp3'],
    label: 'arquivo MP3',
  });
  const info = await stat(filePath);
  if (info.size > maxBytes) {
    await rm(filePath, { force: true }).catch(() => {});
    const error = new Error(`Áudio excede o limite de ${Math.round(maxBytes / (1024 * 1024))} MB.`);
    error.code = 'AUDIO_TOO_LARGE';
    throw error;
  }
  const buffer = await readFile(filePath);
  const fileName = path.basename(filePath);
  const title = fileName.replace(/\.mp3$/i, '');
  return { filePath, buffer, size: info.size, fileName, title };
}
