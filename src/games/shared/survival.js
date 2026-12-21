// Partes comuns do modo sobrevivência (Gartic e Bandeiras).
import { log, errMsg } from '../../core/logger.js';
import { sleep, jidToNumber, formatRanking, plural } from '../../core/utils.js';

/** Ranking da PARTIDA (só quem acertou nesta partida), ordenado pelas moedas recebidas. */
export function matchRankingRows(match) {
  return [...match.scores.values()]
    .sort((a, b) => b.coins - a.coins || b.wins - a.wins || String(a.user_name).localeCompare(String(b.user_name)))
    .slice(0, 10);
}

/** Contabiliza um acerto no estado da partida (síncrono). */
export function registerCorrect(match, ctx, coins) {
  const number = jidToNumber(ctx.senderJid);
  const name = ctx.senderName || number;
  match.solved++;
  match.totalCoins += coins;
  const entry = match.scores.get(ctx.senderJid) ?? { user_id: ctx.senderJid, user_name: name, coins: 0, wins: 0 };
  entry.user_name = name;
  entry.coins += coins;
  entry.wins += 1;
  match.scores.set(ctx.senderJid, entry);
  return { number, name };
}

/** Depois do cabeçalho de fim: salva o recorde e envia o resultado final. */
export async function sendFinalSummary(ctx, session, gameId, pauseMs) {
  const m = session.data;
  await sleep(pauseMs);

  let result = null;
  try {
    result = ctx.db.saveMatchResult(session.groupJid, gameId, m.solved);
  } catch (e) {
    log.error(`[${session.groupJid}] falha ao salvar recorde: ${errMsg(e)}`);
  }

  const lines = [
    '🏁 *FIM DA PARTIDA*',
    '',
    m.scores.size
      ? formatRanking(matchRankingRows(m), '🏆 *Ranking final da partida*', null)
      : '🏆 *Ranking final da partida*\n\nNinguém acertou nesta partida.',
    '',
    `📊 Rodadas sobrevividas: *${m.solved}*`,
  ];
  if (result) {
    if (result.newRoundsRecord) {
      const was = result.prev.rounds ? `anterior: ${result.prev.rounds}` : 'primeiro registro!';
      lines.push('', `🎉 *NOVO RECORDE de sequência!* ${m.solved} ${plural(m.solved, 'rodada', 'rodadas')} (${was})`);
    }
    if (!result.newRoundsRecord && result.record.rounds) {
      lines.push('', `🎖️ Recorde do grupo: ${result.record.rounds} ${plural(result.record.rounds, 'rodada', 'rodadas')}`);
    }
  }
  await ctx.transport.sendText(ctx.groupJid, lines.join('\n').replace(/\n{3,}/g, '\n\n'), []);
}
