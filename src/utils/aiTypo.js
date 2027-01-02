// Erro de digitação realista da IA: troca UMA letra por uma tecla vizinha no QWERTY
// e devolve também a correção no formato `palavra*` para ser enviada logo depois.

export const DEFAULT_AI_TYPO_CHANCE = 0.10;
// Delay entre parte com erro e sua correção (usado dentro do split)
export const AI_TYPO_DELAY_MIN_MS = 900;
export const AI_TYPO_DELAY_MAX_MS = 1_800;

// Vizinhos próximos no teclado QWERTY (letras minúsculas).
export const QWERTY_NEIGHBORS = Object.freeze({
  q: ['w', 'a'],
  w: ['q', 'e', 'a', 's'],
  e: ['w', 'r', 'd'],
  r: ['e', 't', 'd', 'f'],
  t: ['r', 'y', 'f', 'g'],
  y: ['t', 'u', 'g', 'h'],
  u: ['y', 'i', 'h', 'j'],
  i: ['u', 'o', 'j', 'k'],
  o: ['i', 'p', 'l'],
  p: ['o', 'l'],
  a: ['s', 'q', 'z'],
  s: ['a', 'd', 'w'],
  d: ['s', 'e', 'r', 'f', 'x', 'c'],
  f: ['d', 'r', 't', 'g', 'c', 'v'],
  g: ['f', 't', 'y', 'h', 'v', 'b'],
  h: ['g', 'y', 'u', 'j', 'b', 'n'],
  j: ['h', 'u', 'i', 'k', 'n', 'm'],
  k: ['j', 'i', 'o', 'l', 'm'],
  l: ['k', 'o', 'p'],
  z: ['a', 's', 'x'],
  x: ['z', 's', 'd', 'c'],
  c: ['x', 'd', 'f', 'v'],
  v: ['c', 'f', 'g', 'b'],
  b: ['v', 'g', 'h', 'n'],
  n: ['m', 'b', 'h', 'j'],
  m: ['n', 'j', 'k'],
});

export function resolveTypoChance(env = process.env) {
  const raw = env?.AI_TYPO_CHANCE;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_AI_TYPO_CHANCE;
  }
  const parsed = Number(String(raw).trim().replace(',', '.'));
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_AI_TYPO_CHANCE;
  return Math.min(1, parsed);
}

export function resolveTypoDelayMs(rng = Math.random) {
  const value = Number(typeof rng === 'function' ? rng() : 0.5);
  const normalized = Number.isFinite(value) ? Math.min(0.999999, Math.max(0, value)) : 0.5;
  return Math.round(
    AI_TYPO_DELAY_MIN_MS + normalized * (AI_TYPO_DELAY_MAX_MS - AI_TYPO_DELAY_MIN_MS),
  );
}

/** Delay entre parte com typo e sua correção (lê variáveis de ambiente). */
export function resolveTypoCorrectionDelayMs(rng = Math.random, env = process.env) {
  const rawMin = env?.AI_TYPO_CORRECTION_DELAY_MIN_MS;
  const rawMax = env?.AI_TYPO_CORRECTION_DELAY_MAX_MS;
  const minMs = (rawMin !== undefined && rawMin !== null && rawMin !== '')
    ? Math.max(0, Number(rawMin))
    : AI_TYPO_DELAY_MIN_MS;
  const maxMs = (rawMax !== undefined && rawMax !== null && rawMax !== '')
    ? Math.max(0, Number(rawMax))
    : AI_TYPO_DELAY_MAX_MS;
  const value = Number(typeof rng === 'function' ? rng() : 0.5);
  const normalized = Number.isFinite(value) ? Math.min(0.999999, Math.max(0, value)) : 0.5;
  return Math.round(minMs + normalized * (maxMs - minMs));
}

/** Delay inicial antes da primeira mensagem da IA (lê variáveis de ambiente). */
export function resolveReplyDelayMs(rng = Math.random, env = process.env) {
  const rawMin = env?.AI_REPLY_DELAY_MIN_MS;
  const rawMax = env?.AI_REPLY_DELAY_MAX_MS;
  const minMs = (rawMin !== undefined && rawMin !== null && rawMin !== '')
    ? Math.max(0, Number(rawMin))
    : 1200;
  const maxMs = (rawMax !== undefined && rawMax !== null && rawMax !== '')
    ? Math.max(0, Number(rawMax))
    : 2800;
  const value = Number(typeof rng === 'function' ? rng() : 0.5);
  const normalized = Number.isFinite(value) ? Math.min(0.999999, Math.max(0, value)) : 0.5;
  return Math.round(minMs + normalized * (maxMs - minMs));
}

