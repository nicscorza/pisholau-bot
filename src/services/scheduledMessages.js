import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { errMsg, log } from '../core/logger.js';
import { DEFAULT_TIME_ZONE, zonedDateTimeToUtc } from '../utils/time.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DATA_DIR = path.join(PROJECT_ROOT, 'data');
export const SCHEDULED_MESSAGES_PATH = path.join(DATA_DIR, 'mensagens-programadas.json');

function parseDateParts(value) {
  const raw = String(value ?? '').trim();
  let match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (match) {
    return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
  }
  match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw);
  if (match) {
    return { year: Number(match[3]), month: Number(match[2]), day: Number(match[1]) };
  }
  return null;
}

function parseTimeParts(value) {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(value ?? '').trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = Number(match[3] ?? 0);
  if (hour > 23 || minute > 59 || second > 59) return null;
  return { hour, minute, second };
}

/** Aceita { sendAt } (ISO local em America/Sao_Paulo ou com offset) ou { data, hora }. */
export function parseScheduledTimestamp(item, timeZone = DEFAULT_TIME_ZONE) {
  if (!item || typeof item !== 'object') return null;
  if (typeof item.sendAt === 'string' && item.sendAt.trim()) {
    const raw = item.sendAt.trim();
    const localMatch = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?$/.exec(raw);
    if (localMatch) {
      return zonedDateTimeToUtc({
        year: Number(localMatch[1]),
        month: Number(localMatch[2]),
        day: Number(localMatch[3]),
        hour: Number(localMatch[4]),
        minute: Number(localMatch[5]),
        second: Number(localMatch[6] ?? 0),
      }, timeZone);
    }
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof item.data === 'string' && item.data.trim()) {
    const date = parseDateParts(item.data);
    const time = parseTimeParts(item.hora ?? '00:00');
    if (!date || !time) return null;
    if (date.month < 1 || date.month > 12 || date.day < 1 || date.day > 31) return null;
    const timestamp = zonedDateTimeToUtc({ ...date, ...time }, timeZone);
    const check = new Date(timestamp);
    if (!Number.isFinite(check.getTime())) return null;
    return timestamp;
  }
  return null;
}

export function createScheduledMessageScheduler({
  messagesPath = SCHEDULED_MESSAGES_PATH,
  getActiveGroups,
  sendText,
  sendImage = null,
  shouldSendToGroup = null,
  now = () => new Date(),
  timeZone = DEFAULT_TIME_ZONE,
  checkIntervalMs = 30_000,
} = {}) {
  let running = null;
  let timer = null;
  let stopped = false;
  const currentDate = () => {
    const value = now();
    return value instanceof Date ? value : new Date(value);
  };

  async function loadMessages() {
    try {
      const saved = JSON.parse(await readFile(messagesPath, 'utf8'));
      if (!Array.isArray(saved)) throw new TypeError('o arquivo não contém uma lista');
      return saved;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        log.warn(`[Mensagens programadas] não foi possível carregar ${messagesPath} (${errMsg(error)}).`);
      }
      return [];
    }
  }

  async function saveMessages(messages) {
    const temporaryPath = `${messagesPath}.tmp`;
    await mkdir(path.dirname(messagesPath), { recursive: true });
    await writeFile(temporaryPath, `${JSON.stringify(messages, null, 2)}\n`);
    await rename(temporaryPath, messagesPath);
  }

  async function processDue() {
    if (running) return running;
    running = (async () => {
      const messages = await loadMessages();
      if (!messages.length) return 0;
      const currentMs = currentDate().getTime();
      const seenIds = new Set();
      let processed = 0;

      for (const item of messages) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const id = typeof item.id === 'string' ? item.id.trim() : '';
        if (!id) {
          log.warn('[Mensagens programadas] item sem id válido; ignorado.');
          continue;
        }
        if (seenIds.has(id)) {
          log.warn(`[Mensagens programadas] id duplicado "${id}"; item repetido ignorado.`);
          continue;
        }
        seenIds.add(id);
        if (item.enviada === true) continue;
        const text = typeof item.texto === 'string' ? item.texto.trim() : '';
        const image = typeof item.imagem === 'string' ? item.imagem.trim() : '';
        if (!text && !image) continue;
        const scheduledAt = parseScheduledTimestamp(item, timeZone);
        if (scheduledAt === null) {
          log.warn(`[Mensagens programadas] data/horário inválido em "${id}"; item ignorado.`);
          continue;
        }
        if (scheduledAt > currentMs) continue;

        let groups;
        try {
          groups = await getActiveGroups();
        } catch (error) {
          log.error(`[Mensagens programadas] falha ao listar grupos: ${errMsg(error)}`);
          continue;
        }
        const targets = [];
        for (const groupJid of new Set(groups ?? [])) {
          if (typeof groupJid !== 'string' || !groupJid) continue;
          if (typeof shouldSendToGroup === 'function' && !(await shouldSendToGroup(groupJid))) continue;
          targets.push(groupJid);
        }

        for (const groupJid of targets) {
          try {
            if (image) {
              const imagePath = path.isAbsolute(image) ? image : path.resolve(PROJECT_ROOT, image);
              const sent = typeof sendImage === 'function'
                ? await sendImage(groupJid, imagePath, text)
                : false;
              if (sent === false) {
                log.warn(`[${groupJid}] imagem da mensagem programada "${id}" não enviada; enviando só o texto.`);
                if (text) {
                  const textSent = await sendText(groupJid, text);
                  if (textSent === false) log.warn(`[${groupJid}] mensagem programada "${id}" não enviada.`);
                }
              }
            } else {
              const sent = await sendText(groupJid, text);
              if (sent === false) log.warn(`[${groupJid}] mensagem programada "${id}" não enviada.`);
            }
          } catch (error) {
            log.error(`[${groupJid}] falha ao enviar mensagem programada "${id}": ${errMsg(error)}`);
          }
        }

        item.enviada = true;
        item.enviadaEm = new Date(currentMs).toISOString();
        processed++;
        try {
          await saveMessages(messages);
        } catch (error) {
          log.error(`[Mensagens programadas] falha ao salvar estado: ${errMsg(error)}`);
        }
      }
      return processed;
    })();
    try {
      return await running;
    } finally {
      running = null;
    }
  }

  return {
    start() {
      if (timer || stopped) return;
      timer = setInterval(() => {
        void processDue().catch((error) =>
          log.error(`falha no agendador de mensagens programadas: ${errMsg(error)}`));
      }, checkIntervalMs);
      timer.unref?.();
      void processDue().catch((error) =>
        log.error(`falha no agendador de mensagens programadas: ${errMsg(error)}`));
    },
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
    },
    processDue,
    runDue: processDue,
  };
}

export const createScheduledMessagesScheduler = createScheduledMessageScheduler;
