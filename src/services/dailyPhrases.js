import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { errMsg, log } from '../core/logger.js';

const DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data');
const PHRASES_PATH = path.join(DATA_DIR, 'frases-diarias.json');
const STATE_PATH = path.join(DATA_DIR, 'frases-diarias-state.json');
const DAY_MS = 24 * 60 * 60 * 1_000;
const emptyState = () => ({ date: null, phrase: null, usedPhrases: [], sentGroups: [] });
const dateKey = (date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

export function createDailyPhraseScheduler({
  getActiveGroups,
  sendText,
  phrasesPath = PHRASES_PATH,
  statePath = STATE_PATH,
  now = () => new Date(),
  random = Math.random,
} = {}) {
  let state = null;
  let running = null;
  let timer = null;
  let stopped = false;

  async function loadPhrases() {
    try {
      const saved = JSON.parse(await readFile(phrasesPath, 'utf8'));
      if (!Array.isArray(saved)) throw new TypeError('o arquivo não contém uma lista');
      return [...new Set(saved.filter((phrase) =>
        typeof phrase === 'string' && phrase.trim(),
      ).map((phrase) => phrase.trim()))];
    } catch (error) {
      log.warn(`[Frases diárias] não foi possível carregar ${phrasesPath} (${errMsg(error)}).`);
      return [];
    }
  }

  async function loadState() {
    if (state) return state;
    try {
      const saved = JSON.parse(await readFile(statePath, 'utf8'));
      state = {
        ...emptyState(),
        ...(saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}),
      };
      if (!Array.isArray(state.usedPhrases)) state.usedPhrases = [];
      if (!Array.isArray(state.sentGroups)) state.sentGroups = [];
    } catch (error) {
      if (error.code !== 'ENOENT') {
        log.warn(`[Frases diárias] não foi possível ler o estado (${errMsg(error)}); iniciando novo ciclo.`);
      }
      state = emptyState();
    }
    return state;
  }

  async function saveState() {
    const temporaryPath = `${statePath}.tmp`;
    await mkdir(path.dirname(statePath), { recursive: true });
    await writeFile(temporaryPath, JSON.stringify(state, null, 2));
    await rename(temporaryPath, statePath);
  }

  async function sendToday() {
    if (running) return running;
    running = (async () => {
      const phrases = await loadPhrases();
      if (!phrases.length) return;

      const today = dateKey(now());
      await loadState();
      if (state.date !== today || !phrases.includes(state.phrase)) {
        let history = state.usedPhrases.filter((phrase) => phrases.includes(phrase));
        if (history.length >= phrases.length) history = [];
        const available = phrases.filter((phrase) => !history.includes(phrase));
        const phrase = available[Math.min(
          available.length - 1,
          Math.floor(random() * available.length),
        )];
        state = {
          date: today,
          phrase,
          usedPhrases: [...history, phrase],
          sentGroups: [],
        };
        await saveState();
      }

      const groups = await getActiveGroups();
      for (const groupJid of new Set(groups)) {
        if (state.sentGroups.includes(groupJid)) continue;
        try {
          const sent = await sendText(groupJid, state.phrase);
          if (sent === false) {
            log.warn(`[${groupJid}] frase diária não enviada.`);
            continue;
          }
          state.sentGroups.push(groupJid);
          await saveState();
        } catch (error) {
          log.error(`[${groupJid}] falha ao enviar frase diária: ${errMsg(error)}`);
        }
      }
      return state.phrase;
    })();
    try {
      return await running;
    } finally {
      running = null;
    }
  }

  function randomDelay() {
    return Math.max(0, Math.min(0.999_999, random())) * DAY_MS;
  }

  function schedule(delay) {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = null;
      void sendToday()
        .catch((error) => log.error(`falha no agendador de frases diárias: ${errMsg(error)}`))
        .finally(() => {
          if (stopped) return;
          const nextMidnight = new Date(now());
          nextMidnight.setHours(24, 0, 0, 0);
          schedule(nextMidnight.getTime() - now().getTime() + randomDelay());
        });
    }, delay);
    timer.unref?.();
  }

  return {
    start() {
      if (timer || stopped) return;
      schedule(randomDelay());
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
    sendToday,
  };
}
