// Gartic por imagem — MODO SOBREVIVÊNCIA (rodadas infinitas).
//
// Uma partida (= uma GameSession do grupo) contém várias rodadas e só termina quando:
//   • o tempo de uma rodada esgota sem acerto (fim por tempo), ou
//   • um admin usa !parar.
// Recursos compartilhados pelo grupo na partida: 3 dicas e 3 pulos.
//
// Controle de concorrência (tudo síncrono antes do primeiro `await`):
//   • round.closed  -> trava da RODADA: só um acerto / pulo / timeout consegue "fechá-la".
//   • session.end() -> trava da PARTIDA: idempotente; só uma chamada encerra de fato.
// Depende só da interface `transport` (sendText / sendImage / react).
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log, errMsg } from '../../core/logger.js';
import { sleep, jidToNumber, formatRanking, plural } from '../../core/utils.js';
import { classifyGuess, buildMask, pickRevealIndexes, countLetters, slugifyAnswer } from './utils.js';

const ASSETS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../assets/gartic');

// ---- Configuração ----
const SCALE = Number(process.env.GARTIC_TIME_SCALE) || 1; // só para testes rápidos
const ROUND_MS = 60_000 * SCALE; // tempo de cada rodada
const NEXT_ROUND_DELAY_MS = 3_000 * SCALE; // intervalo entre rodadas
const PAUSE_MS = 800 * SCALE; // pausa entre mensagens consecutivas
const MAX_HINTS = 3; // dicas por partida (do grupo todo)
const MAX_SKIPS = 3; // pulos por partida (do grupo todo)
const MAX_HINT_LEVEL = 2; // por rodada: 1 = categoria + máscara, 2 = + 2 letras
const COINS_PER_CORRECT = 1; // 1 moeda por acerto, independente das dicas usadas
const NEAR_COOLDOWN_MS = 3_000; // 1 reação "perto" por jogador a cada 3s
const MAX_NEAR_REACTIONS = 20; // teto de reações "perto" por rodada
const EMOJI = { near: '🔥', correct: '🎉' };

// ---- Banco de palavras ----
let wordsCache = null;
const CATEGORIES = new Set(['objetos', 'comidas', 'animais', 'lugares', 'profissoes', 'transportes']);

export function loadWords() {
  if (wordsCache) return wordsCache;
  const raw = JSON.parse(readFileSync(path.join(ASSETS_DIR, 'palavras.json'), 'utf8'));
  const valid = [];
  let missing = 0;
  for (const [categoria, entries] of Object.entries(raw)) {
    if (!CATEGORIES.has(categoria) || !Array.isArray(entries)) continue;
    for (const word of entries) {
      const resposta = typeof word?.pt === 'string' ? word.pt.trim() : '';
      const slug = slugifyAnswer(resposta);
      if (!resposta || !slug) {
        log.warn(`palavras.json: entrada inválida ignorada (${JSON.stringify(word)?.slice(0, 80)})`);
        continue;
      }
      const imagem = path.join('desenhos', categoria, `${slug}.jpg`);
      if (!existsSync(path.join(ASSETS_DIR, imagem))) {
        missing++;
        continue;
      }
      valid.push({ id: `${categoria}/${slug}`, imagem, resposta, categoria });
    }
  }
  if (missing) log.warn(`${missing} imagem(ns) de palavras.json não existem em assets/gartic/ e foram ignoradas`);
  if (!valid.length) throw new Error('palavras.json não tem nenhuma entrada válida com imagem');
  log.info(`Gartic: ${valid.length} desenhos carregados`);
  return (wordsCache = valid);
}

// Última palavra de cada grupo: evita que a partida nova comece repetindo a última da anterior.
const lastAnswerByGroup = new Map();

/**
 * Sorteia um desenho cuja PALAVRA ainda não saiu NESTA partida (cada palavra pode ter 2–3 desenhos,
 * e repetir a mesma resposta com outro desenho seria fácil demais).
 * Se o banco acabou, reseta o histórico e embaralha.
 */
