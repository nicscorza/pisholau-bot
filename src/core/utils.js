// Utilitários compartilhados pelo core e pelos jogos.

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** '5511999999999:12@s.whatsapp.net' -> '5511999999999' */
export const jidToNumber = (jid = '') => String(jid).split('@')[0].split(':')[0];

/** Formata texto e metadados para uma menção do WhatsApp/Baileys. */
export function formatMention(jid, text, label = '') {
  const prefix = label ? `${label}: ` : '';
  return { text: `${prefix}@${jidToNumber(jid)}\n\n${text}`, mentions: [jid] };
}

export const plural = (n, singular, pluralForm) => (n === 1 ? singular : pluralForm);

const MEDALS = ['🥇', '🥈', '🥉'];

/** Formata as linhas do ranking (sem @menções, para não notificar todo mundo). */
export function formatRanking(rows, title = '🏆 *Ranking do grupo*', labels = ['vitória', 'vitórias']) {
  if (!rows.length) {
    const empty = labels === null ? 'Ninguém pontuou ainda.' : `Ainda não há registros de ${labels[1]}.`;
    return `${title}\n\n${empty}`;
  }
  const lines = rows.map((r, i) => {
    const pos = MEDALS[i] ?? `${i + 1}º`;
    const name = r.user_name || jidToNumber(r.user_id);
    // labels === null: ranking de partida, onde pontos == acertos (1 ponto por acerto)
    if (labels === null) return `${pos} ${name} — ${r.points} ${plural(r.points, 'acerto', 'acertos')}`;
    return `${pos} ${name} — ${r.wins} ${plural(r.wins, labels[0], labels[1])}`;
  });
  return `${title}\n\n${lines.join('\n')}`;
}

/** Texto do recorde de sequência de um jogo (ou estado vazio). */
export function formatRecord(rec, title = '🎖️ *Recorde*') {
  if (!rec || !rec.best_rounds) return `${title}\nAinda não há recorde registrado.`;
  return (
    `${title}\n` +
    `🔥 Maior sequência: *${rec.best_rounds}* ${plural(rec.best_rounds, 'rodada', 'rodadas')}`
  );
}