/** Delay entre partes quando a resposta é dividida (lê variáveis de ambiente). */
export function resolveSplitDelayMs(rng = Math.random, env = process.env) {
  const rawMin = env?.AI_SPLIT_DELAY_MIN_MS;
  const rawMax = env?.AI_SPLIT_DELAY_MAX_MS;
  const minMs = (rawMin !== undefined && rawMin !== null && rawMin !== '')
    ? Math.max(0, Number(rawMin))
    : 1500;
  const maxMs = (rawMax !== undefined && rawMax !== null && rawMax !== '')
    ? Math.max(0, Number(rawMax))
    : 3200;
  const value = Number(typeof rng === 'function' ? rng() : 0.5);
  const normalized = Number.isFinite(value) ? Math.min(0.999999, Math.max(0, value)) : 0.5;
  return Math.round(minMs + normalized * (maxMs - minMs));
}

const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Respostas que NÃO devem ganhar erro de digitação: links, menções, números,
// comandos, listas, rankings e assuntos de economia.
const URL_PATTERN = /(?:https?:\/\/|www\.)\S+|\b[a-z0-9-]+\.(?:com|net|org|br|io|gg|app|dev|link|me|tv)(?:\/\S*)?\b/i;
const NON_TYPO_TOPIC = /\b(?:ranking|rankings|recorde|recordes|moedas?|saldo|loja|comprar|pre[cç]os?|vip|xp|n[ií]vel|empregos?|bolsa|pix|daily|di[aá]rio|recompensas?|fichas?|invent[aá]rio|mochila|temas?)\b/i;
const LIST_LINE_PATTERN = /^\s*(?:[-–—•*]|\d+[.)])\s+\S/;

export function isTypoEligible(text, { prefix = '!' } = {}) {
  const raw = String(text ?? '');
  if (!raw.trim()) return false;
  if (URL_PATTERN.test(raw)) return false;
  if (raw.includes('@')) return false;
  if (/\d/.test(raw)) return false;
  if (raw.split('\n').some((line) => LIST_LINE_PATTERN.test(line))) return false;
  if (NON_TYPO_TOPIC.test(raw)) return false;
  const prefixes = new Set([prefix, '!'].filter(Boolean).map(String));
  for (const mark of prefixes) {
    if (new RegExp(`(^|\\s|\\()${escapeRegExp(mark)}\\p{L}`, 'u').test(raw)) return false;
  }
  return true;
}

const sample = (rng) => {
  const value = Number(rng());
  if (!Number.isFinite(value) || value < 0) return 0;
  if (value >= 1) return 0.999999999;
  return value;
};

const pickIndex = (length, rng) => Math.min(length - 1, Math.floor(sample(rng) * length));

/**
 * Aplica (com probabilidade) um único erro de digitação em uma palavra simples.
 * Retorna `{ text, correction, word, typo }` ou `null` quando nada deve mudar.
 */
export function maybeApplyTypo(text, rng = Math.random, options = {}) {
  const raw = String(text ?? '');
  if (!raw) return null;
  const random = typeof rng === 'function' ? rng : Math.random;
  const chance = options && options.chance !== undefined
    ? Number(options.chance)
    : resolveTypoChance(options?.env ?? process.env);
  if (!Number.isFinite(chance) || chance <= 0) return null;
  if (sample(random) >= chance) return null;
  const prefix = options?.prefix ?? '!';
  if (!isTypoEligible(raw, { prefix })) return null;

  const candidates = [];
  const wordPattern = /\p{L}+/gu;
  let match;
  while ((match = wordPattern.exec(raw)) !== null) {
    const word = match[0];
    // Só palavras simples (sem acento/cedilha), com pelo menos 4 letras.
    if (word.length < 4 || !/^[a-z]+$/i.test(word)) continue;
    // Não mexe em pedaços de menção, URL, comando ou texto já corrigido.
    const before = raw[match.index - 1] ?? '';
    const after = raw[match.index + word.length] ?? '';
    if (/[@/\\_*]/.test(before) || /[@/\\_*]/.test(after)) continue;
    candidates.push({ word, start: match.index });
  }
  if (!candidates.length) return null;

  const picked = candidates[pickIndex(candidates.length, random)];
  const word = picked.word;
  const lowerWord = word.toLowerCase();
  const positions = [];
  for (let index = 0; index < lowerWord.length; index += 1) {
    const neighbors = QWERTY_NEIGHBORS[lowerWord[index]];
    if (neighbors?.length) positions.push({ index, neighbors });
  }
  if (!positions.length) return null;

  const position = positions[pickIndex(positions.length, random)];
  const neighbor = position.neighbors[pickIndex(position.neighbors.length, random)];
  const originalChar = word[position.index];
  const typoChar = originalChar === originalChar.toUpperCase()
    && originalChar !== originalChar.toLowerCase()
    ? neighbor.toUpperCase()
    : neighbor;
  const typoWord = `${word.slice(0, position.index)}${typoChar}${word.slice(position.index + 1)}`;
  return {
    text: `${raw.slice(0, picked.start)}${typoWord}${raw.slice(picked.start + word.length)}`,
    correction: `${lowerWord}*`,
    word: lowerWord,
    typo: typoWord.toLowerCase(),
  };
}
