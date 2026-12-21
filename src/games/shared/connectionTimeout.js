const DISCONNECTED_TIMEOUT_RETRY_MS = 15_000;

/** Adia um timeout punitivo enquanto o transporte está desconectado. */
export function setConnectionAwareTimeout(ctx, session, fn, delayMs, onReschedule = null) {
  const schedule = (ms) => session.setTimeout(async () => {
    if (session.ended) return;
    if (typeof ctx.transport.isConnected === 'function' && !ctx.transport.isConnected()) {
      const timer = schedule(DISCONNECTED_TIMEOUT_RETRY_MS);
      onReschedule?.(timer);
      return;
    }
    await fn();
  }, ms);

  return schedule(delayMs);
}
