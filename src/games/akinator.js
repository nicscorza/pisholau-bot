import { Aki } from 'aki-api';
import { log, errMsg } from '../core/logger.js';
import { formatMention } from '../core/utils.js';

const INACTIVITY_TIMEOUT_MS = 3 * 60 * 1000;
const INACTIVITY_WARNING_MS = INACTIVITY_TIMEOUT_MS - 30 * 1000;
const MAX_QUESTIONS = 80;
const MAX_GUESSES = 5;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const OPTIONS =
  `1️⃣ Sim\n2️⃣ Não\n3️⃣ Não sei\n4️⃣ Provavelmente\n5️⃣ Provavelmente não`;

function normalize(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ');
}

function parseResponse(value, phase) {
  const response = normalize(value);
  if (response === 'desistir') return { type: 'surrender' };
  if (phase === 'guess') {
    if (['1', 'sim'].includes(response)) return { type: 'correct' };
    if (['2', 'nao'].includes(response)) return { type: 'incorrect' };
    return null;
  }
  if (response === 'voltar') return { type: 'back' };
  const answers = new Map([
    ['1', 0], ['sim', 0],
    ['2', 1], ['nao', 1],
    ['3', 2], ['nao sei', 2],
    ['4', 3], ['provavelmente', 3],
    ['5', 4], ['provavelmente nao', 4],
  ]);
  const answer = answers.get(response);
  return answer === undefined ? null : { type: 'answer', answer };
}

function mention(ctx, session, text, image = false) {
  const message = formatMention(session.ownerId, text, 'Jogador');
  return image
    ? ctx.transport.sendImage(ctx.groupJid, image, message.text, message.mentions)
    : ctx.transport.sendText(ctx.groupJid, message.text, message.mentions);
}

function clearInactivityTimers(session, state) {
  if (state.warningTimer) session.clearTimer(state.warningTimer);
  if (state.timeoutTimer) session.clearTimer(state.timeoutTimer);
  state.warningTimer = null;
  state.timeoutTimer = null;
}

function resetInactivityTimers(ctx, session, state) {
  clearInactivityTimers(session, state);
  state.warningTimer = session.setTimeout(
    () => mention(ctx, session, '⏳ Faltam 30 segundos para você responder ao Akinator!'),
    INACTIVITY_WARNING_MS,
  );
  state.timeoutTimer = session.setTimeout(async () => {
    if (state.over || session.ended) return;
    state.over = true;
    clearInactivityTimers(session, state);
    session.end();
    await mention(ctx, session, '⏰ Partida de Akinator encerrada por inatividade.');
  }, INACTIVITY_TIMEOUT_MS);
}

function renderQuestion(state) {
  const questionNumber = state.answersCount + 1;
  const progress = Math.max(0, Math.min(100, Math.round(Number(state.aki.progress) || 0)));
  return (
    `🧞 *Akinator — Pergunta ${questionNumber}/${MAX_QUESTIONS}* (${progress}%)\n\n` +
    `*${state.aki.question}*\n\n${OPTIONS}\n\n` +
    `Responda com o número ou texto da opção. Digite *voltar* para desfazer ou *desistir* para encerrar.`
  );
}

async function fetchCharacterImage(url) {
  if (!url) return null;
  const imageUrl = new URL(url, 'https://pt.akinator.com');
  if (imageUrl.protocol !== 'https:') throw new Error('URL da imagem do personagem não é HTTPS');

  const response = await fetch(imageUrl, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`falha ao baixar imagem do personagem (HTTP ${response.status})`);
  if (!response.headers.get('content-type')?.toLowerCase().startsWith('image/')) {
    throw new Error('resposta da imagem do personagem não é uma imagem');
  }
  const contentLength = Number(response.headers.get('content-length'));
  if (contentLength > MAX_IMAGE_BYTES) throw new Error('imagem do personagem excede o limite de tamanho');
  const image = Buffer.from(await response.arrayBuffer());
  if (image.length > MAX_IMAGE_BYTES) throw new Error('imagem do personagem excede o limite de tamanho');
  return image;
}

async function showGuess(ctx, session, state, guess) {
  state.phase = 'guess';
  state.guess = guess;
  const name = guess.name_proposition || 'Personagem desconhecido';
  const description = guess.description_proposition || 'Sem descrição disponível.';
  const caption =
    `🧞 *Meu palpite é: ${name}*\n\n` +
    `${description}\n\n` +
    `Acertei?\n1️⃣ Sim\n2️⃣ Não`;
  let image = null;
  try {
    image = await fetchCharacterImage(guess.photo);
  } catch (error) {
    log.warn(`[${session.groupJid}] imagem do palpite do Akinator indisponível: ${errMsg(error)}`);
  }
  if (session.ended || state.over) return;
  if (image) {
    try {
      await mention(ctx, session, caption, image);
      return;
    } catch (error) {
      log.warn(`[${session.groupJid}] falha ao enviar imagem do Akinator: ${errMsg(error)}`);
    }
  }
  await mention(ctx, session, caption);
}

async function sendQuestion(ctx, session, state) {
  if (!state.aki.question) throw new Error('A API do Akinator não retornou uma pergunta.');
  state.phase = 'question';
  await mention(ctx, session, renderQuestion(state));
}

