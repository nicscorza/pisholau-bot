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

const XP_PER_LEVEL = 50;
const PROGRESS_BAR_BLOCKS = 10;

/** Converte XP acumulado em nível e progresso dentro do nível atual. */
export function getLevelProgress(xp) {
  if (!Number.isSafeInteger(xp) || xp < 0) {
    throw new RangeError('XP deve ser um inteiro não negativo');
  }
  const currentLevelXp = xp % XP_PER_LEVEL;
  const progressPercent = Math.floor((currentLevelXp / XP_PER_LEVEL) * 100);
  const filledBlocks = Math.floor((progressPercent / 100) * PROGRESS_BAR_BLOCKS);
  return {
    level: Math.floor(xp / XP_PER_LEVEL) + 1,
    currentLevelXp,
    nextLevelXp: XP_PER_LEVEL,
    progressPercent,
    progressBar: `${'▰'.repeat(filledBlocks)}${'▱'.repeat(PROGRESS_BAR_BLOCKS - filledBlocks)}`,
  };
}

export function getLevelTitle(level) {
  if (level <= 2) return 'Novato';
  if (level <= 5) return 'Curioso';
  if (level <= 9) return 'Veterano';
  if (level <= 14) return 'Viciado';
  return 'Lenda do Pisholau';
}

const MEDALS = ['🥇', '🥈', '🥉'];

/** Formata as linhas do ranking (sem @menções, para não notificar todo mundo). */
export function formatRanking(rows, title = '🏆 *Ranking do grupo*', labels = ['vitória', 'vitórias']) {
  if (!rows.length) {
    const empty = labels === null ? 'Ninguém acertou ainda.' : `Ainda não há registros de ${labels[1]}.`;
    return `${title}\n\n${empty}`;
  }
  const lines = rows.map((r, i) => {
    const pos = MEDALS[i] ?? `${i + 1}º`;
    const name = r.user_name || jidToNumber(r.user_id);
    // labels === null: ranking de partida, em que cada acerto também rende uma moeda.
    if (labels === null) {
      return `${pos} ${name} — ${r.wins} ${plural(r.wins, 'acerto', 'acertos')} · 🪙 ${r.coins} ${plural(r.coins, 'moeda', 'moedas')}`;
    }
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
