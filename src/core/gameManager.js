// Controle de partidas ativas por grupo e jogador, com timers rastreados.
import { log, errMsg } from './logger.js';

/** Folga depois do prazo, para respostas que ainda estão em trânsito. */
const EXPIRY_GRACE_MS = 1_500;
const RESUME_RETRY_MS = 3_000;

/** Uma sessão de jogo. Os jogos guardam seu estado em `data`. */
export class GameSession {
  constructor(manager, groupJid, type, { mode = null, ownerId = null } = {}) {
    this.manager = manager;
    this.groupJid = groupJid;
    this.type = type;
    this.mode = mode;
    this.ownerId = ownerId;
    this.data = {};
    this.timers = new Set();
    this.ended = false;
    this.startedAt = Date.now();
    this.ctx = null; // preenchido pelo router; usado para retomar após uma queda
    this.turn = null; // prazo punitivo atual (rodada, pergunta ou palpite)
    this.turnSeq = 0; // muda a cada novo estado mostrado aos jogadores
    this.openedAt = this.startedAt; // quando o estado atual foi aberto
    this.needsResume = false;
    this.sending = 0;
    this.undelivered = false; // o estado atual ainda não chegou ao grupo
    this.sentStartedAt = null;
    this.resumeFailures = 0;
  }

  /**
   * Abre (ou rearma) o prazo da rodada. É o ÚNICO jeito de um jogo criar um timer punitivo:
   * assim a queda de conexão pausa todos eles no mesmo lugar.
   * `warnings`: [{ atMs, fn }] · `keepOpenedAt`: retomada do mesmo estado.
   */
  startTurn(ms, onExpire, { warnings = [], keepOpenedAt = false } = {}) {
    if (this.ended) return;
    this.#disarm();
    // Só muda o "aberto em" se o estado novo pôde chegar aos jogadores.
    if (!keepOpenedAt && (this.manager.online || this.sentStartedAt)) {
      this.openedAt = this.sentStartedAt ?? Date.now();
      this.turnSeq++;
    }
    this.sentStartedAt = null;
    this.turn = { ms, onExpire, warnings, timers: [], endsAt: Date.now() + ms };
    if (!this.manager.online) {
      this.needsResume = true; // sem conexão o relógio não corre
      return;
    }
    this.needsResume = false;
    const turn = this.turn;
    for (const { atMs, fn } of warnings) {
      if (atMs > 0) turn.timers.push(this.setTimeout(fn, atMs));
    }
    turn.timers.push(this.setTimeout(() => this.#expire(turn), ms));
  }

  stopTurn() {
    this.#disarm();
    this.turn = null;
  }

  /** Conexão caiu: congela o prazo até o jogo reenviar o estado. */
  suspend() {
    // Guarda o que faltava no momento exato da queda (não conta o tempo offline).
    if (this.turn?.endsAt != null && this.turn.remainingMs == null) {
      this.turn.remainingMs = Math.max(0, this.turn.endsAt - Date.now());
    }
    this.#disarm();
    this.needsResume = true;
  }

  #disarm() {
    for (const timer of this.turn?.timers ?? []) this.clearTimer(timer);
    if (this.turn) this.turn.timers = [];
  }

  async #expire(turn) {
    const stale = () => this.ended || this.turn !== turn || this.needsResume;
    if (stale()) return;
    // O socket pode estar "zumbi": confirma com o servidor antes de punir alguém.
    const alive = await this.manager.checkAlive();
    if (stale()) return;
    if (!alive) return void this.deferResume();
    await new Promise((resolve) => setTimeout(resolve, this.manager.graceMs));
    if (stale()) return; // responderam durante a folga
    this.turn = null;
    await turn.onExpire();
  }

