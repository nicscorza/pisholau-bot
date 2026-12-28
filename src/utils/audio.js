// Conversão e inspeção de áudio com ffmpeg/ffprobe (voz em OGG/Opus).
import { spawn } from 'node:child_process';
import path from 'node:path';

const PROCESS_TIMEOUT_MS = 30_000;
export const VOICE_MIMETYPE = 'audio/ogg; codecs=opus';
const OGG_EXTENSIONS = new Set(['.ogg', '.oga', '.opus']);

function runProcess(command, args, { timeoutMs = PROCESS_TIMEOUT_MS } = {}) {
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
      finish(new Error(`${command} excedeu o tempo limite (${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);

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
    child.once('error', finish);
    child.once('close', (code) => {
      if (code === 0) {
        finish(null, { stdout: stdout.trim(), stderr: stderr.trim() });
        return;
      }
      const details = stderr.trim() || stdout.trim() || 'sem saída';
      const error = new Error(`${command} terminou com código ${code}: ${details}`);
      error.stderr = stderr.trim();
      error.exitCode = code;
      finish(error);
    });
  });
}

/** Retorna o codec do primeiro stream de áudio (ex.: "opus", "mp3") ou null. */
export async function detectAudioCodec(filePath, {
  ffprobe = 'ffprobe',
  timeoutMs = 15_000,
} = {}) {
  try {
    const { stdout } = await runProcess(ffprobe, [
      '-v', 'error',
      '-select_streams', 'a:0',
      '-show_entries', 'stream=codec_name',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      filePath,
    ], { timeoutMs });
    return stdout.split(/\s+/)[0]?.toLowerCase() || null;
  } catch {
    return null;
  }
}

/** true quando o arquivo tem extensão OGG/Opus e o stream de áudio é opus. */
export async function isOggOpusFile(filePath, options = {}) {
  if (!OGG_EXTENSIONS.has(path.extname(String(filePath ?? '')).toLowerCase())) return false;
  return (await detectAudioCodec(filePath, options)) === 'opus';
}

/** Converte qualquer áudio de entrada para OGG/Opus mono (compatível com nota de voz). */
export async function convertToOggOpus(inputPath, outputPath, {
  ffmpeg = 'ffmpeg',
  bitrate = '48k',
  sampleRate = 48_000,
  timeoutMs = PROCESS_TIMEOUT_MS,
} = {}) {
  await runProcess(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', inputPath,
    '-vn', '-sn', '-dn',
    '-map', '0:a:0',
    '-c:a', 'libopus',
    '-b:a', bitrate,
    '-ac', '1',
    '-ar', String(sampleRate),
    '-f', 'ogg',
    outputPath,
  ], { timeoutMs });
  return outputPath;
}
