import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log, errMsg } from '../core/logger.js';

const AUTO_RESPONSES_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../data/auto-respostas.json',
);
const CACHE_MS = 30_000;

export function createAutoResponder({
  configPath = AUTO_RESPONSES_PATH,
  now = Date.now,
  random = Math.random,
} = {}) {
  let cachedRules = [];
  let cachedAt = null;
  let loadingRules = null;
  const lastResponseAt = new Map();

  async function loadRules() {
    const timestamp = now();
    if (cachedAt !== null && timestamp - cachedAt < CACHE_MS) return cachedRules;
    if (loadingRules) return loadingRules;
    loadingRules = (async () => {
      try {
        const saved = JSON.parse(await readFile(configPath, 'utf8'));
        if (!Array.isArray(saved)) throw new TypeError('o arquivo não contém uma lista');
        cachedRules = saved.flatMap((rule, index) => {
          if (
            !rule ||
            !Array.isArray(rule.gatilhos) ||
            !Array.isArray(rule.respostas) ||
            !Number.isFinite(rule.cooldownMinutos) ||
            rule.cooldownMinutos <= 0
          ) {
            log.warn(`[Auto-respostas] regra ${index + 1} inválida; ignorada.`);
            return [];
          }
          const gatilhos = rule.gatilhos.filter((item) =>
            typeof item === 'string' && item.trim(),
          ).map((item) => item.trim().toLocaleLowerCase('pt-BR'));
          const respostas = rule.respostas.filter((item) =>
            typeof item === 'string' && item.trim(),
          ).map((item) => item.trim());
          if (!gatilhos.length || !respostas.length) {
            log.warn(`[Auto-respostas] regra ${index + 1} sem gatilhos ou respostas válidos; ignorada.`);
            return [];
          }
          return [{
            gatilhos,
            respostas,
            cooldownMs: rule.cooldownMinutos * 60_000,
          }];
        });
      } catch (error) {
        cachedRules = [];
        log.warn(`[Auto-respostas] não foi possível carregar ${configPath} (${errMsg(error)}).`);
      }
      cachedAt = now();
      return cachedRules;
    })().finally(() => {
      loadingRules = null;
    });
    return loadingRules;
  }

  return {
    async getReply(chatId, text) {
      const normalizedText = String(text ?? '').toLocaleLowerCase('pt-BR');
      const rules = await loadRules();
      const timestamp = now();
      for (const [index, rule] of rules.entries()) {
        if (!rule.gatilhos.some((trigger) => normalizedText.includes(trigger))) continue;
        const cooldownKey = `${chatId}|${index}`;
        const lastSent = lastResponseAt.get(cooldownKey);
        if (lastSent && timestamp - lastSent.timestamp < rule.cooldownMs) continue;
        lastResponseAt.set(cooldownKey, { timestamp, cooldownMs: rule.cooldownMs });
        if (lastResponseAt.size > 5_000) {
          for (const [key, sentAt] of lastResponseAt) {
            if (timestamp - sentAt.timestamp > sentAt.cooldownMs) lastResponseAt.delete(key);
          }
        }
        return rule.respostas[Math.min(
          rule.respostas.length - 1,
          Math.floor(random() * rule.respostas.length),
        )];
      }
      return null;
    },
  };
}
