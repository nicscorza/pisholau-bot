// Timers de inatividade dos jogos individuais (Forca e Termo): aviso aos 2min30 e fim aos 3min.
const INACTIVITY_TIMEOUT_MS = 3 * 60 * 1000;
const INACTIVITY_WARNING_MS = INACTIVITY_TIMEOUT_MS - 30 * 1000;

export function clearInactivityTimers(session, state) {
  if (state.warningTimer) session.clearTimer(state.warningTimer);
  if (state.timeoutTimer) session.clearTimer(state.timeoutTimer);
  state.warningTimer = null;
  state.timeoutTimer = null;
}

/** `onTimeout` só roda com a partida aberta, já marcada como encerrada. */
export function resetInactivityTimers(session, state, { onWarning, onTimeout }) {
  clearInactivityTimers(session, state);
  state.warningTimer = session.setTimeout(onWarning, INACTIVITY_WARNING_MS);
  state.timeoutTimer = session.setTimeout(async () => {
    if (state.over || session.ended) return;
    state.over = true;
    clearInactivityTimers(session, state);
    session.end();
    await onTimeout();
  }, INACTIVITY_TIMEOUT_MS);
}
