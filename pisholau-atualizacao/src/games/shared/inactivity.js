// Timers de inatividade dos jogos individuais (Forca e Termo): aviso aos 2min30 e fim aos 3min.
const INACTIVITY_TIMEOUT_MS = 3 * 60 * 1000;
const INACTIVITY_WARNING_MS = INACTIVITY_TIMEOUT_MS - 30 * 1000;

export function clearInactivityTimers(session) {
  session.stopTurn();
}

/** `onTimeout` só roda com a partida aberta, já marcada como encerrada. */
export function resetInactivityTimers(session, state, { onWarning, onTimeout, keepOpenedAt = false }) {
  session.startTurn(INACTIVITY_TIMEOUT_MS, async () => {
    if (state.over || session.ended) return;
    state.over = true;
    session.end();
    await onTimeout();
  }, { warnings: [{ atMs: INACTIVITY_WARNING_MS, fn: onWarning }], keepOpenedAt });
}
