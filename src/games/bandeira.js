// Adivinhe a Bandeira — MODO SOBREVIVÊNCIA (mesma mecânica do Gartic).
// A partida só termina quando o tempo de uma rodada esgota sem acerto ou um admin usa !parar.
// Recursos compartilhados pelo grupo: 3 dicas e 3 pulos. 1 moeda e 1 XP por acerto.
//
// Concorrência (tudo síncrono antes do primeiro `await`):
//   • round.closed  -> trava da RODADA (acerto / pulo / timeout)
//   • session.end() -> trava da PARTIDA (idempotente)
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import countries from './bandeiraData.js';
import { log, errMsg } from '../core/logger.js';
import { sleep, jidToNumber, formatRanking, plural } from '../core/utils.js';
import { classifyGuess, compact, normalizeText, buildMask, pickRevealIndexes, countLetters } from './gartic/utils.js';

const ASSETS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../assets/bandeiras');

// ---- Configuração ----
const SCALE = Number(process.env.BANDEIRA_TIME_SCALE) || 1; // só para testes rápidos
const ROUND_MS = 60_000 * SCALE;
const NEXT_ROUND_DELAY_MS = 3_000 * SCALE;
const PAUSE_MS = 800 * SCALE;
const MAX_HINTS = 3; // por partida (grupo todo)
const MAX_SKIPS = 3; // por partida (grupo todo)
const MAX_HINT_LEVEL = 2; // por rodada: 1 = máscara + nº de letras, 2 = + 2 letras reveladas
const COINS_PER_CORRECT = 1;
const NEAR_COOLDOWN_MS = 3_000; // 1 reação "perto" por jogador a cada 3s
const MAX_NEAR_REACTIONS = 20; // teto de reações "perto" por rodada
const LOAD_TRIES = 3; // se o arquivo local de uma bandeira faltar, tenta outro país
const EMOJI = { near: '🔥', correct: '🎉' };

// Modos de dificuldade: argumento normalizado -> nível máximo de `difficulty` no sorteio.
const MODE_ALIASES = { facil: 'facil', easy: 'facil', medio: 'medio', normal: 'medio', dificil: 'dificil', hard: 'dificil' };
const MODES = {
  facil: { level: 1, label: '🟢 Fácil' },
  medio: { level: 2, label: '🟡 Médio' },
  dificil: { level: 3, label: '🔴 Difícil' },
};
const DEFAULT_MODE = 'medio';

// ---- Helpers ----
const emojiFlag = (code) =>
  String.fromCodePoint(...code.toUpperCase().split('').map((ch) => 0x1f1e6 + ch.charCodeAt(0) - 65));
const answerOf = (c) => c.name.toUpperCase();
const coinLabel = (n) => `${n} ${plural(n, 'moeda', 'moedas')}`;
const resourcesLine = (m) => `💡 Dicas: ${m.hintsLeft}/${MAX_HINTS} · ⏭️ Pulos: ${m.skipsLeft}/${MAX_SKIPS}`;
const say = (ctx, text, mentions) => ctx.transport.sendText(ctx.groupJid, text, mentions);

/** Compara o palpite com name + aliases: 'correct' | 'close' | 'none' (mesma classifyGuess do Gartic). */
function judgeGuess(text, country) {
  let close = false;
  for (const cand of [country.name, ...(country.aliases ?? [])]) {
    const v = classifyGuess(text, cand);
    if (v === 'correct') return 'correct';
    if (v === 'close' && compact(cand).length >= 4) close = true; // siglas curtas ('uk', 'eua') não geram "perto"
  }
  return close ? 'close' : 'none';
}

// Cache em memória: code -> Buffer (evita reler do disco quando a mesma bandeira reaparece).
const flagCache = new Map();
async function loadFlag(code) {
  let buf = flagCache.get(code);
  if (!buf) {
    buf = await readFile(path.join(ASSETS_DIR, `${code}.png`));
    flagCache.set(code, buf);
  }
  return buf;
}

// Último país de cada grupo: evita que a partida nova comece repetindo o último da anterior.
const lastCodeByGroup = new Map();