  /**
   * Envia o estado de uma rodada: 'sent', 'deferred' (culpa da conexão: será retomado)
   * ou 'failed' (erro real, com a conexão boa).
   */
  async deliver(send) {
    const epoch = this.manager.epoch;
    const startedAt = Date.now();
    let ok = false;
    this.sending++;
    try {
      ok = (await send()) !== false;
    } finally {
      this.sending--;
    }
    this.undelivered = !ok;
    if (ok) {
      this.sentStartedAt = startedAt;
      return 'sent';
    }
    const alive = this.manager.online && (await this.manager.checkAlive());
    if (alive && epoch === this.manager.epoch) return 'failed';
    this.deferResume();
    return 'deferred';
  }

  /** Tenta retomar mais tarde (envio falhou na queda ou o jogo estava ocupado). */
  deferResume() {
    if (this.ended) return;
    this.#disarm();
    this.needsResume = true;
    this.setTimeout(() => this.manager.resume(this), RESUME_RETRY_MS);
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
  online = true;
  epoch = 0; // conta as quedas
  graceMs = EXPIRY_GRACE_MS;
  /** Substituídos pela camada de resiliência. */
  checkAlive = async () => true;
  resume = async () => {};

  sessions() {
    return [...this.#sessions.values()];
  }

  /** Queda: pausa TODAS as partidas. */
  pauseAll() {
    if (this.online) this.epoch++;
    this.online = false;
    for (const session of this.#sessions.values()) session.suspend();
  }

  get(groupJid, playerId = null) {
    const sessions = this.sessions().filter((session) => session.groupJid === groupJid);
    if (playerId) {
      const solo = sessions.find((session) =>
        session.mode === 'solo' && session.ownerId === playerId);
      if (solo) return solo;
    }
    const cooperative = sessions.find((session) =>
      session.mode === 'coop' || session.mode == null);
    if (cooperative) return cooperative;
    if (playerId) {
      return sessions.find((session) => session.mode == null) ?? null;
    }
    return sessions[0] ?? null;
  }

  getCooperative(groupJid) {
    return this.sessions().find((session) =>
      session.groupJid === groupJid && (session.mode === 'coop' || session.mode == null)) ?? null;
  }

  getPlayerSession(groupJid, playerId) {
    return this.sessions().find((session) =>
      session.groupJid === groupJid && session.mode === 'solo' && session.ownerId === playerId)
      ?? null;
  }

  has(groupJid, playerId = null) {
    return playerId ? Boolean(this.get(groupJid, playerId)) : this.sessions().some(
      (session) => session.groupJid === groupJid,
    );
  }

  get size() {
    return this.#sessions.size;
  }

  /**
   * Cria uma sessão individual por jogador ou uma sessão cooperativa exclusiva do grupo.
   * Jogos individuais podem coexistir entre jogadores e com uma partida cooperativa;
   * só não pode haver duas partidas cooperativas no mesmo grupo nem dois individuais do mesmo jogador.
   */
  create(groupJid, type, { mode = null, ownerId = null } = {}) {
    const groupSessions = this.sessions().filter((session) => session.groupJid === groupJid);
    if ((mode === 'coop' || mode == null)
      && groupSessions.some((session) => session.mode === 'coop' || session.mode == null)) {
      return null;
    }
    if (mode === 'solo'
      && groupSessions.some((session) => session.mode === 'solo' && session.ownerId === ownerId)) {
      return null;
    }

    const managerKey = JSON.stringify([groupJid, mode, ownerId, type, this.#sessions.size]);
    const session = new GameSession(this, groupJid, type, { mode, ownerId });
    session.managerKey = managerKey;
    this.#sessions.set(managerKey, session);
    log.info(`[${groupJid}] partida iniciada: ${type}`);
    return session;
  }

  /** Encerra, cancela timers e remove. `expected` evita encerrar uma sessão mais nova por engano. */
  end(groupJid, expected = null) {
    const session = expected
      ? this.#sessions.get(expected.managerKey)
      : this.get(groupJid);
    if (!session || (expected && session !== expected)) return null;
    session.ended = true;
    session.turn = null;
    session.clearTimers();
    this.#sessions.delete(session.managerKey);
    log.info(`[${groupJid}] partida encerrada: ${session.type}`);
    return session;
  }

  endAll() {
    for (const session of this.sessions()) this.end(session.groupJid, session);
  }
}
