// Termo — estilo Wordle em português. Todo o grupo compartilha as 6 tentativas.
import { termoWords } from './termoWords.js';
import { log, errMsg } from '../core/logger.js';

const MAX_TRIES = 6;
const INACTIVITY_TIMEOUT_MS = 3 * 60 * 1000;
const INACTIVITY_WARNING_MS = INACTIVITY_TIMEOUT_MS - 30 * 1000;
const GREEN = '🟩';
const YELLOW = '🟨';
const BLACK = '⬛';

/** Remove acentos, passa para minúsculas e tira espaços das pontas. */
const normalize = (s) =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();

// Entradas { norm, display } — `norm` para comparar, `display` (acentuada) para mostrar.
const WORDS = [...new Map(termoWords.map((w) => [normalize(w), { norm: normalize(w), display: w }])).values()].filter(
  (w) => /^[a-z]{5}$/.test(w.norm),
);

// Cada letra seguida do seu emoji: P⬛ O⬛ D⬛ A🟨 M⬛
const withMarks = (word, marks) =>
  word
    .toUpperCase()
    .split('')
    .map((c, i) => `${c}${marks[i]}`)
    .join(' ');

/** Avalia um palpite tratando letras repetidas: 1º passe = 🟩, 2º passe = 🟨 conforme a contagem restante. */
function evaluate(guess, secret) {
  const result = Array(5).fill(BLACK);
  const remaining = {};
  for (let i = 0; i < 5; i++) {
    if (guess[i] === secret[i]) result[i] = GREEN;
    else remaining[secret[i]] = (remaining[secret[i]] ?? 0) + 1;
  }
  for (let i = 0; i < 5; i++) {
    if (result[i] === GREEN) continue;
    if (remaining[guess[i]] > 0) {
      result[i] = YELLOW;
      remaining[guess[i]]--;
    }
  }
  return result;
}

const states = new WeakMap(); // session -> estado do jogo

function render(state, header = '') {
  const rows = state.history.map((h) => withMarks(h.word, h.marks));
  const pattern = state.pattern.map((c) => c.toUpperCase()).join(' ');
  const discarded = [...state.discarded].sort().map((c) => c.toUpperCase()).join(' ') || '—';
  const found = [...state.found].sort().map((c) => c.toUpperCase()).join(' ') || '—';
  return (
    (header ? `${header}\n\n` : '') +
    `${rows.join('\n')}\n\n` +
    `🧩 Descobertas: ${pattern}\n` +
    `📝 Tentativas restantes: ${MAX_TRIES - state.history.length}/${MAX_TRIES}\n` +
    `✅ Na palavra: ${found}\n` +
    `🚫 Descartadas: ${discarded}`
  );
}

async function say(ctx, text) {
  return ctx.transport.sendText(ctx.groupJid, text);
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
    () => say(ctx, '⏳ Faltam 30 segundos para você enviar seu próximo palpite no Termo!'),
    INACTIVITY_WARNING_MS,
  );
  state.timeoutTimer = session.setTimeout(async () => {
    if (state.over || session.ended) return;
    state.over = true;
    clearInactivityTimers(session, state);
    session.end();
    await say(
      ctx,
      `⏰ Partida de Termo encerrada por inatividade.\n\n💡 A palavra era *${state.secret.display.toUpperCase()}*`,
    );
  }, INACTIVITY_TIMEOUT_MS);
}

