// Download de vídeos, músicas (MP3) e playlists (.zip) via yt-dlp.
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { log } from '../core/logger.js';

export const MAX_VIDEO_DOWNLOAD_BYTES = 50 * 1024 * 1024; // 50 MB
export const MAX_IMAGE_DOWNLOAD_BYTES = 16 * 1024 * 1024; // 16 MB
export const MAX_AUDIO_DOWNLOAD_BYTES = 25 * 1024 * 1024; // 25 MB
export const MAX_PLAYLIST_ITEMS = 100;
export const MAX_PLAYLIST_ZIP_BYTES = 100 * 1024 * 1024; // 100 MB (limite seguro para envio no WhatsApp)
export const DOWNLOAD_TIMEOUT_MS = 120_000;
export const PLAYLIST_TIMEOUT_MS = 1_200_000; // 20 min para até 100 músicas
export const ZIP_TIMEOUT_MS = 180_000;

const IMAGE_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.bmp', '.avif', '.tiff', '.tif', '.jfif',
]);
const VIDEO_EXTENSIONS = new Set([
  '.mp4', '.webm', '.mov', '.m4v', '.3gp', '.mkv', '.avi', '.gif', '.flv',
]);

export const UNZIP_INSTRUCTIONS =
  `📦 *Como descompactar o arquivo .zip:*\n\n` +
  `🤖 *Android:*\n` +
  `1. Toque no arquivo *.zip* para baixar e abrir.\n` +
  `2. Use o app *Arquivos* (Google Files), *Meus Arquivos* (Samsung) ou *ZArchiver*.\n` +
  `3. Selecione o arquivo e toque em *Extrair aqui* / *Extrair*.\n\n` +
  `🍎 *iPhone (iOS):*\n` +
  `1. Toque no arquivo *.zip* → ícone de compartilhar → *Salvar em Arquivos*.\n` +
  `2. Abra o app *Arquivos*.\n` +
  `3. Toque no *.zip* uma vez — o iOS cria uma pasta com todas as músicas automaticamente!\n\n` +
  `💻 *PC / Windows:*\n` +
  `1. Baixe o arquivo *.zip*.\n` +
  `2. Clique com o botão direito sobre ele.\n` +
  `3. Escolha *Extrair Tudo...* → *Extrair*.`;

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
    const match = parsed.pathname.match(/^\/(?:intl-[a-z-]+\/)?(track|playlist|album)\/([a-zA-Z0-9]+)/i);
    if (!match) return null;
    return { type: match[1].toLowerCase(), id: match[2] };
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

