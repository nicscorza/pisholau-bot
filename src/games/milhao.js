// Show do Milhao — uma partida por jogador, controlada por quem iniciou.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log, errMsg } from '../core/logger.js';
import { formatMention } from '../core/utils.js';
import { recordSoloGame } from './shared/tips.js';

const DATA_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data/questions.json');
const QUESTIONS = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));

const SCALE = Number(process.env.MILHAO_TIME_SCALE) || 1;
const QUESTION_MS = 45_000 * SCALE;

const PRIZES = [
  1_000, 2_000, 3_000, 4_000, 5_000,
  10_000, 20_000, 30_000, 40_000, 50_000,
  100_000, 200_000, 300_000, 400_000, 500_000, 1_000_000,
];
const DIFFICULTIES = ['easy', 'easy', 'easy', 'easy', 'easy', 'medium', 'medium', 'medium', 'medium', 'medium', 'hard', 'hard', 'hard', 'hard', 'hard', 'hard'];
const MIN_COINS = 20;
const MAX_COINS = 300;
const TOTAL_QUESTIONS = 16;
const coinsForProgress = (correctCount) => {
  const progress = Math.max(0, Math.min(TOTAL_QUESTIONS, Number(correctCount) || 0));
  return Math.round(MIN_COINS + (progress / TOTAL_QUESTIONS) * (MAX_COINS - MIN_COINS));
};
const FICTIONAL_MONEY_NOTE =
  'ℹ️ Os valores em R$ do Show do Milhão são apenas fictícios: eles não entram no saldo real do bot. As moedas 🪙 são a recompensa de verdade.';

const say = (ctx, state, text, quoteCtx = null) => {
  const quoted = quoteCtx?.msg ?? quoteCtx?.raw ?? quoteCtx?.quoted ?? null;
  const message = formatMention(state.startedBy, text, 'Jogador');
  return ctx.transport.sendText(
    ctx.groupJid,
    message.text,
    message.mentions,
    quoted,
  );
};

function normalizeAnswer(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .trim();
}

