import { log, errMsg } from '../../core/logger.js';

const GROUP_ROUND_INTERVAL = 30;
const SOLO_GAME_INTERVAL = 5;

const TIP_MESSAGES = [
  (prefix) =>
    `💰 Juntou moedas jogando? Veja backgrounds na ${prefix}loja e compre um com ${prefix}comprar <id>.`,
  (prefix) =>
    `🎒 Com as moedas dos jogos, compre fichas com ${prefix}comprar dica ou ${prefix}comprar pulo — elas valem para Gartic e Bandeiras!`,
  (prefix) =>
    `🎨 Mude de graça a cor e o tema do layout do perfil com ${prefix}tema <id>. Veja as opções em ${prefix}temas.`,
  (prefix) =>
    `🔕 Para controlar o spam, admins podem desativar novos jogos individuais com ${prefix}individuais off e restringir cooperativos com ${prefix}coop admin.`,
];

const countedSoloSessions = new WeakSet();

async function maybeSendTip(ctx, kind, threshold) {
  let progress;
  try {
    progress = ctx.db.recordTipProgress(ctx.groupJid, kind, threshold, TIP_MESSAGES.length);
  } catch (e) {
    log.error(`[${ctx.groupJid}] falha ao atualizar o ciclo de dicas: ${errMsg(e)}`);
    return false;
  }
  if (!progress) return false;

  try {
    const tip = TIP_MESSAGES[progress.tipIndex](ctx.prefix ?? '!');
    const sent = await ctx.transport.sendText(ctx.groupJid, tip);
    if (sent === false) log.warn(`[${ctx.groupJid}] a dica rotativa não foi enviada`);
  } catch (e) {
    log.error(`[${ctx.groupJid}] falha ao enviar dica rotativa: ${errMsg(e)}`);
  }
  return true;
}

export function recordGroupRound(ctx) {
  return maybeSendTip(ctx, 'group_round', GROUP_ROUND_INTERVAL);
}

export function recordSoloGame(ctx, session) {
  if (!session || countedSoloSessions.has(session)) return Promise.resolve(false);
  countedSoloSessions.add(session);
  return maybeSendTip(ctx, 'solo_game', SOLO_GAME_INTERVAL);
}