function countYtDlpErrors(stderr) {
  if (!stderr) return 0;
  return String(stderr)
    .split(/\r?\n/)
    .filter((line) => /^\s*ERROR:/i.test(line))
    .length;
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

function sanitizeFileName(name, fallback = 'audio') {
  const clean = String(name ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._ -]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
  return clean || fallback;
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
export async function downloadVideo(url, outputDir, {
  maxBytes = MAX_VIDEO_DOWNLOAD_BYTES,
  forSticker = false,
  run = runBin,
} = {}) {
  const outputTemplate = path.join(outputDir, 'video.%(ext)s');
  const format = forSticker
    ? 'best[height<=720][ext=mp4]/bestvideo[height<=720][ext=mp4]+bestaudio/best[height<=720]/best'
    : 'best[filesize<50M][ext=mp4]/bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/best[height<=720]/best';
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
  await run('yt-dlp', args, { timeoutMs: DOWNLOAD_TIMEOUT_MS });
  const files = (await readdir(outputDir))
    .filter((f) => !f.endsWith('.part') && !f.endsWith('.ytdl'));
  if (!files.length) throw new Error('Nenhum arquivo de vídeo gerado pelo yt-dlp.');
  const filePath = path.join(outputDir, files[0]);
  const info = await stat(filePath);
  if (info.size > maxBytes) {
    throw new Error(`Vídeo excede o limite de ${Math.round(maxBytes / (1024 * 1024))} MB.`);
  }
  const buffer = await readFile(filePath);
  return { filePath, buffer, size: info.size, fileName: files[0] };
}

/**
 * Extrai faixas (título e artista) de um link público do Spotify (track, playlist ou album)
 * via embed público e oEmbed, sem passar a URL DRM para o yt-dlp.
 */
export async function extractSpotifyTracks(url, {
  maxItems = MAX_PLAYLIST_ITEMS,
  fetchFn = globalThis.fetch,
} = {}) {
  const parsed = parseSpotifyUrl(url);
  if (!parsed) {
    throw new Error('Link do Spotify inválido.');
  }
  if (typeof fetchFn !== 'function') {
    throw new Error('Fetch indisponível para consultar o Spotify.');
  }

  const tracks = [];
  const embedUrl = `https://open.spotify.com/embed/${parsed.type}/${parsed.id}`;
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
          if (parsed.type === 'track') {
            const title = String(entity.name ?? entity.title ?? '').trim();
            const artists = Array.isArray(entity.artists)
              ? entity.artists.map((a) => a?.name).filter(Boolean).join(', ')
              : String(entity.subtitle ?? '').trim();
            if (title) {
              tracks.push({ title, artist: artists });
            }
          } else if (Array.isArray(entity.trackList)) {
            for (const item of entity.trackList) {
              if (tracks.length >= maxItems) break;
              const title = String(item?.title ?? item?.name ?? '').trim();
              const artist = Array.isArray(item?.artists)
                ? item.artists.map((a) => a?.name).filter(Boolean).join(', ')
                : String(item?.subtitle ?? '').trim();
              if (title) {
                tracks.push({ title, artist });
              }
            }
          }
        }
      }
    }
  } catch (error) {
    log.warn(`[media] falha ao ler embed do Spotify (${embedUrl}): ${error?.message ?? error}`);
  }

  if (!tracks.length && parsed.type === 'track') {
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
    const err = new Error('Não foi possível extrair as faixas desse link do Spotify. Verifique se é público.');
    err.code = parsed.type === 'track' ? 'SPOTIFY_TRACK_NOT_FOUND' : 'NO_TRACKS';
    throw err;
  }

  return tracks.slice(0, maxItems);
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
    const [track] = await extractSpotifyTracks(queryOrUrl, { maxItems: 1, fetchFn });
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
    target,
  ];
  await run('yt-dlp', args, { timeoutMs: DOWNLOAD_TIMEOUT_MS });
  const files = (await readdir(outputDir))
    .filter((f) => f.toLowerCase().endsWith('.mp3'));
  if (!files.length) throw new Error('Nenhum arquivo MP3 gerado.');
  const filePath = path.join(outputDir, files[0]);
  const info = await stat(filePath);
  if (info.size > maxBytes) {
    throw new Error(`Áudio excede o limite de ${Math.round(maxBytes / (1024 * 1024))} MB.`);
  }
  const buffer = await readFile(filePath);
  const title = files[0].replace(/\.mp3$/i, '');
  return { filePath, buffer, size: info.size, fileName: files[0], title };
}

/**
 * Baixa faixas extraídas do Spotify via busca no YouTube (ytsearch1) em MP3.
 */
