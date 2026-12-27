import { createRequire } from 'node:module';
import { log, errMsg } from '../../core/logger.js';

const require = createRequire(import.meta.url);
const TIP_MESSAGES = require('../../../data/mensagensDicas.json');
export const GROUP_ROUND_INTERVAL = 12;
export const SOLO_GAME_INTERVAL = 3;

const countedSoloSessions = new WeakSet();

export function getRandomTip(game, values = {}, messagesByGame = TIP_MESSAGES) {
  const general = Array.isArray(messagesByGame.geral) ? messagesByGame.geral : [];
  const specific = Array.isArray(messagesByGame[game]) ? messagesByGame[game] : [];
  const messages = [...general, ...specific].filter(
    (message) => typeof message === 'string' && message.trim().length > 0,
  );
  if (!messages.length) return null;

  const index = Math.min(Math.floor(Math.random() * messages.length), messages.length - 1);
  return messages[index].replace(/\{([a-zA-Z][\w]*)\}/g, (placeholder, key) =>
    Object.hasOwn(values, key) ? String(values[key]) : placeholder,
  );
}

async function maybeSendTip(ctx, kind, threshold, game) {
  const general = Array.isArray(TIP_MESSAGES.geral) ? TIP_MESSAGES.geral : [];
  const specific = Array.isArray(TIP_MESSAGES[game]) ? TIP_MESSAGES[game] : [];
  if (![...general, ...specific].some((message) => typeof message === 'string' && message.trim())) {
    return false;
  }

  let progress;
  try {
    progress = ctx.db.recordTipProgress(ctx.groupJid, kind, threshold, Math.max(general.length, 1));
  } catch (e) {
    log.error(`[${ctx.groupJid}] falha ao atualizar o ciclo de dicas: ${errMsg(e)}`);
    return false;
  }
  if (!progress) return false;

  const tip = getRandomTip(game, { prefix: ctx.prefix ?? '!' });
  if (!tip) return false;
  try {
    const sent = await ctx.transport.sendText(ctx.groupJid, tip);
    if (sent === false) log.warn(`[${ctx.groupJid}] a dica rotativa não foi enviada`);
  } catch (e) {
    log.error(`[${ctx.groupJid}] falha ao enviar dica rotativa: ${errMsg(e)}`);
  }
  return true;
}

export function recordGroupRound(ctx, game) {
  return maybeSendTip(ctx, 'group_round', GROUP_ROUND_INTERVAL, game);
}

export function recordSoloGame(ctx, session, game) {
  if (!session || countedSoloSessions.has(session)) return Promise.resolve(false);
  countedSoloSessions.add(session);
  return maybeSendTip(ctx, 'solo_game', SOLO_GAME_INTERVAL, game);
}
