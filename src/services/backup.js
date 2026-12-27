// Backup seguro e agendado do banco SQLite + envio do arquivo no PV do dono.
import { mkdir, readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { errMsg, log } from '../core/logger.js';
import { formatBytes } from './diagnostics.js';
import { DEFAULT_TIME_ZONE, getZonedDateParts } from '../utils/time.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const DEFAULT_BACKUP_HOUR = 4;
export const DEFAULT_BACKUP_MINUTE = 0;
export const DEFAULT_BACKUP_RETENTION = 7;
const DEFAULT_CHECK_INTERVAL_MS = 60_000;

export function resolveBackupDir(value = 'data/backups') {
  return path.isAbsolute(value) ? value : path.resolve(PROJECT_ROOT, value);
}

function backupStamp(date, timeZone = DEFAULT_TIME_ZONE) {
  try {
    const parts = getZonedDateParts(date, timeZone);
    return [
      parts.year,
      String(parts.month).padStart(2, '0'),
      String(parts.day).padStart(2, '0'),
      '-',
      String(parts.hour).padStart(2, '0'),
      String(parts.minute).padStart(2, '0'),
      String(parts.second).padStart(2, '0'),
    ].join('');
  } catch {
    return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  }
}

function localDateKey(date, timeZone) {
  const parts = getZonedDateParts(date, timeZone);
  return `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

export function createBackupService({
  db,
  dbPath = process.env.DB_PATH || 'data/pisholau.db',
  backupDir = process.env.BACKUP_DIR || 'data/backups',
  ownerJid = process.env.OWNER_JID?.trim() || '',
  getTransport = () => null,
  hour = DEFAULT_BACKUP_HOUR,
  minute = DEFAULT_BACKUP_MINUTE,
  retention = DEFAULT_BACKUP_RETENTION,
  timeZone = DEFAULT_TIME_ZONE,
  now = () => new Date(),
  checkIntervalMs = DEFAULT_CHECK_INTERVAL_MS,
  backupFn = null,
} = {}) {
  const directory = resolveBackupDir(backupDir);
  const databasePath = path.isAbsolute(dbPath) ? dbPath : path.resolve(PROJECT_ROOT, dbPath);
  const scheduledHour = Number.isFinite(Number(hour)) ? Math.min(23, Math.max(0, Math.floor(Number(hour)))) : DEFAULT_BACKUP_HOUR;
  const scheduledMinute = Number.isFinite(Number(minute)) ? Math.min(59, Math.max(0, Math.floor(Number(minute)))) : DEFAULT_BACKUP_MINUTE;
  const maxRetention = Number.isFinite(Number(retention)) ? Math.max(0, Math.floor(Number(retention))) : DEFAULT_BACKUP_RETENTION;
  const interval = Number.isFinite(Number(checkIntervalMs))
    ? Math.max(1_000, Number(checkIntervalMs))
    : DEFAULT_CHECK_INTERVAL_MS;
  const currentDate = () => {
    const value = now();
    return value instanceof Date ? value : new Date(value);
  };

  let timer = null;
  let running = null;
  let lastScheduledDate = null;

  function isDue(date = currentDate()) {
    const dateKey = localDateKey(date, timeZone);
    if (lastScheduledDate === dateKey) return false;
    const parts = getZonedDateParts(date, timeZone);
    const nowMinutes = parts.hour * 60 + parts.minute;
    const targetMinutes = scheduledHour * 60 + scheduledMinute;
    if (nowMinutes < targetMinutes) return false;
    // Marca o dia como tratado; se o bot iniciou depois do horário, recupera o backup do dia.
    lastScheduledDate = dateKey;
    return true;
  }

  async function pruneOldBackups() {
    if (maxRetention <= 0) return 0;
    let names;
    try {
      names = (await readdir(directory))
        .filter((name) => /^pisholau-.*\.db$/.test(name));
    } catch (error) {
      if (error.code !== 'ENOENT') log.warn(`[backup] falha ao listar backups antigos: ${errMsg(error)}`);
      return 0;
    }
    if (names.length <= maxRetention) return 0;
    const files = [];
    for (const name of names) {
      const fullPath = path.join(directory, name);
      try {
        const info = await stat(fullPath);
        files.push({ fullPath, mtimeMs: info.mtimeMs, name });
      } catch {
        // Arquivo removido entre a listagem e o stat.
      }
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
    let pruned = 0;
    for (const file of files.slice(maxRetention)) {
      try {
        await unlink(file.fullPath);
        pruned++;
      } catch (error) {
        log.warn(`[backup] falha ao remover backup antigo ${file.fullPath}: ${errMsg(error)}`);
      }
    }
    return pruned;
  }

  async function performBackup({ reason = 'manual', date = currentDate() } = {}) {
    const stamp = backupStamp(date, timeZone);
    const fileName = `pisholau-${stamp}.db`;
    const destination = path.join(directory, fileName);
    try {
      await mkdir(directory, { recursive: true });
      const sourceInfo = await stat(databasePath);
      if (!sourceInfo.isFile()) throw new Error('o caminho do banco não é um arquivo');
      if (typeof backupFn === 'function') {
        await backupFn(databasePath, destination);
      } else if (typeof db?.backup === 'function') {
        await db.backup(destination);
      } else {
        throw new Error('método de backup seguro indisponível');
      }

      const info = await stat(destination);
      const label = reason === 'scheduled' ? 'Backup automático' : 'Backup manual';
      const when = date instanceof Date ? date : new Date(date);
      const caption =
        `💾 *${label} do Pisholau*\n` +
        `📦 Tamanho: *${formatBytes(info.size)}*\n` +
        `🕒 ${when.toLocaleString('pt-BR', { timeZone })}`;
      let sent = false;
      const transport = getTransport?.();
      if (ownerJid && typeof transport?.sendDocument === 'function') {
        try {
          const result = await transport.sendDocument(ownerJid, destination, {
            mimetype: 'application/x-sqlite3',
            fileName,
            caption,
          });
          sent = result !== false;
        } catch (error) {
          log.warn(`[backup] falha ao enviar backup no PV do dono: ${errMsg(error)}`);
        }
      } else if (!ownerJid) {
        log.warn('[backup] OWNER_JID não configurado; backup ficou salvo apenas localmente.');
      }
      const pruned = await pruneOldBackups();
      log.info(`[backup] ${label.toLowerCase()} gerado em ${destination} (${formatBytes(info.size)})${sent ? ' e enviado ao dono' : ' (não enviado)'}.`);
      return { ok: true, reason, path: destination, fileName, size: info.size, sent, pruned };
    } catch (error) {
      await unlink(destination).catch(() => {});
      log.error(`[backup] falha ao gerar backup: ${errMsg(error)}`);
      return { ok: false, reason, error: errMsg(error) };
    }
  }

  function run(options = {}) {
    if (running) return running;
    running = performBackup(options).finally(() => {
      running = null;
    });
    return running;
  }

  async function tick(date = currentDate()) {
    if (!isDue(date)) return null;
    return run({ reason: 'scheduled', date });
  }

  return {
    run,
    tick,
    isDue,
    start() {
      if (timer) return;
      void tick().catch((error) => log.error(`[backup] falha na verificação agendada: ${errMsg(error)}`));
      timer = setInterval(() => {
        void tick().catch((error) => log.error(`[backup] falha na verificação agendada: ${errMsg(error)}`));
      }, interval);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