/** Sorteia um país que ainda não saiu NESTA partida. Se acabaram, reseta o histórico. */
function pickCountry(match, groupJid) {
  let pool = match.pool.filter((c) => !match.usedCodes.has(c.code));
  let reshuffled = false;
  if (!pool.length) {
    match.usedCodes.clear();
    reshuffled = true;
    pool = match.pool;
  }
  const last = lastCodeByGroup.get(groupJid);
  const noRepeat = pool.filter((c) => c.code !== last);
  if (noRepeat.length) pool = noRepeat;

  const country = pool[Math.floor(Math.random() * pool.length)];
  match.usedCodes.add(country.code);
  lastCodeByGroup.set(groupJid, country.code);
  return { country, reshuffled };
}

/** Reação 🔥 de "perto": cooldown só limita o spam de reações; é disparada sem await para nunca atrasar um acerto. */
function reactNear(ctx, round) {
  const now = Date.now();
  if (round.nearCount >= MAX_NEAR_REACTIONS) return;
  if (now - (round.nearCooldown.get(ctx.senderJid) ?? 0) < NEAR_COOLDOWN_MS) return;
  round.nearCooldown.set(ctx.senderJid, now);
  round.nearCount++;
  Promise.resolve(ctx.transport.react(ctx.groupJid, ctx.key, EMOJI.near)).catch((e) =>
    log.error(`[${ctx.groupJid}] falha ao reagir (perto): ${errMsg(e)}`),
  );
}

/** Ranking da PARTIDA (só quem acertou nesta partida). */
function matchRankingRows(match) {
  return [...match.scores.values()]
    .sort((a, b) => b.coins - a.coins || b.wins - a.wins || String(a.user_name).localeCompare(String(b.user_name)))
    .slice(0, 10);
}

// ---- Ciclo de rodadas ----
function scheduleNextRound(ctx, session) {
  // Timer da sessão: se alguém usar !parar durante a transição, end() o cancela.
  session.setTimeout(() => startRound(ctx, session), NEXT_ROUND_DELAY_MS);
}

async function startRound(ctx, session) {
  if (session.ended) return;
  const m = session.data;
  const first = pickCountry(m, session.groupJid);

  const round = {
    id: ++m.roundSeq,
    entry: first.country,
    ready: false, // true quando a bandeira foi enviada
    closed: false,
    hintLevel: 0,
    revealed: new Set(),
    nearCooldown: new Map(),
    nearCount: 0,
    timer: null,
  };
  m.round = round;

  if (first.reshuffled) {
    await say(ctx, '🔄 Vocês já viram todas as bandeiras! Embaralhando tudo de novo...');
    if (session.ended || m.round !== round) return;
  }

  // Lê a imagem local; se o arquivo não existir, tenta outros países (até LOAD_TRIES).
  let buffer = null;
  for (let i = 0; i < LOAD_TRIES; i++) {
    if (i > 0) round.entry = pickCountry(m, session.groupJid).country;
    try {
      buffer = await loadFlag(round.entry.code);
      break;
    } catch (e) {
      log.error(`[${session.groupJid}] falha ao ler bandeira ${round.entry.code}: ${errMsg(e)}`);
    }
    if (session.ended || m.round !== round) return;
  }
  if (session.ended || m.round !== round) return; // !parar durante a leitura
  round.revealed = new Set(pickRevealIndexes(round.entry.name, MAX_HINT_LEVEL));

  const caption =
    `🚩 *BANDEIRA — Rodada ${round.id}* · 🔥 Sequência: *${m.solved}*\n` +
    `⏱️ Vocês têm *${Math.round(ROUND_MS / 1000)} segundos*. Se o tempo acabar, a partida termina!\n` +
    `${resourcesLine(m)}\n⭐ Cada acerto vale 🪙 1 moeda e ✨ 1 XP · digitem o nome do país no chat!`;

  try {
    if (buffer) {
      const sent = await ctx.transport.sendImage(session.groupJid, buffer, caption);
      if (sent === false) throw new Error('transporte não conseguiu enviar a bandeira');
    } else {
      // Fallback: nenhum arquivo local pôde ser lido -> usa o emoji da bandeira.
      await say(ctx, `😕 Não consegui carregar a imagem, então vai em emoji:\n\n${emojiFlag(round.entry.code)}\n\n${caption}`);
    }
  } catch (e) {
    log.error(`[${session.groupJid}] falha ao enviar bandeira ${round.entry.code}: ${errMsg(e)}`);
    round.closed = true;
    return finishMatch(ctx, session, 'error');
  }
  if (session.ended || m.round !== round) return; // !parar enquanto a imagem subia

  round.ready = true;
  round.timer = session.setTimeout(() => onRoundTimeout(ctx, session, round), ROUND_MS);
  log.info(`[${session.groupJid}] Bandeira: rodada ${round.id} -> "${round.entry.code}"`);
}