export const termoGame = {
  type: 'termo',
  mode: 'solo',
  name: 'Termo',
  rankingLabels: ['vitória', 'vitórias'],
  description: 'Adivinhe a palavra de 5 letras em 6 tentativas',
  startCommands: ['termo'],
  commands: ['chute', 't'],

  async start(ctx, session) {
    const secret = WORDS[Math.floor(Math.random() * WORDS.length)];
    states.set(session, {
      secret,
      history: [],
      guessed: new Set(),
      found: new Set(),
      discarded: new Set(),
      pattern: Array(5).fill('_'),
      processing: false,
      over: false,
      warningTimer: null,
      timeoutTimer: null,
    });
    await say(
      ctx,
      `🟩 *TERMO* 🟨\n\n` +
        `Descubra a palavra de *5 letras* em *${MAX_TRIES} tentativas*. Só quem iniciou a partida pode jogar.\n` +
        `Envie sua palavra diretamente no chat ou use *${ctx.prefix ?? '!'}chute <palavra>*.\n\n` +
        `🧩 Palavra: _ _ _ _ _\n📝 Tentativas restantes: ${MAX_TRIES}/${MAX_TRIES}\n\n` +
        `${GREEN} letra certa no lugar certo\n${YELLOW} letra existe, mas em outro lugar\n${BLACK} letra não existe (ou já usada)\n\n` +
        `Use *${ctx.prefix ?? '!'}parar* para encerrar (admins).`,
    );
    resetInactivityTimers(ctx, session, states.get(session));
  },

  // !chute <palavra> / !t <palavra>
  async onCommand(ctx, cmd, session, args = []) {
    if (cmd !== 'chute' && cmd !== 't') return;
    const state = states.get(session);
    if (!state || state.over) return;
    const p = ctx.prefix ?? '!';
    if (!args[0]) return say(ctx, `Use *${p}${cmd} <palavra>* com uma palavra de 5 letras.`);
    if (!/^[a-z]{5}$/.test(normalize(args[0]))) return say(ctx, '✏️ Mande uma palavra com exatamente *5 letras*.');
    await processGuess(ctx, session, args[0]);
  },

  // Mensagens comuns do jogador só valem quando contêm uma palavra válida de 5 letras.
  async onMessage(ctx, session) {
    if (ctx.senderJid !== session.ownerId) return;
    const raw = String(ctx.text ?? '').trim();
    if (!raw || raw.startsWith('!') || (ctx.prefix && raw.startsWith(ctx.prefix))) return;
    if (!/^[a-z]{5}$/.test(normalize(raw))) return;
    await processGuess(ctx, session, raw);
  },

  async onStop(ctx, session) {
    const state = states.get(session);
    if (state) {
      state.over = true;
      clearInactivityTimers(session, state);
    }
    session.end();
    const reveal = state ? `\n\n💡 A palavra era *${state.secret.display.toUpperCase()}*` : '';
    await say(ctx, `🛑 Partida de Termo encerrada.${reveal}`);
  },
};

async function processGuess(ctx, session, raw) {
  {
    const state = states.get(session);
    if (!state || state.over || state.processing) return;

    const guess = normalize(raw);
    if (!/^[a-z]{5}$/.test(guess)) return; // só palavras com exatamente 5 letras

    state.processing = true;
    try {
      if (state.guessed.has(guess)) {
        await say(ctx, `🔁 *${guess.toUpperCase()}* já foi tentada. Mande outra!`);
        return;
      }
      resetInactivityTimers(ctx, session, state);
      state.guessed.add(guess);

      const marks = evaluate(guess, state.secret.norm);
      state.history.push({ word: guess, marks });
      for (let i = 0; i < 5; i++) {
        if (marks[i] === BLACK) {
          if (!state.secret.norm.includes(guess[i])) state.discarded.add(guess[i]);
        } else {
          state.found.add(guess[i]);
          if (marks[i] === GREEN) state.pattern[i] = guess[i];
        }
      }
      // letra marcada ⬛ por excesso mas presente na palavra não é "descartada"
      for (const c of state.found) state.discarded.delete(c);

      const tries = state.history.length;
      const secretName = state.secret.display.toUpperCase();

      if (guess === state.secret.norm) {
        state.over = true;
        clearInactivityTimers(session, state);
        const points = MAX_TRIES + 1 - tries; // 1ª = 6 pts ... 6ª = 1 pt
        try {
          await ctx.db?.addWin(ctx.groupJid, 'termo', ctx.senderJid, ctx.senderName);
        } catch (e) {
          log.error(`[${ctx.groupJid}] falha ao salvar vitória do termo: ${errMsg(e)}`);
        }
        session.end();
        await say(
          ctx,
          render(state, '🎉 *ACERTOU!*') +
            `\n\n🏆 A palavra era *${secretName}*\n` +
            `⭐ ${ctx.senderName ?? 'Jogador'} ganhou *${points}* ponto${points > 1 ? 's' : ''} (${tries}/${MAX_TRIES}).`,
        );
        return;
      }

      if (tries >= MAX_TRIES) {
        state.over = true;
        clearInactivityTimers(session, state);
        session.end();
        await say(ctx, render(state, '😕 *Fim das tentativas!*') + `\n\n💡 A palavra era *${secretName}*`);
        return;
      }

      await say(ctx, render(state));
    } catch (e) {
      log.error(`[${ctx.groupJid}] erro no termo: ${errMsg(e)}`);
    } finally {
      state.processing = false;
    }
  }
}

export default termoGame;
