// Controle de partidas ativas: no máximo 1 por grupo, com timers rastreados.
import { log, errMsg } from './logger.js';

/** Uma partida em andamento em um grupo. Os jogos guardam seu estado em `data`. */
export class GameSession {
  constructor(manager, groupJid, type) {
    this.manager = manager;
    this.groupJid = groupJid;
    this.type = type;
    this.data = {};
    this.timers = new Set();
    this.ended = false;
    this.startedAt = Date.now();
  }

  /** setTimeout rastreado: é cancelado automaticamente em end(). Erros async não derrubam o processo. */
  setTimeout(fn, ms) {
    if (this.ended) return null;
    const timer = setTimeout(async () => {
      this.timers.delete(timer);
      if (this.ended) return;
      try {
        await fn();
      } catch (e) {
        log.error(`[${this.groupJid}] erro em timer (${this.type}): ${errMsg(e)}`);
      }
    }, ms);
    this.timers.add(timer);
    return timer;
  }

  /** Cancela um timer específico (ex.: o timer da rodada atual quando alguém acerta). */
  clearTimer(handle) {
    if (!handle) return;
    clearTimeout(handle);
    this.timers.delete(handle);
  }

  clearTimers() {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  /**
   * Encerra a partida: síncrono e idempotente.
   * Retorna a sessão se ESTA chamada a encerrou, ou null se já estava encerrada.
   * (Usado como "trava" para impedir dois vencedores no mesmo instante.)
   */
  end() {
    return this.manager.end(this.groupJid, this);
  }
}

export class GameManager {
  #sessions = new Map();

  get(groupJid) {
    return this.#sessions.get(groupJid) ?? null;
  }

  has(groupJid) {
    return this.#sessions.has(groupJid);
  }

  get size() {
    return this.#sessions.size;
  }

  /** Cria a sessão ou retorna null se o grupo já tem jogo ativo. */
  create(groupJid, type) {
    if (this.#sessions.has(groupJid)) return null;
    const session = new GameSession(this, groupJid, type);
    this.#sessions.set(groupJid, session);
    log.info(`[${groupJid}] partida iniciada: ${type}`);
    return session;
  }

  /** Encerra, cancela timers e remove. `expected` evita encerrar uma sessão mais nova por engano. */
  end(groupJid, expected = null) {
    const session = this.#sessions.get(groupJid);
    if (!session || (expected && session !== expected)) return null;
    session.ended = true;
    session.clearTimers();
    this.#sessions.delete(groupJid);
    log.info(`[${groupJid}] partida encerrada: ${session.type}`);
    return session;
  }

  endAll() {
    for (const groupJid of [...this.#sessions.keys()]) this.end(groupJid);
  }
}