async function downloadSpotifyTracksToDir(url, tracksDir, {
  maxItems = MAX_PLAYLIST_ITEMS,
  maxTrackBytes = 15 * 1024 * 1024,
  run = runBin,
  fetchFn = globalThis.fetch,
} = {}) {
  const tracks = await extractSpotifyTracks(url, { maxItems, fetchFn });
  let skippedCount = 0;
  let nextIndex = 0;
  const concurrency = Math.min(3, tracks.length);

  async function worker() {
    while (nextIndex < tracks.length) {
      const i = nextIndex++;
      const track = tracks[i];
      const idx = String(i + 1).padStart(3, '0');
      const searchQuery = track.artist ? `${track.artist} - ${track.title}` : track.title;
      const outputTemplate = path.join(tracksDir, `${idx} - %(title).50s.%(ext)s`);
      const args = [
        '--no-playlist',
        '--no-warnings',
        '--no-part',
        '--max-filesize', String(maxTrackBytes),
        '-x',
        '--audio-format', 'mp3',
        '--audio-quality', '5',
        '-o', outputTemplate,
        `ytsearch1:${searchQuery}`,
      ];
      try {
        await run('yt-dlp', args, { timeoutMs: DOWNLOAD_TIMEOUT_MS });
      } catch (error) {
        skippedCount += 1;
        log.warn(`[media] faixa do Spotify pulada ("${searchQuery}"): ${error?.message ?? error}`);
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return { skippedCount, stderrText: '' };
}

/**
 * Baixa uma playlist (limitada a MAX_PLAYLIST_ITEMS faixas), converte para MP3 e compacta em .zip.
 * Continua mesmo se algumas faixas estiverem privadas/removidas/indisponíveis (yt-dlp retorna código 1
 * com --ignore-errors quando pula itens).
 */
export async function downloadPlaylistZip(url, outputDir, {
  maxItems = MAX_PLAYLIST_ITEMS,
  maxTrackBytes = 15 * 1024 * 1024,
  maxZipBytes = MAX_PLAYLIST_ZIP_BYTES,
  run = runBin,
  fetchFn = globalThis.fetch,
} = {}) {
  const tracksDir = path.join(outputDir, 'tracks');
  await mkdir(tracksDir, { recursive: true });

  let skippedCount = 0;
  let stderrText = '';

  if (isSpotifyUrl(url)) {
    const spotifyResult = await downloadSpotifyTracksToDir(url, tracksDir, {
      maxItems,
      maxTrackBytes,
      run,
      fetchFn,
    });
    skippedCount = spotifyResult.skippedCount;
  } else {
    const outputTemplate = path.join(tracksDir, '%(playlist_index)03d - %(title).50s.%(ext)s');
    const args = [
      '--yes-playlist',
      '--ignore-errors',
      '--no-abort-on-error',
      '--no-warnings',
      '--no-part',
      '--playlist-end', String(maxItems),
      '--max-filesize', String(maxTrackBytes),
      '-x',
      '--audio-format', 'mp3',
      '--audio-quality', '5',
      '-o', outputTemplate,
      url,
    ];
    const result = await run('yt-dlp', args, {
      timeoutMs: PLAYLIST_TIMEOUT_MS,
      allowNonZeroExit: true,
    });
    stderrText = result?.stderr ?? '';
    skippedCount = countYtDlpErrors(stderrText);
  }

  const mp3Files = (await readdir(tracksDir))
    .filter((f) => f.toLowerCase().endsWith('.mp3'))
    .sort();
  if (!mp3Files.length) {
    const detail = stderrText ? `: ${stderrText.slice(-400)}` : '';
    const err = new Error(`Nenhuma faixa MP3 pôde ser baixada da playlist${detail}`);
    err.stderr = stderrText;
    err.code = 'NO_TRACKS';
    throw err;
  }

  const zipName = `${sanitizeFileName('playlist-pisholau', 'playlist')}.zip`;
  const zipPath = path.join(outputDir, zipName);
  await run('zip', ['-j', '-q', zipPath, ...mp3Files.map((f) => path.join(tracksDir, f))], {
    timeoutMs: ZIP_TIMEOUT_MS,
  });
  const info = await stat(zipPath);
  if (info.size > maxZipBytes) {
    const sizeMb = (info.size / (1024 * 1024)).toFixed(1);
    const limitMb = Math.round(maxZipBytes / (1024 * 1024));
    const err = new Error(`O arquivo .zip da playlist ficou com ${sizeMb} MB, acima do limite de ${limitMb} MB para envio.`);
    err.code = 'ZIP_TOO_LARGE';
    err.size = info.size;
    err.trackCount = mp3Files.length;
    err.skippedCount = skippedCount;
    throw err;
  }
  const buffer = await readFile(zipPath);
  return {
    zipPath,
    buffer,
    size: info.size,
    fileName: zipName,
    trackCount: mp3Files.length,
    skippedCount,
    maxItems,
  };
}
