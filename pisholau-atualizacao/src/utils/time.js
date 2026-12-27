// Utilitários de data/hora com suporte a fuso horário (usado por frases diárias e agendamentos).
export const DEFAULT_TIME_ZONE = 'America/Sao_Paulo';

const formatterCache = new Map();

function getFormatter(timeZone) {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
}

/** Partes da data/hora no fuso informado. */
export function getZonedDateParts(date = new Date(), timeZone = DEFAULT_TIME_ZONE) {
  const instant = date instanceof Date ? date : new Date(date);
  if (!Number.isFinite(instant.getTime())) throw new TypeError('data inválida');
  const values = {};
  for (const part of getFormatter(timeZone).formatToParts(instant)) {
    if (part.type !== 'literal') values[part.type] = Number(part.value);
  }
  return {
    year: values.year,
    month: values.month,
    day: values.day,
    hour: values.hour,
    minute: values.minute,
    second: values.second,
  };
}

const pad = (value) => String(value).padStart(2, '0');

export function dateKeyFromParts({ year, month, day }) {
  return `${year}-${pad(month)}-${pad(day)}`;
}

export function dateKeyInTimeZone(date = new Date(), timeZone = DEFAULT_TIME_ZONE) {
  return dateKeyFromParts(getZonedDateParts(date, timeZone));
}

/** Converte uma data/hora local do fuso informado para timestamp UTC em ms. */
export function zonedDateTimeToUtc(
  { year, month, day, hour = 0, minute = 0, second = 0 },
  timeZone = DEFAULT_TIME_ZONE,
) {
  const target = Date.UTC(year, month - 1, day, hour, minute, second, 0);
  let guess = target;
  for (let attempt = 0; attempt < 4; attempt++) {
    const parts = getZonedDateParts(new Date(guess), timeZone);
    const observed = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
      0,
    );
    const diff = target - observed;
    if (diff === 0) return guess;
    guess += diff;
  }
  return guess;
}

/** Aceita "09:00" (ou "9:00"); devolve { hour, minute, text }. */
export function parseDailyTime(value, fallback = '09:00') {
  const raw = typeof value === 'string' && value.trim() ? value.trim() : fallback;
  const match = /^(\d{1,2}):(\d{2})$/.exec(raw);
  if (!match) return parseDailyTime(fallback, '09:00');
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return parseDailyTime(fallback, '09:00');
  return { hour, minute, text: `${pad(hour)}:${pad(minute)}` };
}

/** Timestamp da ocorrência de hoje do horário diário (pode já ter passado). */
export function todayScheduledTimestamp(nowMs, time, timeZone = DEFAULT_TIME_ZONE) {
  const { hour, minute } = parseDailyTime(time);
  const parts = getZonedDateParts(new Date(nowMs), timeZone);
  return zonedDateTimeToUtc({ ...parts, hour, minute, second: 0 }, timeZone);
}

/** Próxima ocorrência estritamente futura do horário diário. */
export function nextDailyTimestamp(nowMs, time, timeZone = DEFAULT_TIME_ZONE) {
  const { hour, minute } = parseDailyTime(time);
  const parts = getZonedDateParts(new Date(nowMs), timeZone);
  const baseDay = Date.UTC(parts.year, parts.month - 1, parts.day);
  for (let offset = 0; offset < 3; offset++) {
    const day = new Date(baseDay + offset * 24 * 60 * 60 * 1_000);
    const timestamp = zonedDateTimeToUtc({
      year: day.getUTCFullYear(),
      month: day.getUTCMonth() + 1,
      day: day.getUTCDate(),
      hour,
      minute,
      second: 0,
    }, timeZone);
    if (timestamp > nowMs) return timestamp;
  }
  return nowMs + 24 * 60 * 60 * 1_000;
}
