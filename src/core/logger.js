// Logger mínimo: só strings curtas, nunca objetos gigantes do Baileys.
const ts = () => new Date().toLocaleTimeString('pt-BR', { hour12: false });

export const log = {
  info: (m) => console.log(`[${ts()}] INFO  ${m}`),
  warn: (m) => console.warn(`[${ts()}] WARN  ${m}`),
  error: (m) => console.error(`[${ts()}] ERROR ${m}`),
};

/** Extrai só a mensagem de um erro (evita despejar stack/objetos enormes). */
export const errMsg = (e) => (e instanceof Error ? e.message : String(e));
