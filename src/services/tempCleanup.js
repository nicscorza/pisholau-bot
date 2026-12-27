// Limpeza periódica de sobras em pastas temporárias/cache.
// Nunca toca no banco, sessão/auth ou arquivos persistentes do perfil VIP.
import { lstat, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { errMsg, log } from '../core/logger.js';
export const DEFAULT_TEMP_PREFIXES = Object.freeze(['pisholau-']);
export const DEFAULT_MAX_AGE_MS = 60 * 60 * 1_000; // 1 hora
export const DEFAULT_CLEANUP_INTERVAL_MS = 15 * 60 * 1_000; // 15 minutos

/** Caminhos que a limpeza jamais pode remover (banco, auth/sessão e perfil VIP). */
export function getProtectedPaths({
  dbPath = 'data/pisholau.db',
  authDir = 'auth_info',
  vipPhotosDir = 'data/perfil_vip',
} = {}) {
  const root = process.cwd();
  const db = path.resolve(root, dbPath);
  return [
    db,
    `${db}-wal`,
    `${db}-shm`,
    path.resolve(root, authDir),
    path.resolve(root, 'auth_info'),
    path.resolve(root, 'auth_info_dev'),
    path.resolve(root, 'session'),
    path.resolve(root, 'sessions'),
    path.resolve(root, vipPhotosDir),
    path.resolve(root, 'data/perfil_vip'),
  ];
}

export function isProtectedPath(targetPath, protectedPaths = []) {
  const target = path.resolve(targetPath);
  return protectedPaths.some((protectedPath) => {
    const protectedResolved = path.resolve(protectedPath);
    return target === protectedResolved
      || target.startsWith(`${protectedResolved}${path.sep}`)
      || protectedResolved.startsWith(`${target}${path.sep}`);
  });
}

export function createTempCleanup({
  tempDir = os.tmpdir(),
  prefixes = DEFAULT_TEMP_PREFIXES,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  intervalMs = DEFAULT_CLEANUP_INTERVAL_MS,
  protectedPaths = getProtectedPaths(),
  now = Date.now,
  logger = log,
} = {}) {
  const root = path.resolve(tempDir);
  const acceptedPrefixes = (Array.isArray(prefixes) ? prefixes : [prefixes])
    .map((prefix) => String(prefix ?? '').trim())
    .filter(Boolean);
  const ageLimit = Number.isFinite(Number(maxAgeMs)) ? Math.max(0, Number(maxAgeMs)) : DEFAULT_MAX_AGE_MS;
  const period = Number.isFinite(Number(intervalMs))
    ? Math.max(1_000, Number(intervalMs))
    : DEFAULT_CLEANUP_INTERVAL_MS;
  let timer = null;
  let running = null;

  function hasAllowedPrefix(name) {
    return acceptedPrefixes.some((prefix) => name.startsWith(prefix));
  }

  async function runCleanup() {
    if (running) return running;
    running = (async () => {
      const result = { removed: 0, kept: 0, skipped: 0, errors: 0 };
      let entries;
      try {
        entries = await readdir(root, { withFileTypes: true });
      } catch (error) {
        if (error.code !== 'ENOENT') {
          logger.warn(`[limpeza] não foi possível ler ${root}: ${errMsg(error)}`);
        }
        return result;
      }
      const current = now();
      for (const entry of entries) {
        if (!hasAllowedPrefix(entry.name)) continue;
        const target = path.resolve(root, entry.name);
        if (!target.startsWith(`${root}${path.sep}`) || isProtectedPath(target, protectedPaths)) {
          result.skipped++;
          continue;
        }
        if (entry.isSymbolicLink()) {
          result.skipped++;
          continue;
        }
        let info;
        try {
          info = await lstat(target);
        } catch (error) {
          if (error.code !== 'ENOENT') result.errors++;
          continue;
        }
        if (current - info.mtimeMs < ageLimit) {
          result.kept++;
          continue;
        }
        try {
          await rm(target, { recursive: true, force: true });
          result.removed++;
        } catch (error) {
          result.errors++;
          logger.warn(`[limpeza] falha ao remover ${target}: ${errMsg(error)}`);
        }
      }
      if (result.removed || result.errors) {
        logger.info(`[limpeza] temporários removidos: ${result.removed}, mantidos: ${result.kept}, erros: ${result.errors}`);
      }
      return result;
    })().finally(() => {
      running = null;
    });
    return running;
  }

  return {
    run: runCleanup,
    start() {
      if (timer) return;
      void runCleanup().catch((error) => logger.error(`[limpeza] falha na limpeza inicial: ${errMsg(error)}`));
      timer = setInterval(() => {
        void runCleanup().catch((error) => logger.error(`[limpeza] falha na limpeza periódica: ${errMsg(error)}`));
      }, period);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
