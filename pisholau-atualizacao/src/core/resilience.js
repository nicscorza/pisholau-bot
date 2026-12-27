// Resiliência a quedas, num lugar só para todos os jogos:
//   queda     -> pausa os prazos de todas as partidas
//   reconexão -> espera as mensagens atrasadas, avisa o grupo, processa as respostas
//                na ordem em que foram enviadas e só então reenvia o que ficou aberto.
import { log, errMsg } from './logger.js';

const NOTICE = '⚠️ A conexão caiu rapidamente e já voltou! Retomando a rodada.';
const SYNC_TIMEOUT_MS = 15_000; // se o servidor não avisar que terminou de entregar
const QUIET_MS = 2_000; // silêncio que indica que o atraso acabou de chegar
const QUIET_MAX_MS = 15_000;
const WATCH_INTERVAL_MS = 10_000;
const CLOCK_SKEW_MS = 3_000;
const MAX_SEEN_IDS = 2_000;
const MAX_RESUME_FAILURES = 3;
const ADDRESSED_WINDOW_MS = 60_000; // menção/reply recente antes da queda também conta

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createResilience({ games, gameManager, handle, getPrefix, quietMs = QUIET_MS }) {
  const byType = new Map(games.map((g) => [g.type, g]));
  const seen = new Set();
  const lastAddressedAt = new Map();
  const notifiedGroups = new Set();
  let backlog = [];
  let recovering = false;
  let synced = false;
  let lastReceivedAt = 0;
  let dropStartedAt = 0;
  let watchTimer = null;

  function rememberAddressed(ctx) {
    if (!ctx.isBotMentioned && !ctx.isReplyToBot) return;
    lastAddressedAt.delete(ctx.groupJid);
    lastAddressedAt.set(ctx.groupJid, Date.now());
    if (lastAddressedAt.size > 5_000) {
      lastAddressedAt.delete(lastAddressedAt.keys().next().value);
    }
  }

  function isDuplicate(ctx) {
    if (!ctx.key?.id) return false;
    const id = `${ctx.groupJid}|${ctx.key.id}`;
    if (seen.has(id)) return true;
    seen.add(id);
    if (seen.size > MAX_SEEN_IDS) seen.delete(seen.values().next().value);
    return false;
  }

  /** Só jogadas da partida atual valem com atraso: nada de iniciar jogo ou mexer na economia. */
  function isPlay(ctx, session) {
    const prefix = getPrefix(ctx.groupJid);
    const text = (ctx.text ?? '').trim();
    if (!text.startsWith(prefix)) return true;
    const cmd = text.slice(prefix.length).trim().split(/\s+/)[0].toLowerCase();
    return cmd === 'parar' || Boolean(byType.get(session.type)?.commands.includes(cmd));
  }

  async function play({ ctx, type }, seqAtStart) {
    const session = gameManager.get(ctx.groupJid, ctx.senderJid);
    if (!session) return type === 'notify' ? handle(ctx) : undefined;
    if (type === 'append' && !isPlay(ctx, session)) return;
    // Jogo individual com estado não entregue: palpite às cegas não pode custar erro nem tentativa.
    if (session.mode === 'solo' && session.undelivered && !(ctx.text ?? '').startsWith(getPrefix(ctx.groupJid))) return;
    // Resposta enviada ANTES do estado atual (ex.: "A" repetido, que cairia na próxima pergunta) é ignorada.
    const margin = seqAtStart.get(session) === session.turnSeq ? CLOCK_SKEW_MS : 1_000;
    if (ctx.sentAt && ctx.sentAt < session.openedAt - margin) return;
    return handle(ctx);
  }

  /** Entrada única de mensagens (substitui router.handle na conexão). */
  async function receive(ctx, type = 'notify') {
    if (isDuplicate(ctx)) return;
    lastReceivedAt = Date.now();
    rememberAddressed(ctx);
    const session = gameManager.get(ctx.groupJid, ctx.senderJid);
    if (!session) return type === 'notify' ? handle(ctx) : undefined;
    if (recovering || !gameManager.online) {
      backlog.push({ ctx, type });
      return;
    }
    if (type === 'notify') return handle(ctx);
    return play({ ctx, type }, new Map([[session, session.turnSeq]]));
  }

  async function resume(session) {
    if (session.ended || !session.needsResume || !gameManager.online || recovering || session.resuming) return;
    if (session.sending) return session.deferResume();
    const game = byType.get(session.type);
    if (!game?.resume || !session.ctx) return;
    session.resuming = true;
    try {
      const status = await game.resume(session.ctx, session);
      if (status === 'failed' && ++session.resumeFailures >= MAX_RESUME_FAILURES) {
        session.end();
        await session.ctx.transport.sendText(session.groupJid, '😕 Não consegui reenviar a rodada, então a partida foi encerrada sem penalidade.');
      } else if (status === 'failed') {
        session.deferResume();
      }
    } catch (e) {
      log.error(`[${session.groupJid}] falha ao retomar ${session.type}: ${errMsg(e)}`);
      session.deferResume();
    } finally {
      session.resuming = false;
    }
  }

  async function recover() {
    const epoch = gameManager.epoch;
    const aborted = () => epoch !== gameManager.epoch; // caiu de novo

    const startedAt = Date.now();
    while (!synced && Date.now() - startedAt < SYNC_TIMEOUT_MS) await sleep(100);
    const syncedAt = Date.now();
    while (Date.now() - Math.max(lastReceivedAt, syncedAt) < quietMs && Date.now() - syncedAt < QUIET_MAX_MS) await sleep(100);
    if (aborted()) return;

    // Avisa no máximo uma vez por grupo, e só onde alguém tinha marcado/respondido o bot.
    const interrupted = gameManager.sessions().filter((s) => s.needsResume);
    const noticeGroups = new Map();
    for (const session of interrupted) {
      const { groupJid } = session;
      if (noticeGroups.has(groupJid) || notifiedGroups.has(groupJid)) continue;
      const addressed =
        session.ctx?.isBotMentioned ||
        session.ctx?.isReplyToBot ||
        (lastAddressedAt.get(groupJid) ?? 0) >= dropStartedAt - ADDRESSED_WINDOW_MS;
      if (!addressed) continue;
      noticeGroups.set(groupJid, session);
    }
    await Promise.all([...noticeGroups].map(async ([groupJid, session]) => {
      if (notifiedGroups.has(groupJid)) return;
      notifiedGroups.add(groupJid);
      session.resumeFailures = 0;
      try {
        await session.ctx?.transport?.sendText?.(groupJid, NOTICE);
      } catch (e) {
        log.warn(`[${groupJid}] não foi possível avisar da reconexão: ${errMsg(e)}`);
      }
    }));
    for (const session of interrupted) session.resumeFailures = 0;

    // Cada chat em paralelo (um grupo não atrasa o outro); dentro do chat, na ordem de envio.
    const seqAtStart = new Map(gameManager.sessions().map((s) => [s, s.turnSeq]));
    const drainChat = async (groupJid) => {
      while (!aborted()) {
        const pending = backlog.filter((item) => item.ctx.groupJid === groupJid);
        if (!pending.length) return;
        const next = pending.reduce((a, b) => ((b.ctx.sentAt ?? 0) < (a.ctx.sentAt ?? 0) ? b : a)); // quem respondeu primeiro vence
        backlog.splice(backlog.indexOf(next), 1);
        try {
          await play(next, seqAtStart);
        } catch (e) {
          log.error(`erro ao processar mensagem atrasada: ${errMsg(e)}`);
        }
      }
    };
    while (backlog.length && !aborted()) {
      await Promise.all([...new Set(backlog.map((item) => item.ctx.groupJid))].map(drainChat));
    }
    if (aborted()) return;

    recovering = false;
    await Promise.all(gameManager.sessions().map(resume));
  }

  function disconnected() {
    if (gameManager.online) {
      dropStartedAt = Date.now();
      notifiedGroups.clear();
    }
    synced = false;
    recovering = false;
    gameManager.pauseAll();
    log.warn(`Partidas pausadas pela queda: ${gameManager.size}`);
  }

  function reconnected() {
    if (gameManager.online) return; // primeira conexão
    gameManager.online = true;
    recovering = true;
    recover().catch((e) => {
      recovering = false;
      log.error(`falha na retomada: ${errMsg(e)}`);
    });
  }

  gameManager.resume = resume;

  return {
    receive,
    disconnected,
    reconnected,
    synced() {
      synced = true;
    },
    /** Detecta socket zumbi enquanto há partidas, sem esperar o keep-alive. */
    watch(checkAlive) {
      gameManager.checkAlive = checkAlive;
      watchTimer = setInterval(() => {
        if (gameManager.size && gameManager.online) checkAlive().catch(() => {});
      }, WATCH_INTERVAL_MS);
      watchTimer.unref?.();
    },
    stop() {
      clearInterval(watchTimer);
    },
  };
}
