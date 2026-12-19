// Utilitários compartilhados pelo core e pelos jogos.

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** '5511999999999:12@s.whatsapp.net' -> '5511999999999' */
export const jidToNumber = (jid = '') => String(jid).split('@')[0].split(':')[0];

export const plural = (n, singular, pluralForm) => (n === 1 ? singular : pluralForm);

const MEDALS = ['🥇', '🥈', '🥉'];

/** Formata as linhas do ranking (sem @menções, para não notificar todo mundo). */
export function formatRanking(rows, title = '🏆 *Ranking do grupo*', labels = ['vitória', 'vitórias']) {
  if (!rows.length) return `${title}\n\nNinguém pontuou ainda. Digite *!gartic* para começar!`;
  const lines = rows.map((r, i) => {
    const pos = MEDALS[i] ?? `${i + 1}º`;
    const name = r.user_name || jidToNumber(r.user_id);
    // labels === null: ranking de partida, onde pontos == acertos (1 ponto por acerto)
    if (labels === null) return `${pos} ${name} — ${r.points} ${plural(r.points, 'acerto', 'acertos')}`;
    return `${pos} ${name} — ${r.points} ${plural(r.points, 'pt', 'pts')} · ${r.wins} ${plural(r.wins, labels[0], labels[1])}`;
  });
  return `${title}\n\n${lines.join('\n')}`;
}

/** Texto do recorde do grupo (linha da tabela group_records ou null). */
export function formatRecord(rec) {
  if (!rec || (!rec.best_rounds && !rec.best_points)) {
    return '🎖️ *Recorde do grupo*\n\nAinda não há recorde. Jogue uma partida com *!gartic*!';
  }
  return (
    `🎖️ *Recorde do grupo*\n\n` +
    `🔥 Maior sequência: *${rec.best_rounds}* ${plural(rec.best_rounds, 'rodada', 'rodadas')}`
  );
}