function pickEntry(match, groupJid) {
  const words = loadWords();
  let pool = words.filter((w) => !match.usedIds.has(w.resposta));
  let reshuffled = false;
  if (!pool.length) {
    match.usedIds.clear();
    reshuffled = true;
    pool = words;
  }
  const lastAnswer = lastAnswerByGroup.get(groupJid);
  const noImmediateRepeat = pool.filter((w) => w.resposta !== lastAnswer);
  if (noImmediateRepeat.length) pool = noImmediateRepeat;

  const entry = pool[Math.floor(Math.random() * pool.length)];
  match.usedIds.add(entry.resposta);
  lastAnswerByGroup.set(groupJid, entry.resposta);
  return { entry, reshuffled };
}

// ---- Helpers de texto ----
const answerOf = (entry) => entry.resposta.toUpperCase();
const coinLabel = (n) => `${n} ${plural(n, 'moeda', 'moedas')}`;
const resourcesLine = (m) => `💡 Dicas: ${m.hintsLeft}/${MAX_HINTS} · ⏭️ Pulos: ${m.skipsLeft}/${MAX_SKIPS}`;
const say = (ctx, text, mentions) => ctx.transport.sendText(ctx.groupJid, text, mentions);

/** Ranking da PARTIDA (só quem acertou nesta partida), ordenado pelas moedas recebidas. */
function matchRankingRows(match) {
  return [...match.scores.values()]
    .sort((a, b) => b.coins - a.coins || b.wins - a.wins || String(a.user_name).localeCompare(String(b.user_name)))
    .slice(0, 10);
}

// ---- Ciclo de rodadas ----
function scheduleNextRound(ctx, session) {
  // Timer da sessão: se alguém usar !parar durante a transição, end() o cancela.
  if (session.ended) return;
  session.setTimeout(() => {
    if (session.ended) return;
    startRound(ctx, session);
  }, NEXT_ROUND_DELAY_MS);
}

function clearRoundTimers(session, round) {
  session.clearTimer(round.timer);
  for (const timer of round.warningTimers) session.clearTimer(timer);
}

function scheduleRoundWarnings(ctx, session, round) {
  for (const seconds of [30, 15]) {
    const warningMs = seconds * 1_000;
    if (ROUND_MS <= warningMs) continue;
    const timer = session.setTimeout(() => {
      if (session.ended || round.closed || session.data.round !== round) return;
      return say(ctx, `⏳ Faltam ${seconds} segundos!`);
    }, ROUND_MS - warningMs);
    round.warningTimers.push(timer);
  }
}

async function startRound(ctx, session) {
  if (session.ended) return;
  const m = session.data;
  const { entry, reshuffled } = pickEntry(m, session.groupJid);

  const round = {
    id: ++m.roundSeq,
    entry,
    ready: false, // vira true quando a imagem foi enviada
    closed: false, // trava: acerto, pulo ou timeout já "fecharam" esta rodada
    hintLevel: 0,
    revealed: new Set(pickRevealIndexes(entry.resposta, MAX_HINT_LEVEL)),
    nearCooldown: new Map(),
    nearCount: 0,
    timer: null,
    warningTimers: [],
  };
  m.round = round;

  if (reshuffled) {
    await say(ctx, '🔄 Vocês já viram todos os desenhos! Embaralhando tudo de novo...');
    if (session.ended || round.closed || m.round !== round) return;
  }

  const caption =
    `🎨 *GARTIC — Rodada ${round.id}* · 🔥 Sequência: *${m.solved}*\n` +
    `⏱️ Vocês têm *${Math.round(ROUND_MS / 1000)} segundos*. Se o tempo acabar, a partida termina!\n` +
    `${resourcesLine(m)}\n⭐ Cada acerto vale 🪙 1 moeda e ✨ 1 XP · digitem a resposta no chat!`;

  // Aceita palpites assim que o envio começa: a mensagem de resposta pode chegar antes
  // de sendImage resolver, embora a imagem já tenha sido publicada no grupo.
  round.ready = true;
  try {
    const sent = await ctx.transport.sendImage(session.groupJid, path.join(ASSETS_DIR, entry.imagem), caption);
    if (sent === false) throw new Error('transporte não conseguiu enviar a imagem');
  } catch (e) {
    log.error(`[${session.groupJid}] falha ao enviar imagem ${entry.imagem}: ${errMsg(e)}`);
    round.closed = true;
    return finishMatch(ctx, session, 'error');
  }
  if (session.ended || round.closed || m.round !== round) return; // !parar/fim enquanto a imagem subia

  round.timer = session.setTimeout(() => onRoundTimeout(ctx, session, round), ROUND_MS);
  scheduleRoundWarnings(ctx, session, round);
  log.info(`[${session.groupJid}] Gartic: rodada ${round.id} -> "${entry.id}"`);
}

