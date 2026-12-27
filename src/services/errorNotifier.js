// Avisos de erros críticos no PV do dono, com throttle para não inundar o chat.
import { errMsg, log } from '../core/logger.js';

const DEFAULT_REPEAT_WINDOW_MS = 60_000;
const DEFAULT_MIN_INTERVAL_MS = 3_000;
const DEFAULT_MAX_SUMMARY_LENGTH = 240;

export function summarizeError(error, maxLength = DEFAULT_MAX_SUMMARY_LENGTH) {
  const raw = error instanceof Error
    ? error.message || error.name
    : typeof error === 'string'
      ? error
      : String(error ?? 'erro desconhecido');
  const clean = String(raw || 'erro desconhecido').replace(/\s+/g, ' ').trim();
  return clean.length > maxLength ? `${clean.slice(0, maxLength - 1)}…` : clean;
}

export function createErrorNotifier({
  ownerJid = process.env.OWNER_JID?.trim() || '',
  getTransport = () => null,
  repeatWindowMs = DEFAULT_REPEAT_WINDOW_MS,
  minIntervalMs = DEFAULT_MIN_INTERVAL_MS,
  maxSummaryLength = DEFAULT_MAX_SUMMARY_LENGTH,
  now = Date.now,
  logger = log,
} = {}) {
  const lastSentBySignature = new Map();
  const suppressedBySignature = new Map();
  let lastSentAt = 0;

  async function notify(error, context = {}) {
    const summary = summarizeError(error, maxSummaryLength);
    const source = String(
      context.source
      || (context.command ? `comando ${context.command}` : 'processo'),
    ).trim() || 'processo';
    const chat = String(context.chatJid || context.groupJid || '').trim() || null;
    const signature = `${source}|${summary.slice(0, 120)}`;
    const timestamp = now();
    const previous = lastSentBySignature.get(signature);
    const repeatWindow = Math.max(0, Number(repeatWindowMs) || 0);
    if (previous !== undefined && timestamp - previous < repeatWindow) {
      suppressedBySignature.set(signature, (suppressedBySignature.get(signature) ?? 0) + 1);
      return { sent: false, suppressed: true };
    }
    const minInterval = Math.max(0, Number(minIntervalMs) || 0);
    if (lastSentAt && timestamp - lastSentAt < minInterval) {
      suppressedBySignature.set(signature, (suppressedBySignature.get(signature) ?? 0) + 1);
      return { sent: false, throttled: true };
    }

    lastSentBySignature.set(signature, timestamp);
    lastSentAt = timestamp;
    if (lastSentBySignature.size > 500) {
      for (const [key, at] of lastSentBySignature) {
        if (timestamp - at > Math.max(repeatWindow, 60_000)) lastSentBySignature.delete(key);
      }
    }
    const suppressed = suppressedBySignature.get(signature) ?? 0;
    suppressedBySignature.delete(signature);

    const transport = getTransport?.();
    if (!ownerJid || typeof transport?.sendText !== 'function') {
      logger.warn?.('[erro] transporte indisponível para avisar o dono.');
      return { sent: false, error: 'transporte indisponível' };
    }
    const lines = [
      '🚨 *Erro crítico no Pisholau*',
      `• Origem: ${source}`,
      `• Chat: ${chat || 'privado/desconhecido'}`,
      `• Erro: ${summary}`,
    ];
    if (suppressed > 0) lines.push(`• Repetições suprimidas: ${suppressed}`);
    try {
      const result = await transport.sendText(ownerJid, lines.join('\n'));
      return { sent: result !== false };
    } catch (error) {
      logger.error?.(`[erro] falha ao avisar o dono: ${errMsg(error)}`);
      return { sent: false, error: errMsg(error) };
    }
  }

  /** Instala captura global; retorna função para remover os listeners (útil em testes). */
  function installProcessHandlers() {
    const onUncaughtException = (error) => {
      console.error('[uncaughtException]', error?.stack || error);
      void notify(error, { source: 'uncaughtException' }).catch(() => {});
    };
    const onUnhandledRejection = (reason) => {
      console.error('[unhandledRejection]', reason?.stack || reason);
      void notify(reason, { source: 'unhandledRejection' }).catch(() => {});
    };
    process.on('uncaughtException', onUncaughtException);
    process.on('unhandledRejection', onUnhandledRejection);
    return () => {
      process.off('uncaughtException', onUncaughtException);
      process.off('unhandledRejection', onUnhandledRejection);
    };
  }

  return {
    notify,
    installProcessHandlers,
    reset() {
      lastSentBySignature.clear();
      suppressedBySignature.clear();
      lastSentAt = 0;
    },
  };
}