function shuffle(items) {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function formatPrize(value) {
  return `R$ ${value.toLocaleString('pt-BR')}`;
}

function pickQuestion(difficulty, usedIds) {
  const pool = QUESTIONS.filter((q) => q.difficulty === difficulty && !usedIds.has(q.id));
  if (!pool.length) return null;
  return pool[Math.floor(Math.random() * pool.length)];
}

function buildQuestionList() {
  const usedIds = new Set();
  const selected = [];
  for (const difficulty of DIFFICULTIES) {
    const question = pickQuestion(difficulty, usedIds);
    if (!question) throw new Error(`Perguntas insuficientes para o nivel ${difficulty}`);
    usedIds.add(question.id);
    selected.push(question);
  }
  return selected;
}

function prepareOptions(question) {
  const options = shuffle([question.correct_answer, ...question.incorrect_answers]);
  return {
    ...question,
    options,
    correctIndex: options.indexOf(question.correct_answer),
  };
}

function wrongPrize(state) {
  if (state.index === 0 || state.index === 15) return 0;
  return PRIZES[state.index - 1] / 2;
}

/** Quem para leva o que já garantiu: o prêmio da última pergunta acertada. */
function stopPrize(state) {
  return state.index === 0 ? 0 : PRIZES[state.index - 1];
}

function isMillion(state) {
  return state.index === 15;
}

function renderQuestion(state, header = '') {
  const question = state.question;
  const eliminated = state.eliminated ? [...state.eliminated] : [];
  const visibleLines = question.options
    .map((option, i) => eliminated.includes(i) ? null : `${String.fromCharCode(65 + i)}. ${option}`)
    .filter(Boolean)
    .join('\n');

  const lines = [
    header,
    `💰 *VALENDO ${formatPrize(PRIZES[state.index])}!*`,
    `📚 Categoria: *${question.category}*`,
    '',
    `*${question.question}*`,
    visibleLines,
    '',
    `⏱️ Responda com *A*, *B*, *C*, *D* ou escreva a alternativa`,
    `🛑 Parar: ${formatPrize(stopPrize(state))}  ·  ❌ Errar: ${formatPrize(wrongPrize(state))}`,
    `_${state.index + 1}/16 perguntas_`,
  ];
  if (!isMillion(state)) {
    lines.push(
      `Ajudas: !pular (${state.skipsLeft}/3) · ` +
      `!cartas (${state.cardsUsed ? 0 : 1}/1) · ` +
      `!placas (${state.platesUsed ? 0 : 1}/1) · ` +
      `!universitarios (${state.universitiesUsed ? 0 : 1}/1)`,
    );
  } else {
    lines.push('🔒 Ajudas bloqueadas nesta pergunta do milhão.');
  }
  return lines.join('\n');
}

function scheduleTimer(ctx, session, state, options) {
  session.startTurn(QUESTION_MS, () => timeoutQuestion(ctx, session), options);
}

async function timeoutQuestion(ctx, session) {
  const state = session.data;
  if (!state || state.over || session.ended) return;
  state.over = true;
  const winnings = wrongPrize(state);
  await finish(ctx, session, state, 'timeout', winnings);
}

async function payMilhaoCoins(ctx, state, targetTotal) {
  const current = state.coinsEarned ?? 0;
  const delta = Math.max(0, targetTotal - current);
  if (delta <= 0) return 0;
  try {
    await ctx.db?.addRewards(ctx.groupJid, state.startedBy, { coins: delta, xp: 0 });
    state.coinsEarned = current + delta;
    return delta;
  } catch (e) {
    log.error(`[${ctx.groupJid}] falha ao salvar recompensa do milhão: ${errMsg(e)}`);
    return 0;
  }
}

async function finish(ctx, session, state, reason, winnings, quoteCtx = null) {
  const correct = state.question.correct_answer;
  if (!session.end()) return;

  const totalCoins = coinsForProgress(state.correctCount);
  await payMilhaoCoins(ctx, state, totalCoins);

  if (reason === 'win') {
    try {
      await ctx.db?.addWin(ctx.groupJid, 'milhao', state.startedBy, state.starterName, { coins: 0, xp: 0 });
    } catch (e) {
      log.error(`[${ctx.groupJid}] falha ao salvar vitória do milhao: ${errMsg(e)}`);
    }
  }

  try {
    if (reason === 'stop') {
      await say(ctx, state,
        `🛑 Você decidiu parar!\n\n` +
        `💰 *Valor final conquistado:* ${formatPrize(winnings)}\n` +
        `🪙 *Recompensa em moedas:* ${totalCoins} moedas (pelo progresso)\n\n` +
        FICTIONAL_MONEY_NOTE,
        quoteCtx,
      );
    } else if (reason === 'win') {
      await say(ctx, state,
        `🏆 *VOCÊ ACABOU DE GANHAR O MILHÃO!*\n\n` +
        `💰 *Valor final conquistado:* ${formatPrize(winnings)}\n` +
        `🪙 +${totalCoins} moedas de recompensa pelo progresso máximo!\n\n` +
        FICTIONAL_MONEY_NOTE,
        quoteCtx,
      );
    } else {
      await say(ctx, state,
        `❌ ${reason === 'timeout' ? 'Tempo esgotado!' : 'Resposta errada!'}\n` +
        `✅ A resposta certa era: *${correct}*\n\n` +
        `💰 *Valor final conquistado:* ${formatPrize(winnings)}\n` +
        `🪙 *Recompensa em moedas:* ${totalCoins} moedas (pelo progresso)\n\n` +
        FICTIONAL_MONEY_NOTE,
        quoteCtx,
      );
    }
  } finally {
    await recordSoloGame(ctx, session, 'milhao');
  }
}

async function presentQuestion(ctx, session, state, announce = true) {
  state.eliminated = new Set();
  state.processed = false;
  state.processingHelp = false;
  state.usedHelpThisQuestion = null;
  state.usedHelpsInQuestion = new Set();
  const header = state.replaced ? '⏭️ *Pergunta pulada!*' : '';
  state.replaced = false;
  const version = state.questionVersion;
  const status = await session.deliver(() => say(ctx, state, renderQuestion(state, header)));
  if (state.questionVersion !== version || status === 'deferred') return true;
  if (status === 'failed') {
    if (!session.ended) {
      // Ninguém viu a pergunta: encerra em vez de deixar o tempo correr.
      state.over = true;
      session.stopTurn();
      session.end();
      log.error(`[${ctx.groupJid}] pergunta do milhão não enviada; partida encerrada`);
      if (announce) await say(ctx, state, '😕 Não consegui enviar a pergunta, então a partida foi encerrada.');
    }
    return false;
  }
  if (!session.ended) scheduleTimer(ctx, session, state);
  return true;
}

/** Envia o resultado de uma ajuda; se falhar, devolve a ajuda e reinicia o tempo. */
async function sendHelp(ctx, session, state, text, undo) {
  const version = state.questionVersion;
  const sent = await say(ctx, state, text);
  if (sent !== false || session.ended || state.processed || state.questionVersion !== version) return;
  undo();
  scheduleTimer(ctx, session, state);
}

function starterOnly(ctx, state) {
  return ctx.senderJid === state.startedBy;
}

export const milhaoGame = {
  type: 'milhao',
  mode: 'solo',
  name: 'Show do Milhão',
  rankingLabels: ['vitória', 'vitórias'],
  description: 'Responda 16 perguntas e tente ganhar R$ 1.000.000.',
  startCommands: ['milhao', 'show', 'showdomilhao'],
  commands: ['pular', 'cartas', 'placas', 'universitarios', 'parar'],

  async start(ctx, session) {
    const questions = buildQuestionList();
    const state = {
      startedBy: ctx.senderJid,
      starterName: ctx.senderName || 'Jogador',
      index: 0,
      questions,
      question: prepareOptions(questions[0]),
      usedIds: new Set(questions.map((q) => q.id)),
      skipsLeft: 3,
      cardsUsed: false,
      platesUsed: false,
      universitiesUsed: false,
      eliminated: new Set(),
      helpsAllowed: true,
      processed: false,
      processingHelp: false,
      usedHelpThisQuestion: null,
      usedHelpsInQuestion: new Set(),
      questionVersion: 0,
      over: false,
      replaced: false,
      correctCount: 0,
      coinsEarned: 0,
    };
    session.data = state;
    await say(ctx, state,
      `🎰 *SHOW DO MILHÃO*\n` +
      `👤 Participante: *${state.starterName}*\n` +
      `Responda apenas você; os demais não podem jogar esta partida.\n` +
      `Você tem *45 segundos* por pergunta.\n` +
      `A recompensa em moedas cresce com o progresso: de 🪙 ${MIN_COINS} a ${MAX_COINS} moedas ao parar, errar ou ganhar o milhão.\n` +
      `_Prêmios em R$ são fictícios e não entram no saldo real do bot._`,
    );
    // No início, o router já avisa o erro ao jogador.
    if (!(await presentQuestion(ctx, session, state, false))) {
      throw new Error('transporte não conseguiu enviar a pergunta');
    }
  },

  async onCommand(ctx, cmd, session) {
    const state = session.data;
    if (!state || state.over || session.ended || !starterOnly(ctx, state)) return;

    if (cmd === 'parar') {
      state.processed = true;
      state.over = true;
      session.stopTurn();
      await finish(ctx, session, state, 'stop', stopPrize(state), ctx);
      return;
    }

    if (state.processed || state.processingHelp) return;

    if (isMillion(state) && ['pular', 'cartas', 'placas', 'universitarios'].includes(cmd)) {
      await say(ctx, state, '🚫 As ajudas ficam bloqueadas na pergunta do milhão.');
      return;
    }

    if (cmd === 'pular') {
      if (state.usedHelpsInQuestion.has('pular')) {
        await say(ctx, state, '🚫 O pulo já foi usado nesta pergunta.');
        return;
      }
      const difficulty = DIFFICULTIES[state.index];
      const replacement = pickQuestion(difficulty, state.usedIds);
      if (!replacement) {
        await say(ctx, state, '😕 Não há outra pergunta disponível deste nível.');
        return;
      }
      const usedConsumable = state.skipsLeft <= 0;
      if (usedConsumable && !ctx.db?.consumeItem(ctx.groupJid, ctx.senderJid, 'pulo')) {
        await say(ctx, state, '🚫 Você já usou os 3 pulos desta partida e não tem fichas de pulo.');
        return;
      }
      state.processingHelp = true;
      state.usedHelpThisQuestion = 'pular';
      state.usedHelpsInQuestion.add('pular');
      state.processed = true;
      session.stopTurn();
      if (!usedConsumable) state.skipsLeft--;
      state.usedIds.add(replacement.id);
      state.question = prepareOptions(replacement);
      state.replaced = true;
      state.questionVersion++;
      state.processed = false;
      if (!(await presentQuestion(ctx, session, state)) && usedConsumable) {
        ctx.db.refundItem(ctx.groupJid, ctx.senderJid, 'pulo');
      }
      return;
    }

    if (cmd === 'cartas') {
      if (state.cardsUsed) {
        await say(ctx, state, '🚫 A ajuda das cartas já foi usada.');
        return;
      }
      if (state.usedHelpsInQuestion.has('cartas')) {
        await say(ctx, state, '🚫 Esta ajuda já foi usada nesta pergunta.');
        return;
      }
      state.processingHelp = true;
      state.usedHelpThisQuestion = 'cartas';
      state.usedHelpsInQuestion.add('cartas');
      state.cardsUsed = true;
      const cards = ['Rei', 'Ás', '2', '3'];
      const card = cards[Math.floor(Math.random() * cards.length)];
      const eliminateCount = card === 'Rei' ? 0 : card === 'Ás' ? 1 : card === '2' ? 2 : 3;
      const wrongIndexes = state.question.options
        .map((_, i) => i)
        .filter((i) => i !== state.question.correctIndex);
      state.eliminated = new Set(shuffle(wrongIndexes).slice(0, eliminateCount));
      await sendHelp(ctx, session, state,
        `🃏 *Cartas:* saiu *${card}*! Eliminadas: *${eliminateCount}* alternativa${eliminateCount === 1 ? '' : 's'} errada${eliminateCount === 1 ? '' : 's'}.\n\n` +
        renderQuestion(state),
        () => {
          state.cardsUsed = false;
          state.eliminated = new Set();
          state.usedHelpsInQuestion.delete('cartas');
        },
      );
      state.processingHelp = false;
      return;
    }

    if (cmd === 'placas') {
      if (state.platesUsed) {
        await say(ctx, state, '🚫 A ajuda das placas já foi usada.');
        return;
      }
      if (state.usedHelpsInQuestion.has('placas')) {
        await say(ctx, state, '🚫 Esta ajuda já foi usada nesta pergunta.');
        return;
      }
      state.processingHelp = true;
      state.usedHelpThisQuestion = 'placas';
      state.usedHelpsInQuestion.add('placas');
      state.platesUsed = true;
      const difficulty = DIFFICULTIES[state.index];
      const correctChance = difficulty === 'easy'
        ? 70 + Math.floor(Math.random() * 16)
        : difficulty === 'medium'
          ? 50 + Math.floor(Math.random() * 21)
          : 35 + Math.floor(Math.random() * 21);
      const remaining = 100 - correctChance;
      const weights = shuffle([1, 1, 1]);
      const weightSum = weights.reduce((a, b) => a + b, 0);
      const wrongIndexes = [0, 1, 2, 3].filter((i) => i !== state.question.correctIndex);
      const votes = Array(4).fill(0);
      votes[state.question.correctIndex] = correctChance;
      let allocated = 0;
      wrongIndexes.forEach((i, n) => {
        const amount = n === wrongIndexes.length - 1
          ? remaining - allocated
          : Math.floor((weights[n] / weightSum) * remaining);
        votes[i] = amount;
        allocated += amount;
      });
      const lines = votes.map((value, i) =>
        state.eliminated.has(i) ? null : `${String.fromCharCode(65 + i)}: ${value}%`,
      ).filter(Boolean).join(' · ');
      await sendHelp(ctx, session, state, `🗣️ *Placas da plateia:* ${lines}`, () => {
        state.platesUsed = false;
        state.usedHelpsInQuestion.delete('placas');
      });
      state.processingHelp = false;
      return;
    }

    if (cmd === 'universitarios') {
      if (state.universitiesUsed) {
        await say(ctx, state, '🚫 A ajuda dos universitários já foi usada.');
        return;
      }
      if (state.usedHelpsInQuestion.has('universitarios')) {
        await say(ctx, state, '🚫 Esta ajuda já foi usada nesta pergunta.');
        return;
      }
      state.processingHelp = true;
      state.usedHelpThisQuestion = 'universitarios';
      state.usedHelpsInQuestion.add('universitarios');
      state.universitiesUsed = true;
      const difficulty = DIFFICULTIES[state.index];
      const probability = difficulty === 'easy' ? 0.80 : difficulty === 'medium' ? 0.65 : 0.45;
      const available = [0, 1, 2, 3].filter((i) => !state.eliminated.has(i));
      const wrongAvailable = available.filter((i) => i !== state.question.correctIndex);
      const usedWrongGuesses = new Set();
      const guesses = [1, 2, 3].map(() => {
        if (Math.random() < probability && available.includes(state.question.correctIndex)) {
          return state.question.correctIndex;
        }
        let wrongChoices = wrongAvailable.filter((i) => !usedWrongGuesses.has(i));
        if (!wrongChoices.length) wrongChoices = wrongAvailable;
        if (!wrongChoices.length) return state.question.correctIndex;
        const guess = shuffle(wrongChoices)[0];
        usedWrongGuesses.add(guess);
        return guess;
      });
      const lines = guesses.map((guess, i) =>
        `${i + 1}º universitário: *${String.fromCharCode(65 + guess)}*`,
      ).join('\n');
      await sendHelp(ctx, session, state, `🎓 *Universitários:* \n${lines}`, () => {
        state.universitiesUsed = false;
        state.usedHelpsInQuestion.delete('universitarios');
      });
      state.processingHelp = false;
    }
  },

  /** Retomada após queda: reenvia a mesma pergunta (mantendo eliminadas e ajudas). */
  async resume(ctx, session) {
    const state = session.data;
    if (!state?.question || state.over || state.processed) return; // em transição: o próprio fluxo apresenta a próxima
    if (state.processingHelp) return session.deferResume();
    const version = state.questionVersion;
    const status = await session.deliver(() => say(ctx, state, renderQuestion(state, '🔁 *Mesma pergunta:*')));
    if (status !== 'sent') return status;
    if (!state.over && !state.processed && state.questionVersion === version) {
      scheduleTimer(ctx, session, state, { keepOpenedAt: true });
    }
  },

  async onMessage(ctx, session) {
    const state = session.data;
    if (!state || state.over || state.processed || state.processingHelp || session.ended || !starterOnly(ctx, state)) return;

    const raw = String(ctx.text ?? '').trim();
    let index = -1;
    const letter = raw.toUpperCase();
    if (/^[ABCD]$/.test(letter)) {
      index = letter.charCodeAt(0) - 65;
    } else {
      const normalizedRaw = normalizeAnswer(raw);
      if (!normalizedRaw) return;
      // Texto exato primeiro: a normalização confunde, por exemplo, "-1" com "1".
      index = state.question.options.findIndex((option) => option.trim().toLowerCase() === raw.toLowerCase());
      if (index < 0) {
        index = state.question.options.findIndex((option, i) =>
          !state.eliminated.has(i) && normalizeAnswer(option) === normalizedRaw,
        );
      }
    }
    if (index < 0) return;
    if (state.eliminated.has(index)) {
      await say(ctx, state, '🚫 Essa alternativa foi eliminada pelas cartas.');
      return;
    }

    state.processed = true;
    session.stopTurn();
    if (index === state.question.correctIndex) {
      state.correctCount = (state.correctCount ?? 0) + 1;
      const targetCoins = coinsForProgress(state.correctCount);
      const coins = await payMilhaoCoins(ctx, state, targetCoins);

      if (state.index === 15) {
        state.over = true;
        await finish(ctx, session, state, 'win', PRIZES[15], ctx);
      } else {
        const guaranteedPrize = PRIZES[state.index];
        // Avança já: um !parar durante a pausa paga o valor que acabou de ser garantido.
        state.index++;
        state.question = prepareOptions(state.questions[state.index]);
        state.replaced = false;
        state.helpsAllowed = true;
        state.eliminated = new Set();
        state.questionVersion++;
        await say(
          ctx,
          state,
          `✅ *CERTA RESPOSTA!* Você garantiu *${formatPrize(guaranteedPrize)}* e ganhou 🪙 +${coins} ${coins === 1 ? 'moeda' : 'moedas'} (total acumulado: ${state.coinsEarned})!\n` +
          `_Lembrete: os valores em R$ são fictícios; só as moedas 🪙 entram no seu saldo._`,
          ctx,
        );
        if (session.ended) return;
        await new Promise((resolve) => setTimeout(resolve, Math.max(300, 1_000 * SCALE)));
        if (session.ended) return;
        await presentQuestion(ctx, session, state);
      }
    } else {
      state.over = true;
      await finish(ctx, session, state, 'wrong', wrongPrize(state), ctx);
    }
  },

  async onStop(ctx, session) {
    const state = session.data;
    if (!state || state.over || session.ended) return;
    state.over = true;
    session.stopTurn();
    await finish(ctx, session, state, 'stop', stopPrize(state), ctx);
  },
};

export default milhaoGame;
