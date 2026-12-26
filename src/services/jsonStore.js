// Persistência mínima em JSON, com escrita atômica (tmp + rename).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { log, errMsg } from '../core/logger.js';

export function createJsonStore(filePath, fallback) {
  let data = fallback;
  try {
    const saved = JSON.parse(readFileSync(filePath, 'utf8'));
    const sameShape = saved && typeof saved === 'object' && Array.isArray(saved) === Array.isArray(fallback);
    if (sameShape) data = saved;
    else log.warn(`[store] formato inesperado em ${filePath}; começando vazio.`);
  } catch (error) {
    if (error.code !== 'ENOENT') log.warn(`[store] não foi possível ler ${filePath}: ${errMsg(error)}`);
  }
  return {
    get data() {
      return data;
    },
    set(next) {
      data = next;
    },
    save() {
      try {
        mkdirSync(path.dirname(filePath), { recursive: true });
        writeFileSync(`${filePath}.tmp`, JSON.stringify(data));
        renameSync(`${filePath}.tmp`, filePath);
        return true;
      } catch (error) {
        log.error(`[store] falha ao salvar ${filePath}: ${errMsg(error)}`);
        return false;
      }
    },
  };
}