async function onRoundTimeout(ctx, session, round) {
  if (session.ended || round.closed || session.data.round !== round) return; // já acertaram/pularam/encerrou
  round.closed = true; // trava síncrona
  await finishMatch(ctx, session, 'timeout');
}

/** Encerra a partida (por tempo, !parar ou erro), salva o recorde e mostra o resultado final. */
async function finishMatch(ctx, session, reason) {
  if (!session.end()) return; // trava da partida: só uma chamada passa daqui
  const m = session.data;
  const round = m.round;
  if (round) {
    // síncrono, antes de qualquer await: palpites/comandos/timers tardios são ignorados
    round.closed = true;
    clearRoundTimers(session, round);
  }

  const header = {
    timeout: `⏰ *Tempo esgotado!* A resposta era *${round ? answerOf(round.entry) : '?'}*.`,
    stop: '🛑 Partida encerrada por um admin.',
    error: '😕 Não consegui enviar o desenho, então a partida foi encerrada.',
  }[reason];
  await say(ctx, header);
  await sleep(PAUSE_MS);

  let result = null;
  try {
    result = ctx.db.saveMatchResult(session.groupJid, 'gartic', m.solved);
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
  log.info(`[${session.groupJid}] partida encerrada (${reason}): ${m.solved} rodadas, ${m.totalCoins} moedas`);
}

// ---- Interface do módulo ----
async function start(ctx, session) {
  session.data = {
    roundSeq: 0, // rodadas sorteadas (inclui puladas)
    solved: 0, // rodadas concluídas com acerto = "sequência"
    totalCoins: 0,
    hintsLeft: MAX_HINTS,
    skipsLeft: MAX_SKIPS,
    usedIds: new Set(), // palavras (respostas) já usadas nesta partida
    scores: new Map(), // ranking da partida: userJid -> { user_id, user_name, coins, wins }
    round: null,
  };

  await say(
    ctx,
    `🎮 *GARTIC — MODO SOBREVIVÊNCIA*\n\n` +
      `Os desenhos não param de vir! A partida só acaba quando *o tempo de uma rodada esgotar* sem ninguém acertar.\n` +
      `💡 *${MAX_HINTS} dicas* (!dica) e ⏭️ *${MAX_SKIPS} pulos* (!pular) para o grupo todo gastar com sabedoria.\n` +
      `🛑 Só admins podem usar !parar.\n\nPrimeiro desenho a caminho...`,
  );
  if (session.ended) return;
  await sleep(PAUSE_MS);
  await startRound(ctx, session);
}

async function onCommand(ctx, cmd, session) {
  if (session.ended) return;
  const m = session.data;
  const round = m.round;
  if (!round) return;
  if (round.closed) return say(ctx, '⏳ Aguarde o próximo desenho!'); // transição entre rodadas
  if (!round.ready) return;

  if (cmd === 'dica') {
    if (round.hintLevel >= MAX_HINT_LEVEL) {
      return say(ctx, 'Esta rodada já tem todas as dicas reveladas — nenhuma dica foi gasta. 😉');
    }
    const usedConsumable = m.hintsLeft <= 0;
    if (usedConsumable && !ctx.db?.consumeItem(ctx.groupJid, ctx.senderJid, 'dica')) {
      return say(ctx, 'Não há mais dicas disponíveis nesta partida nem fichas de dica. 🤐');
    }
    // Consumo síncrono (antes de qualquer await): dois !dica simultâneos não gastam dicas a mais.
    if (!usedConsumable) m.hintsLeft--;
    round.hintLevel++;
    const mask = buildMask(round.entry.resposta, round.hintLevel >= 2 ? round.revealed : new Set());
    const body =
      round.hintLevel === 1
        ? `💡 *Dica* — Categoria: *${round.entry.categoria ?? 'Geral'}*\n🔤 ${mask}  (${countLetters(round.entry.resposta)} letras)`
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
    clearRoundTimers(session, round);
    if (!usedConsumable) m.skipsLeft--;
    await say(
      ctx,
      `⏭️ *Rodada pulada!* A palavra era *${answerOf(round.entry)}*.\n${resourcesLine(m)}${usedConsumable ? '\n🎒 Ficha de pulo usada.' : ''}\n⏳ Próximo desenho em ${Math.round(NEXT_ROUND_DELAY_MS / 1000)}s...`,
    );
    if (session.ended || m.round !== round) return;
    scheduleNextRound(ctx, session);
  }
}

async function onMessage(ctx, session) {
  if (session.ended) return;
  const m = session.data;
  const round = m?.round;
  if (!round?.ready || round.closed) return;

  const verdict = classifyGuess(ctx.text, round.entry.resposta);
  if (verdict === 'none') return;

  // ---- Perto: só reage (sem mensagem), com limites para não virar spam ----
  if (verdict === 'close') {
    const now = Date.now();
    if (round.nearCount >= MAX_NEAR_REACTIONS) return;
    if (now - (round.nearCooldown.get(ctx.senderJid) ?? 0) < NEAR_COOLDOWN_MS) return;
    round.nearCooldown.set(ctx.senderJid, now);
    round.nearCount++;
    await ctx.transport.react(ctx.groupJid, ctx.key, EMOJI.near);
    return;
  }

  // ---- Acerto ----
  // Tudo até o primeiro `await` é síncrono: round.closed funciona como trava. Dois acertos
  // simultâneos só geram uma recompensa e só agendam UMA próxima rodada.
  round.closed = true;
  clearRoundTimers(session, round);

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
    ctx.db.addWin(ctx.groupJid, 'gartic', ctx.senderJid, name, { coins, xp: coins });
  } catch (e) {
    log.error(`[${ctx.groupJid}] falha ao salvar recompensas: ${errMsg(e)}`); // não impede o jogo
  }

  await ctx.transport.react(ctx.groupJid, ctx.key, EMOJI.correct);
  if (session.ended) return; // !parar durante o envio: o fim da partida já cuida da mensagem final

  await say(ctx, `✅ @${number} acertou! A resposta era *${answerOf(round.entry)}*.\n🪙 +${coinLabel(coins)} · ✨ +${coins} XP`, [ctx.senderJid]);
  if (session.ended) return;
  await sleep(PAUSE_MS);
  if (session.ended) return;

  await say(
    ctx,
    `${formatRanking(matchRankingRows(m), '🏆 *Ranking da partida*', null)}\n\n` +
      `🔥 Rodada concluída! Sequência: *${m.solved}*\n${resourcesLine(m)}\n` +
      `⏳ Próximo desenho em ${Math.round(NEXT_ROUND_DELAY_MS / 1000)}s...`,
  );
  if (session.ended) return;
  scheduleNextRound(ctx, session);
}

/** Chamado pelo router quando um admin usa !parar (a permissão já foi checada). */
async function onStop(ctx, session) {
  await finishMatch(ctx, session, 'stop');
}

export const garticGame = {
  type: 'gartic',
  mode: 'coop',
  name: 'Gartic',
  rankingLabels: ['acerto', 'acertos'],
  supportsRecord: true,
  description: 'Modo sobrevivência: acertem desenhos até o tempo esgotar!',
  startCommands: ['gartic'],
  commands: ['gartic', 'dica', 'pular'],
  start,
  onCommand,
  onMessage,
  onStop,
};

export default garticGame;
