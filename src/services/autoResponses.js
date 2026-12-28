import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log, errMsg } from '../core/logger.js';

const AUTO_RESPONSES_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../data/auto-respostas.json',
);
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CACHE_MS = 30_000;
const WORD_CHAR = '[\\p{L}\\p{N}_]';

const MEDIA_TYPES = new Map([
  ['foto', 'image'],
  ['imagem', 'image'],
  ['image', 'image'],
  ['photo', 'image'],
  ['video', 'video'],
  ['vídeo', 'video'],
  ['audio', 'audio'],
  ['áudio', 'audio'],
  ['voz', 'audio'],
  ['voice', 'audio'],
]);

/** Normaliza texto para comparação: minúsculas, sem acentos e com espaços simples. */
export function normalizeMatchText(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('pt-BR')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Monta regex de palavra/expressão inteira compatível com acentos.
 * Ex.: "mole" casa com "mole", "mole!" e "MOLÉ", mas não com "moleque", "moleza" ou "demole".
 */
export function buildWholeWordMatcher(trigger) {
  const normalized = normalizeMatchText(trigger);
  if (!normalized) return null;
  const pattern = escapeRegExp(normalized).replace(/ /g, '\\s+');
  return new RegExp(`(?<!${WORD_CHAR})${pattern}(?!${WORD_CHAR})`, 'u');
}

async function isFile(filePath) {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function resolveMediaFile(rawPath, { configDir, projectRoot = PROJECT_ROOT }) {
  const value = String(rawPath ?? '').trim();
  if (!value) return null;
  const candidates = path.isAbsolute(value)
    ? [value]
    : [
        path.resolve(configDir, value),
        path.resolve(projectRoot, value),
      ];
  for (const candidate of [...new Set(candidates)]) {
    if (await isFile(candidate)) return candidate;
  }
  return null;
}

function normalizeResponseObject(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const rawType = item.tipo ?? item.type;
  const type = MEDIA_TYPES.get(normalizeMatchText(rawType));
  if (type) {
    const rawFile = item.arquivo ?? item.arquivoPath ?? item.file ?? item.path ?? item.caminho;
    const rawCaption = item.legenda ?? item.caption ?? item.texto ?? item.text;
    return {
      kind: 'media',
      type,
      rawFile,
      caption: typeof rawCaption === 'string' ? rawCaption.trim() : '',
    };
  }
  const rawText = item.texto ?? item.text;
  if (typeof rawText === 'string' && rawText.trim()) {
    return { kind: 'text', text: rawText.trim() };
  }
  return null;
}

export function createAutoResponder({
  configPath = AUTO_RESPONSES_PATH,
  now = Date.now,
  random = Math.random,
} = {}) {
  let cachedRules = [];
  let cachedAt = null;
  let loadingRules = null;
  const lastResponseAt = new Map();
  const configDir = path.dirname(configPath);

  async function normalizeResponses(rawResponses, ruleNumber) {
    const responses = [];
    for (const item of rawResponses) {
      if (typeof item === 'string') {
        if (item.trim()) responses.push(item.trim());
        continue;
      }
      const normalized = normalizeResponseObject(item);
      if (!normalized) {
        log.warn(`[Auto-respostas] regra ${ruleNumber} tem uma resposta inválida; item ignorado.`);
        continue;
      }
      if (normalized.kind === 'text') {
        responses.push(normalized.text);
        continue;
      }
      const filePath = await resolveMediaFile(normalized.rawFile, { configDir });
      if (!filePath) {
        log.warn(
          `[Auto-respostas] regra ${ruleNumber}: arquivo de mídia não encontrado ` +
          `(${String(normalized.rawFile ?? '').trim() || 'sem caminho'}); item ignorado.`,
        );
        continue;
      }
      responses.push({
        type: normalized.type,
        filePath,
        caption: normalized.caption,
      });
    }
    return responses;
  }

  async function loadRules() {
    const timestamp = now();
    if (cachedAt !== null && timestamp - cachedAt < CACHE_MS) return cachedRules;
    if (loadingRules) return loadingRules;
    loadingRules = (async () => {
      try {
        const saved = JSON.parse(await readFile(configPath, 'utf8'));
        if (!Array.isArray(saved)) throw new TypeError('o arquivo não contém uma lista');
        const rules = [];
        for (const [index, rule] of saved.entries()) {
          const ruleNumber = index + 1;
          if (
            !rule ||
            !Array.isArray(rule.gatilhos) ||
            !Array.isArray(rule.respostas) ||
            !Number.isFinite(rule.cooldownMinutos) ||
            rule.cooldownMinutos <= 0
          ) {
            log.warn(`[Auto-respostas] regra ${ruleNumber} inválida; ignorada.`);
            continue;
          }
          const matchers = rule.gatilhos
            .filter((item) => typeof item === 'string' && item.trim())
            .map((item) => buildWholeWordMatcher(item))
            .filter(Boolean);
          const respostas = await normalizeResponses(rule.respostas, ruleNumber);
          if (!matchers.length || !respostas.length) {
            log.warn(`[Auto-respostas] regra ${ruleNumber} sem gatilhos ou respostas válidos; ignorada.`);
            continue;
          }
          rules.push({
            matchers,
            respostas,
            cooldownMs: rule.cooldownMinutos * 60_000,
          });
        }
        cachedRules = rules;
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
      const normalizedText = normalizeMatchText(text);
      const rules = await loadRules();
      const timestamp = now();
      for (const [index, rule] of rules.entries()) {
        if (!rule.matchers.some((matcher) => matcher.test(normalizedText))) continue;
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
