// Diagnóstico de saúde do bot: uptime, RAM, disco, tamanho do banco e ferramentas externas.
import { execFile } from 'node:child_process';
import { stat, statfs } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { errMsg } from '../core/logger.js';

const execFileAsync = promisify(execFile);
const TOOL_TIMEOUT_MS = 5_000;

export function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return 'indisponível';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = value;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index++;
  }
  const digits = size >= 100 || index === 0 ? 0 : size >= 10 ? 1 : 2;
  return `${size.toFixed(digits)} ${units[index]}`;
}

export function formatUptimeSeconds(totalSeconds) {
  let seconds = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const days = Math.floor(seconds / 86_400);
  seconds %= 86_400;
  const hours = Math.floor(seconds / 3_600);
  seconds %= 3_600;
  const minutes = Math.floor(seconds / 60);
  seconds %= 60;
  const parts = [days && `${days}d`, hours && `${hours}h`, minutes && `${minutes}min`, seconds && `${seconds}s`]
    .filter(Boolean);
  return parts.length ? parts.join(' ') : '0s';
}

/** Executa uma ferramenta com timeout curto e devolve um resumo legível. */
export async function probeTool(command, args = [], { timeoutMs = TOOL_TIMEOUT_MS } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    });
    const output = String(stdout || stderr || '').trim();
    const firstLine = output.split(/\r?\n/)[0]?.trim() ?? '';
    return { ok: true, version: (firstLine || 'ok').slice(0, 80) };
  } catch (error) {
    const timedOut = error?.killed === true
      || error?.code === 'ETIMEDOUT'
      || error?.signal === 'SIGTERM';
    const missing = error?.code === 'ENOENT';
    return {
      ok: false,
      error: timedOut ? 'tempo esgotado' : missing ? 'não encontrado' : errMsg(error).slice(0, 120),
    };
  }
}

export async function collectDiagnostics({
  dbPath = process.env.DB_PATH || 'data/pisholau.db',
  probe = probeTool,
  memoryUsage = () => process.memoryUsage(),
  uptimeSeconds = null,
} = {}) {
  let rssBytes = null;
  try {
    rssBytes = Number(memoryUsage()?.rss) || 0;
  } catch {
    rssBytes = null;
  }

  let dbSizeBytes = null;
  try {
    dbSizeBytes = (await stat(dbPath)).size;
  } catch {
    dbSizeBytes = null;
  }

  let disk = null;
  try {
    const diskDir = path.dirname(path.resolve(dbPath));
    const info = await statfs(diskDir);
    const blockSize = Number(info.bsize);
    const totalBytes = Number(info.blocks) * blockSize;
    const freeBytes = Number(info.bavail) * blockSize;
    disk = {
      totalBytes,
      freeBytes,
      usedBytes: Math.max(0, totalBytes - freeBytes),
    };
  } catch {
    disk = null;
  }

  const [ytDlp, ffmpeg] = await Promise.all([
    probe('yt-dlp', ['--version']),
    probe('ffmpeg', ['-version']),
  ]);

  return {
    uptimeSeconds: uptimeSeconds ?? process.uptime(),
    rssBytes,
    dbSizeBytes,
    disk,
    tools: { ytDlp, ffmpeg },
  };
}

export function formatDiagnosticsMessage(diag, { connected = null } = {}) {
  const lines = [
    '🩺 *Saúde do Pisholau*',
    '',
    `⏱️ Uptime: *${formatUptimeSeconds(diag?.uptimeSeconds)}*`,
    `🧠 RAM: *${diag?.rssBytes == null ? 'indisponível' : formatBytes(diag.rssBytes)}*`,
    `💾 Banco: *${diag?.dbSizeBytes == null ? 'não encontrado' : formatBytes(diag.dbSizeBytes)}*`,
    diag?.disk
      ? `🗄️ Disco: *${formatBytes(diag.disk.freeBytes)} livres* de ${formatBytes(diag.disk.totalBytes)}`
      : '🗄️ Disco: *indisponível*',
  ];
  if (connected !== null) {
    lines.push(`🔌 WhatsApp: *${connected ? 'conectado' : 'desconectado'}*`);
  }
  const yt = diag?.tools?.ytDlp;
  const ff = diag?.tools?.ffmpeg;
  lines.push(
    `⚙️ yt-dlp: *${yt?.ok ? `ok (${yt.version})` : `falhou (${yt?.error ?? 'sem resposta'})`}*`,
    `⚙️ ffmpeg: *${ff?.ok ? `ok (${ff.version})` : `falhou (${ff?.error ?? 'sem resposta'})`}*`,
  );
  return lines.join('\n');
}
