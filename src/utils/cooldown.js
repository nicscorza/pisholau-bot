// Controle de cooldown em memória por chave (ex.: categoria + usuário).
// Não guarda estado em disco: reinicia junto com o processo.
export function createCooldownLimiter({ now = Date.now, maxEntries = 5_000 } = {}) {
  const lastHitAt = new Map();

  function prune(current) {
    for (const [key, timestamp] of lastHitAt) {
      if (current - timestamp > 60 * 60 * 1_000) lastHitAt.delete(key);
    }
  }

  return {
    /**
     * Verifica e registra um uso. Retorna { limited, remainingMs }.
     * Cooldown <= 0 desativa a checagem para aquela chamada.
     */
    hit(key, cooldownMs) {
      const limit = Number(cooldownMs);
      if (!Number.isFinite(limit) || limit <= 0) {
        return { limited: false, remainingMs: 0 };
      }
      const current = now();
      const previous = lastHitAt.get(key);
      if (previous !== undefined && current - previous < limit) {
        return { limited: true, remainingMs: limit - (current - previous) };
      }
      lastHitAt.set(key, current);
      if (lastHitAt.size > maxEntries) {
        prune(current);
        if (lastHitAt.size > maxEntries) {
          lastHitAt.delete(lastHitAt.keys().next().value);
        }
      }
      return { limited: false, remainingMs: 0 };
    },
    reset() {
      lastHitAt.clear();
    },
  };
}
