import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { errMsg, log } from '../core/logger.js';
import {
  DEFAULT_TIME_ZONE,
  dateKeyInTimeZone,
  nextDailyTimestamp,
  parseDailyTime,
  todayScheduledTimestamp,
} from '../utils/time.js';

const DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data');
const PHRASES_PATH = path.join(DATA_DIR, 'frases-diarias.json');
const STATE_PATH = path.join(DATA_DIR, 'frases-diarias-state.json');
const emptyState = () => ({ date: null, groups: {} });
const emptyGroupState = () => ({ lastSentDate: null, lastPhrase: null, usedPhrases: [] });
const normalizeGroupState = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return emptyGroupState();
  return {
    lastSentDate: typeof value.lastSentDate === 'string' ? value.lastSentDate : null,
    lastPhrase: typeof value.lastPhrase === 'string' ? value.lastPhrase : null,
    usedPhrases: Array.isArray(value.usedPhrases)
      ? value.usedPhrases.filter((phrase) => typeof phrase === 'string')
      : [],
  };
};

export function createDailyPhraseScheduler({
  getActiveGroups,
  sendText,
  phrasesPath = PHRASES_PATH,
  statePath = STATE_PATH,
  now = () => new Date(),
  random = Math.random,
  time = '09:00',
  timeZone = DEFAULT_TIME_ZONE,
  shouldSendToGroup = null,
} = {}) {
  let state = null;
  let running = null;
  let timer = null;
  let stopped = false;
  const dailyTime = parseDailyTime(time).text;
  const currentDate = () => {
    const value = now();
    return value instanceof Date ? value : new Date(value);
  };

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
      const savedGroups = saved && typeof saved === 'object' && !Array.isArray(saved) &&
        saved.groups && typeof saved.groups === 'object' && !Array.isArray(saved.groups)
        ? saved.groups
        : null;
      const legacyGroups = {};
      if (!savedGroups && saved && typeof saved === 'object' && Array.isArray(saved.sentGroups)) {
        const legacyUsed = Array.isArray(saved.usedPhrases)
          ? saved.usedPhrases.filter((phrase) => typeof phrase === 'string')
          : [];
        for (const jid of saved.sentGroups) {
          if (typeof jid !== 'string' || !jid) continue;
          legacyGroups[jid] = {
            lastSentDate: typeof saved.date === 'string' ? saved.date : null,
            lastPhrase: typeof saved.phrase === 'string' ? saved.phrase : null,
            usedPhrases: [...legacyUsed],
          };
        }
      }
      state = {
        date: typeof saved?.date === 'string' ? saved.date : null,
        groups: Object.fromEntries(
          Object.entries(savedGroups ?? legacyGroups).map(([jid, value]) =>
            [jid, normalizeGroupState(value)]),
        ),
      };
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
      if (!phrases.length) return null;

      const today = dateKeyInTimeZone(currentDate(), timeZone);
      await loadState();

      let groups;
      try {
        groups = await getActiveGroups();
      } catch (error) {
        log.error(`[Frases diárias] falha ao listar grupos ativos: ${errMsg(error)}`);
        return null;
      }

      let lastPhrase = null;
      for (const groupJid of new Set(groups ?? [])) {
        if (typeof groupJid !== 'string' || !groupJid) continue;
        if (typeof shouldSendToGroup === 'function' && !(await shouldSendToGroup(groupJid))) continue;

        const current = normalizeGroupState(state.groups[groupJid]);
        if (current.lastSentDate === today) continue;

        let history = current.usedPhrases.filter((phrase) => phrases.includes(phrase));
        if (history.length >= phrases.length) history = [];
        const available = phrases.filter((phrase) => !history.includes(phrase));
        const phrase = available[Math.min(
          available.length - 1,
          Math.floor(random() * available.length),
        )];

        try {
          const sent = await sendText(groupJid, phrase);
          if (sent === false) {
            log.warn(`[${groupJid}] frase diária não enviada.`);
            continue;
          }
          state.groups[groupJid] = {
            lastSentDate: today,
            lastPhrase: phrase,
            usedPhrases: [...history, phrase],
          };
          state.date = today;
          await saveState();
          lastPhrase = phrase;
        } catch (error) {
          log.error(`[${groupJid}] falha ao enviar frase diária: ${errMsg(error)}`);
        }
      }
      return lastPhrase;
    })();
    try {
      return await running;
    } finally {
      running = null;
    }
  }

  function schedule(delay) {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = null;
      void sendToday()
        .catch((error) => log.error(`falha no agendador de frases diárias: ${errMsg(error)}`))
        .finally(() => {
          if (stopped) return;
          const currentMs = currentDate().getTime();
          const next = nextDailyTimestamp(currentMs, dailyTime, timeZone);
          schedule(next - currentMs);
        });
    }, Math.max(0, delay));
    timer.unref?.();
  }

  return {
    start() {
      if (timer || stopped) return;
      const currentMs = currentDate().getTime();
      const todayAt = todayScheduledTimestamp(currentMs, dailyTime, timeZone);
      // Se o bot iniciar depois do horário e ainda não enviou hoje, recupera o envio do dia;
      // o estado por grupo evita duplicar em reinícios.
      schedule(currentMs >= todayAt ? 0 : todayAt - currentMs);
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
    sendToday,
  };
}