function isGuess(result) {
  return Boolean(result?.id_base_proposition || result?.id_proposition);
}

async function endAfterApiError(ctx, session, state, error) {
  if (state?.over || session.ended) {
    log.error(`[${session.groupJid}] falha na API do Akinator: ${errMsg(error)}`);
    return;
  }
  if (state) {
    state.over = true;
    clearInactivityTimers(session, state);
  }
  session.end();
  log.error(`[${session.groupJid}] falha na API do Akinator: ${errMsg(error)}`);
  await mention(
    ctx,
    session,
    '😕 Não consegui me conectar ao Akinator agora. A partida foi encerrada; tente novamente mais tarde.',
  );
}

async function saveWin(ctx, session) {
  try {
    await ctx.db?.addWin(ctx.groupJid, 'akinator', session.ownerId, ctx.senderName || 'Jogador');
  } catch (error) {
    log.error(`[${ctx.groupJid}] falha ao salvar vitória do Akinator: ${errMsg(error)}`);
  }
}

export function createAkinatorGame(AkiConstructor = Aki) {
  return {
    type: 'akinator',
    mode: 'solo',
    name: 'Akinator',
    rankingLabels: ['vitória', 'vitórias'],
    description: 'Pense em um personagem e responda às perguntas do Akinator.',
    startCommands: ['akinator', 'aki'],
    commands: [],

    async start(ctx, session) {
      const state = {
        aki: null,
        phase: 'question',
        guess: null,
        guessesRejected: 0,
        answersCount: 0,
        processing: false,
        over: false,
        warningTimer: null,
        timeoutTimer: null,
      };
      session.data = state;
      try {
        state.aki = new AkiConstructor({ region: 'pt', childMode: true });
        await state.aki.start();
        await mention(
          ctx,
          session,
          `🧞 *Akinator começou!*\nPense em um personagem e responda às perguntas. Só você pode jogar.\n\n${renderQuestion(state)}`,
        );
        resetInactivityTimers(ctx, session, state);
      } catch (error) {
        await endAfterApiError(ctx, session, state, error);
      }
    },

    async onMessage(ctx, session) {
      const state = session.data;
      if (!state || state.over || state.processing || session.ended || ctx.senderJid !== session.ownerId) return;
      const response = parseResponse(ctx.text, state.phase);
      if (!response) return;
      if (response.type === 'back' && state.answersCount === 0) return;

      state.processing = true;
      resetInactivityTimers(ctx, session, state);
      try {
        if (response.type === 'surrender') {
          state.over = true;
          clearInactivityTimers(session, state);
          session.end();
          await mention(ctx, session, '🏳️ Você desistiu. A partida de Akinator foi encerrada.');
          return;
        }

        if (response.type === 'correct') {
          state.over = true;
          clearInactivityTimers(session, state);
          await saveWin(ctx, session);
          session.end();
          await mention(
            ctx,
            session,
            `🎉 *Akinator acertou!*\nO personagem era *${state.guess.name_proposition}*. Vitória registrada!`,
          );
          return;
        }

        if (response.type === 'incorrect') {
          state.guessesRejected++;
          if (state.guessesRejected >= MAX_GUESSES) {
            state.over = true;
            clearInactivityTimers(session, state);
            session.end();
            await mention(
              ctx,
              session,
              `😅 O Akinator atingiu o limite de ${MAX_GUESSES} palpites. Partida encerrada!`,
            );
            return;
          }
          if (state.answersCount >= MAX_QUESTIONS) {
            state.over = true;
            clearInactivityTimers(session, state);
            session.end();
            await mention(
              ctx,
              session,
              `⌛ O Akinator atingiu o limite de ${MAX_QUESTIONS} perguntas sem acertar. Partida encerrada!`,
            );
            return;
          }
          const result = await state.aki.continue();
          if (session.ended || state.over) return;
          if (isGuess(result)) {
            await showGuess(ctx, session, state, result);
          } else {
            await sendQuestion(ctx, session, state);
          }
          return;
        }

        if (response.type === 'back') {
          await state.aki.back();
          if (session.ended || state.over) return;
          state.answersCount--;
          await sendQuestion(ctx, session, state);
          return;
        }

        const result = await state.aki.step(response.answer);
        if (session.ended || state.over) return;
        state.answersCount++;
        if (isGuess(result)) {
          await showGuess(ctx, session, state, result);
        } else if (state.answersCount >= MAX_QUESTIONS) {
          state.over = true;
          clearInactivityTimers(session, state);
          session.end();
          await mention(
            ctx,
            session,
            `⌛ O Akinator atingiu o limite de ${MAX_QUESTIONS} perguntas sem acertar. Partida encerrada!`,
          );
        } else {
          await sendQuestion(ctx, session, state);
        }
      } catch (error) {
        await endAfterApiError(ctx, session, state, error);
      } finally {
        state.processing = false;
      }
    },

    async onStop(ctx, session) {
      const state = session.data;
      if (state) {
        state.over = true;
        clearInactivityTimers(session, state);
      }
      session.end();
      await mention(ctx, session, '🛑 Partida de Akinator encerrada.');
    },
  };
}

export const akinatorGame = createAkinatorGame();
export default akinatorGame;