async function onRoundTimeout(ctx, session, round) {
  if (round.closed || session.data.round !== round) return;
  round.closed = true; // trava síncrona
  await finishMatch(ctx, session, 'timeout');
}

/** Encerra a partida (tempo, !parar ou erro), salva o recorde e mostra o resultado final. */
async function finishMatch(ctx, session, reason) {
  if (!session.end()) return; // só uma chamada passa daqui
  const m = session.data;
  const round = m.round;
  if (round) {
    round.closed = true;
    session.clearTimer(round.timer);
  }

  const reveal = round ? `*${answerOf(round.entry)}* ${emojiFlag(round.entry.code)}` : '?';
  const header = {
    timeout: `⏰ *Tempo esgotado!* A resposta era ${reveal}.`,
    stop: `🛑 Partida encerrada por um admin. A resposta era ${reveal}.`,
    error: '😕 Não consegui enviar a bandeira, então a partida foi encerrada.',
  }[reason];
  await say(ctx, header);
  await sleep(PAUSE_MS);

  let result = null;
  try {
    result = ctx.db.saveMatchResult(session.groupJid, 'bandeira', m.solved);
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
  await say(ctx, lines.join('\n').replace(/\n{3,}/g, '\n\n'));
  log.info(`[${session.groupJid}] Bandeira encerrada (${reason}): ${m.solved} rodadas, ${m.totalCoins} moedas`);
}

// ---- Interface do módulo ----
async function start(ctx, session, args = []) {
  const arg = MODE_ALIASES[normalizeText(args[0] ?? '')];
  const modeKey = arg ?? DEFAULT_MODE;
  const mode = MODES[modeKey];
  const modeHint = arg ? '' : `\n_Modos: ${ctx.prefix}bandeira facil | medio | dificil (padrão: médio)_`;

  session.data = {
    mode: modeKey,
    pool: countries.filter((c) => c.difficulty <= mode.level),
    roundSeq: 0,
    solved: 0,
    totalCoins: 0,
    hintsLeft: MAX_HINTS,
    skipsLeft: MAX_SKIPS,
    usedCodes: new Set(),
    scores: new Map(), // userJid -> { user_id, user_name, coins, wins }
    round: null,
  };

  await say(
    ctx,
    `🚩 *ADIVINHE A BANDEIRA — MODO SOBREVIVÊNCIA*\n` +
      `🎚️ Dificuldade: *${mode.label}*${modeHint}\n\n` +
      `As bandeiras não param de vir! A partida só acaba quando *o tempo de uma rodada esgotar* sem ninguém acertar.\n` +
      `💡 *${MAX_HINTS} dicas* (${ctx.prefix}dica) e ⏭️ *${MAX_SKIPS} pulos* (${ctx.prefix}pular) para o grupo todo.\n` +
      `🛑 Só admins podem usar ${ctx.prefix}parar.\n\nPrimeira bandeira a caminho...`,
  );
  if (session.ended) return;
  await sleep(PAUSE_MS);
  await startRound(ctx, session);
}

async function onCommand(ctx, cmd, session) {
  const m = session.data;
  const round = m?.round;
  if (!round) return;
  if (round.closed) return say(ctx, '⏳ Aguarde a próxima bandeira!');
  if (!round.ready) return;

  if (cmd === 'dica') {
    if (round.hintLevel >= MAX_HINT_LEVEL) {
      return say(ctx, 'Esta rodada já tem todas as dicas reveladas — nenhuma dica foi gasta. 😉');
    }
    const usedConsumable = m.hintsLeft <= 0;
    if (usedConsumable && !ctx.db?.consumeItem(ctx.groupJid, ctx.senderJid, 'dica')) {
      return say(ctx, 'Não há mais dicas disponíveis nesta partida nem fichas de dica. 🤐');
    }
    // Consumo síncrono: dois !dica simultâneos não gastam dicas a mais.
    if (!usedConsumable) m.hintsLeft--;
    round.hintLevel++;
    const mask = buildMask(round.entry.name, round.hintLevel >= 2 ? round.revealed : new Set());
    const body =
      round.hintLevel === 1
        ? `💡 *Dica*\n🔤 ${mask}  (${countLetters(round.entry.name)} letras)`
        : `💡 *Dica*\n🔤 ${mask}`;
    return say(ctx, `${body}\n${resourcesLine(m)}${usedConsumable ? '\n🎒 Ficha de dica usada.' : ''}`);
  }

  if (cmd === 'pular') {
    const usedConsumable = m.skipsLeft <= 0;
    if (usedConsumable && !ctx.db?.consumeItem(ctx.groupJid, ctx.senderJid, 'pulo')) {
      return say(ctx, 'Não há mais pulos disponíveis nesta partida nem fichas de pulo. 🚫');
    }
    // Fecha a rodada de forma síncrona: impede acerto/timeout/outro pulo ao mesmo tempo.
    round.closed = true;
    session.clearTimer(round.timer);
    if (!usedConsumable) m.skipsLeft--;
    await say(
      ctx,
      `⏭️ *Rodada pulada!* O país era *${answerOf(round.entry)}* ${emojiFlag(round.entry.code)}.\n${resourcesLine(m)}${usedConsumable ? '\n🎒 Ficha de pulo usada.' : ''}\n⏳ Próxima bandeira em ${Math.round(NEXT_ROUND_DELAY_MS / 1000)}s...`,
    );
    if (session.ended) return;
    scheduleNextRound(ctx, session);
  }
}

async function onMessage(ctx, session) {
  const m = session.data;
  const round = m?.round;
  if (!round?.ready || round.closed || session.ended) return;

  const verdict = judgeGuess(ctx.text, round.entry);
  if (verdict === 'none') return; // erro/conversa: ignora em silêncio

  // ---- Perto: só reage (sem mensagem). O acerto exato nunca passa por cooldown/bloqueio. ----
  if (verdict === 'close') return reactNear(ctx, round);

  // ---- Acerto ---- (síncrono até o primeiro await: round.closed é a trava)
  round.closed = true;
  session.clearTimer(round.timer);

  const coins = COINS_PER_CORRECT;
  const number = jidToNumber(ctx.senderJid);
  const name = ctx.senderName || number;

  m.solved++;
  m.totalCoins += coins;
  const entry = m.scores.get(ctx.senderJid) ?? { user_id: ctx.senderJid, user_name: name, coins: 0, wins: 0 };
  entry.user_name = name;
  entry.coins += coins;
  entry.wins += 1;
  m.scores.set(ctx.senderJid, entry);

  try {
    await ctx.db?.addWin(ctx.groupJid, 'bandeira', ctx.senderJid, name, { coins, xp: coins });
  } catch (e) {
    log.error(`[${ctx.groupJid}] falha ao salvar recompensas: ${errMsg(e)}`); // não impede o jogo
  }

  await ctx.transport.react(ctx.groupJid, ctx.key, EMOJI.correct);
  if (session.ended) return;

  await say(
    ctx,
    `✅ @${number} acertou! Era *${answerOf(round.entry)}* ${emojiFlag(round.entry.code)}.\n🪙 +${coinLabel(coins)} · ✨ +${coins} XP`,
    [ctx.senderJid],
  );
  if (session.ended) return;
  await sleep(PAUSE_MS);
  if (session.ended) return;

  await say(
    ctx,
    `${formatRanking(matchRankingRows(m), '🏆 *Ranking da partida*', null)}\n\n` +
      `🔥 Rodada concluída! Sequência: *${m.solved}*\n${resourcesLine(m)}\n` +
      `⏳ Próxima bandeira em ${Math.round(NEXT_ROUND_DELAY_MS / 1000)}s...`,
  );
  if (session.ended) return;
  scheduleNextRound(ctx, session);
}

/** Chamado pelo router quando um admin usa !parar (a permissão já foi checada). */
async function onStop(ctx, session) {
  await finishMatch(ctx, session, 'stop');
}

export const bandeiraGame = {
  type: 'bandeira',
  mode: 'coop',
  name: 'Adivinhe a Bandeira',
  rankingLabels: ['acerto', 'acertos'],
  supportsRecord: true,
  description: 'Modo sobrevivência: acertem bandeiras até o tempo esgotar!',
  startCommands: ['bandeira', 'flag'],
  commands: ['dica', 'pular'],
  start,
  onCommand,
  onMessage,
  onStop,
};

export default bandeiraGame;
