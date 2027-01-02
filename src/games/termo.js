// Termo — estilo Wordle em português. Todo o grupo compartilha as 6 tentativas.
import { createRequire } from 'node:module';
import { log, errMsg } from '../core/logger.js';
import { formatMention } from '../core/utils.js';
import {
  clearInactivityTimers,
  resetInactivityTimers as startInactivityTimers,
} from './shared/inactivity.js';
import { recordSoloGame } from './shared/tips.js';

const require = createRequire(import.meta.url);
const termoValidasData = require('../../data/termo-validas.json');
const termoRespostas = require('../../data/termo-respostas.json');
const MAX_TRIES = 6;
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

const validWords = new Set(termoValidasData);

export const chooseSecret = (random = Math.random) =>
  termoRespostas[Math.floor(random() * termoRespostas.length)];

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

function sayOwner(ctx, session, text, label = 'Jogador') {
  const message = formatMention(session.ownerId, text, label);
  return ctx.transport.sendText(ctx.groupJid, message.text, message.mentions);
}

function resetInactivityTimers(ctx, session, state, keepOpenedAt = false) {
  startInactivityTimers(session, state, {
    keepOpenedAt,
    onWarning: () => sayOwner(ctx, session, '⏳ Faltam 30 segundos para você enviar seu próximo palpite no Termo!'),
    onTimeout: async () => {
      try {
        await sayOwner(
          ctx,
          session,
          `⏰ Partida de Termo encerrada por inatividade.\n\n💡 A palavra era *${state.secret.display.toUpperCase()}*`,
        );
      } finally {
        await recordSoloGame(ctx, session, 'termo');
      }
    },
  });
}

export const termoGame = {
  type: 'termo',
  mode: 'solo',
  name: 'Termo',
  rankingLabels: ['vitória', 'vitórias'],
  description: 'Adivinhe a palavra de 5 letras em 6 tentativas',
  startCommands: ['termo'],
  commands: [],

  async start(ctx, session) {
    const word = chooseSecret();
    session.data = { starterName: String(ctx.senderName ?? '').trim() || 'Jogador' };
    states.set(session, {
      secret: { norm: word, display: word },
      history: [],
      guessed: new Set(),
      found: new Set(),
      discarded: new Set(),
      pattern: Array(5).fill('_'),
      processing: false,
      over: false,
    });
    const status = await session.deliver(() => sayOwner(
      ctx,
      session,
      `🟩 *TERMO* 🟨\n\n` +
        `Descubra a palavra de *5 letras* em *${MAX_TRIES} tentativas*. Só quem iniciou a partida pode jogar.\n` +
        `Envie uma palavra válida de 5 letras em português diretamente no chat; outras mensagens serão ignoradas.\n\n` +
        `🧩 Palavra: _ _ _ _ _\n📝 Tentativas restantes: ${MAX_TRIES}/${MAX_TRIES}\n\n` +
        `${GREEN} letra certa no lugar certo\n${YELLOW} letra existe, mas em outro lugar\n${BLACK} letra não existe (ou já usada)\n\n` +
        `Use *${ctx.prefix ?? '!'}parar* para encerrar (admins).`,
    ));
    // O router encerra a sessão e avisa o erro.
    if (status === 'failed') throw new Error('transporte não conseguiu enviar a abertura do Termo');
    resetInactivityTimers(ctx, session, states.get(session));
  },

  /** Retomada após queda: reenvia o tabuleiro e renova o tempo. */
  async resume(ctx, session) {
    const state = states.get(session);
    if (!state || state.over) return;
    if (state.processing) return session.deferResume();
    const board = state.history.length
      ? render(state, '🔁 *Termo — de onde paramos:*')
      : `🔁 *Termo*\n\n🧩 Palavra: _ _ _ _ _\n📝 Tentativas restantes: ${MAX_TRIES}/${MAX_TRIES}`;
    const status = await session.deliver(() => sayOwner(ctx, session, board));
    if (status !== 'sent') return status;
    if (!state.over) resetInactivityTimers(ctx, session, state, true);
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
    try {
      await sayOwner(ctx, session, `🛑 Partida de Termo encerrada.${reveal}`);
    } finally {
      await recordSoloGame(ctx, session, 'termo');
    }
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
      if (!validWords.has(guess)) {
        await say(ctx, `❌ *${raw.toUpperCase()}* não é uma palavra válida em português. Nenhuma tentativa foi consumida.`);
        return;
      }
      if (state.guessed.has(guess)) {
        await say(ctx, `🔁 *${guess.toUpperCase()}* já foi tentada. Mande outra!`);
        return;
      }
      resetInactivityTimers(ctx, session, state);
      state.guessed.add(guess);
      const before = {
        found: new Set(state.found),
        discarded: new Set(state.discarded),
        pattern: [...state.pattern],
      };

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
        const coins = 75 + Math.floor(Math.random() * 26);
        try {
          await ctx.db?.addWin(ctx.groupJid, 'termo', ctx.senderJid, ctx.senderName, { coins, xp: 0 });
        } catch (e) {
          log.error(`[${ctx.groupJid}] falha ao salvar vitória do termo: ${errMsg(e)}`);
        }
        session.end();
        try {
          await sayOwner(
            ctx,
            session,
            render(state, '🎉 *ACERTOU!*') +
              `\n\n🏆 A palavra era *${secretName}*\n` +
              `🪙 +${coins} moedas (${tries}/${MAX_TRIES}).`,
          );
        } finally {
          await recordSoloGame(ctx, session, 'termo');
        }
        return;
      }

      if (tries >= MAX_TRIES) {
        state.over = true;
        clearInactivityTimers(session, state);
        session.end();
        try {
          await sayOwner(ctx, session, render(state, '😕 *Fim das tentativas!*') + `\n\n💡 A palavra era *${secretName}*`);
        } finally {
          await recordSoloGame(ctx, session, 'termo');
        }
        return;
      }

      const sent = await sayOwner(ctx, session, render(state), 'Jogador');
      if (sent === false && !session.ended) {
        // O jogador não viu o resultado: devolve a tentativa e reinicia o tempo.
        state.history.pop();
        state.guessed.delete(guess);
        Object.assign(state, before);
        resetInactivityTimers(ctx, session, state);
      }
    } catch (e) {
      log.error(`[${ctx.groupJid}] erro no termo: ${errMsg(e)}`);
    } finally {
      state.processing = false;
    }
  }
}

export default termoGame;
