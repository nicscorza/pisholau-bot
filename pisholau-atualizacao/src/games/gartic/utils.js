// Utilitários do Gartic: normalização, distância de Levenshtein e máscaras de dica.

/**
 * Normaliza texto para comparação:
 * minúsculas, sem acentos/cedilha, hífen vira espaço, sem pontuação/emojis, espaços colapsados.
 * 'Avião!!' -> 'aviao' · 'Guarda-Chuva' -> 'guarda chuva'
 */
export function normalizeText(str) {
  return String(str ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '') // remove acentos (ç vira c)
    .replace(/[-_]+/g, ' ')
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Cria o slug usado nos nomes dos desenhos do Gartic. */
export function slugifyAnswer(answer) {
  return String(answer ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/** Forma normalizada sem nenhum espaço: 'guarda chuva' e 'guardachuva' ficam iguais. */
export const compact = (str) => normalizeText(str).replace(/\s/g, '');

/** Distância de Levenshtein (programação dinâmica, 2 linhas). */
export function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = curr;
  }
  return prev[b.length];
}

const MAX_GUESS_LENGTH = 60; // mensagens maiores são conversa, não palpite

/**
 * Classifica um palpite: 'correct' | 'close' | 'none'.
 * - Só aceita a palavra exata (sem sinônimos), após normalização.
 * - 'close' = distância 1 (palavras de até 5 letras) ou até 2 (palavras maiores).
 */
export function classifyGuess(guess, answer) {
  if (!guess || String(guess).length > MAX_GUESS_LENGTH) return 'none';
  const g = compact(guess);
  const a = compact(answer);
  if (!g) return 'none';
  if (g === a) return 'correct';
  if (Math.abs(g.length - a.length) > 2) return 'none';
  const maxDistance = a.length <= 5 ? 1 : 2;
  return levenshtein(g, a) <= maxDistance ? 'close' : 'none';
}

const isLetter = (ch) => /[\p{L}\p{N}]/u.test(ch);

export const countLetters = (answer) => Array.from(answer).filter(isLetter).length;

/** Sorteia `count` posições de letras (índices em Array.from(answer)) para revelar. Nunca revela a palavra toda. */
export function pickRevealIndexes(answer, count = 2) {
  const idx = [];
  Array.from(answer).forEach((ch, i) => isLetter(ch) && idx.push(i));
  for (let i = idx.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [idx[i], idx[j]] = [idx[j], idx[i]];
  }
  return idx.slice(0, Math.min(count, Math.max(0, idx.length - 1)));
}

/** '_ _ _ _' com letras reveladas; palavras separadas por 3 espaços; hífens são mantidos. */
export function buildMask(answer, revealed = new Set()) {
  const words = [];
  let cur = [];
  Array.from(answer).forEach((ch, i) => {
    if (/\s/.test(ch)) {
      if (cur.length) words.push(cur);
      cur = [];
      return;
    }
    cur.push(isLetter(ch) ? (revealed.has(i) ? ch.toUpperCase() : '_') : ch);
  });
  if (cur.length) words.push(cur);
  return words.map((w) => w.join(' ')).join('   ');
}
