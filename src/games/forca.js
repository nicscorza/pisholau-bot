// Jogo da Forca para grupos e PV no Pisholau com imagens ilustrativas.
// Compatível com o contrato do router.js: { type, name, description, startCommands, commands, start, onCommand, onMessage, onStop }

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log, errMsg } from '../core/logger.js';
import { formatMention } from '../core/utils.js';
import {
  clearInactivityTimers,
  resetInactivityTimers as startInactivityTimers,
} from './shared/inactivity.js';
import { recordSoloGame } from './shared/tips.js';

const GAME_DIR = path.dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = path.resolve(GAME_DIR, '../../assets/forca');
const WORDS = JSON.parse(
  fs.readFileSync(path.resolve(GAME_DIR, '../../data/forca-palavras.json'), 'utf8'),
);
const imageCache = new Map(); // nome (sem extensão) -> Buffer

/** Lê a imagem do disco só na 1ª vez; depois devolve o Buffer em cache. */
function getImage(name) {
  let buf = imageCache.get(name);
  if (!buf) {
    buf = fs.readFileSync(path.join(ASSETS_DIR, `${name}.jpg`));
    imageCache.set(name, buf);
  }
  return buf;
}

const MAX_ERRORS = 6;

function normalize(str) {
  return str
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function pickRandomWord() {
  return WORDS[Math.floor(Math.random() * WORDS.length)];
}

function maskWord(word, guessedLetters) {
  return [...word]
    .map((ch) => {
      if (ch === ' ' || ch === '-') return ch;
      return guessedLetters.has(normalize(ch)) ? ch.toUpperCase() : '_';
    })
    .join(' ');
}

function isWordSolved(word, guessedLetters) {
  return [...word].every((ch) => ch === ' ' || ch === '-' || guessedLetters.has(normalize(ch)));
}

function buildCaption(state, header = '') {
  const masked = maskWord(state.word, state.guessedLetters);
  const wrong = state.wrongLetters.size
    ? [...state.wrongLetters].map((l) => l.toUpperCase()).join(', ')
    : 'nenhuma';

  const lines = [];
  if (header) lines.push(header, '');
  lines.push(
    `📌 *Categoria:* ${state.category}`,
    `🔤 *Palavra:* ${masked}`,
    `❌ *Erros (${state.wrongLetters.size}/${MAX_ERRORS}):* ${wrong}`,
  );
  return lines.join('\n');
}

function getStageImagePath(errors) {
  const stage = Math.min(Math.max(0, errors), MAX_ERRORS);
  return getImage(`stage_${stage}`);
}

function playerLabel(ctx) {
  return ctx.senderName || 'Jogador';
}

function sayOwner(ctx, session, text, label = 'Jogador') {
  const message = formatMention(session.ownerId, text, label);
  return ctx.transport.sendText(ctx.groupJid, message.text, message.mentions);
}

async function sendImage(ctx, ...args) {
  const sent = await ctx.transport.sendImage(ctx.groupJid, ...args);
  if (sent === false) throw new Error('transporte não conseguiu enviar a imagem');
}

function ownerCaption(session, caption, label = 'Jogador') {
  return formatMention(session.ownerId, caption, label);
}

async function saveWin(ctx, name) {
  try {
    await ctx.db?.addWin(ctx.groupJid, 'forca', ctx.senderJid, name, { coins: 10, xp: 10 });
  } catch (e) {
    log.error(`[${ctx.groupJid}] falha ao salvar vitória da forca: ${errMsg(e)}`);
  }
}

const MAX_PENDING_PLAYS = 10;

/** Executa as jogadas em ordem, para não descartar as que chegam durante um upload. */
function enqueue(state, play) {
  if ((state.pending ?? 0) >= MAX_PENDING_PLAYS) return Promise.resolve();
  state.pending = (state.pending ?? 0) + 1;
  const run = (state.queue ?? Promise.resolve()).then(play).finally(() => {
    state.pending--;
  });
  state.queue = run.catch(() => {}); // o erro chega a quem chamou, sem travar a fila
  return run;
}

function resetInactivityTimers(ctx, session, state, keepOpenedAt = false) {
  startInactivityTimers(session, state, {
    keepOpenedAt,
    onWarning: () => sayOwner(ctx, session, '⏳ Faltam 30 segundos para você enviar seu próximo palpite na Forca!'),
    onTimeout: async () => {
      try {
        await sayOwner(
          ctx,
          session,
          `⏰ Partida de Forca encerrada por inatividade. A palavra era *${state.word.toUpperCase()}*.`,
        );
      } finally {
        await recordSoloGame(ctx, session);
      }
    },
  });
}

export const forcaGame = {
  type: 'forca',
  mode: 'solo',
  name: 'Forca',
  rankingLabels: ['vitória', 'vitórias'],
  description: 'Adivinhe a palavra letra por letra com imagens do boneco.',
  startCommands: ['forca'],
  commands: ['dica'],

  async start(ctx, session) {
    const picked = pickRandomWord();
    session.state = {
      word: picked.word,
      normalizedWord: normalize(picked.word),
      category: picked.category,
      guessedLetters: new Set(),
      wrongLetters: new Set(),
      hintUsed: false,
      over: false,
    };

    const caption =
      buildCaption(session.state, '🎮 *Jogo da Forca iniciado!*') +
      `\n\nSó quem iniciou a partida pode jogar. Envie *1 letra* para tentar. Você pode mandar a palavra inteira a qualquer momento, mas ela só será considerada um chute se acertar a palavra.\n` +
      `⏳ Você tem até *3 minutos por palpite*.`;

    const message = ownerCaption(session, caption);
    const status = await session.deliver(
      () => ctx.transport.sendImage(ctx.groupJid, getImage('stage_0'), message.text, message.mentions),
    );
    if (status === 'failed') throw new Error('transporte não conseguiu enviar a imagem');
    resetInactivityTimers(ctx, session, session.state); // sem conexão, fica pausado
  },

  /** Retomada após queda: reenvia o boneco e a palavra e renova o tempo. */
  async resume(ctx, session) {
    const state = session.state;
    if (!state || state.over) return;
    if ((state.pending ?? 0) >= MAX_PENDING_PLAYS) return session.deferResume();
    return enqueue(state, async () => {
      if (state.over || session.ended) return;
      const message = ownerCaption(session, buildCaption(state, '🔁 *Forca — de onde paramos:*'));
      const status = await session.deliver(() => ctx.transport.sendImage(
        ctx.groupJid, getStageImagePath(state.wrongLetters.size), message.text, message.mentions,
      ));
      if (status !== 'sent') return status;
      if (!state.over) resetInactivityTimers(ctx, session, state, true);
    });
  },

  async onCommand(ctx, cmd, session) {
    const state = session.state;
    if (!state || state.over || cmd !== 'dica') return;
    return enqueue(state, () => this.playHint(ctx, session));
  },

  async playHint(ctx, session) {
    const state = session.state;
    if (state.over || session.ended) return;
    {
      const hidden = [...new Set([...state.normalizedWord])].filter(
        (ch) => /[a-z]/.test(ch) && !state.guessedLetters.has(ch),
      );
      if (!hidden.length) return;
      const usedConsumable = state.hintUsed;
      if (usedConsumable && !ctx.db?.consumeItem(ctx.groupJid, ctx.senderJid, 'dica')) {
        return ctx.transport.sendText(ctx.groupJid, '⚠️ A dica grátis já foi usada e você não tem fichas de dica.');
      }

      const reveal = hidden[Math.floor(Math.random() * hidden.length)];
      state.guessedLetters.add(reveal);
      state.hintUsed = true;

      try {
        if (isWordSolved(state.word, state.guessedLetters)) {
          state.over = true;
          clearInactivityTimers(session, state);
          const caption = ownerCaption(session, buildCaption(state, `🎉 ${usedConsumable ? 'Ficha de dica' : 'Dica'} revelou a letra *${reveal.toUpperCase()}* e completou a palavra!`));
          await sendImage(
            ctx,
            getImage('win'),
            caption.text,
            caption.mentions,
          );
          await saveWin(ctx, playerLabel(ctx));
          session.end();
          await recordSoloGame(ctx, session);
          return;
        }

        const caption = ownerCaption(session, buildCaption(state, `💡 *${usedConsumable ? 'Ficha de dica' : 'Dica'}:* a palavra tem a letra *${reveal.toUpperCase()}*!`), 'Jogador');
        await sendImage(
          ctx,
          getStageImagePath(state.wrongLetters.size),
          caption.text,
          caption.mentions,
        );
      } catch (err) {
        state.guessedLetters.delete(reveal);
        if (usedConsumable) ctx.db.refundItem(ctx.groupJid, ctx.senderJid, 'dica');
        state.hintUsed = usedConsumable;
        if (state.over && !session.ended) {
          state.over = false;
          resetInactivityTimers(ctx, session, state);
        }
        throw err;
      }
      return;
    }
  },

  async onMessage(ctx, session) {
    const state = session.state;
    if (!state || state.over || ctx.senderJid !== session.ownerId) return;

    const raw = (ctx.text ?? '').trim();
    const norm = normalize(raw);
    if (!norm) return;

    if (/^[a-z]$/.test(norm)) {
      return this.handleGuess(ctx, session, norm, false);
    }

    if (/^[a-z]+$/.test(norm) && norm.length > 1) {
      return this.handleGuess(ctx, session, raw, true);
    }
  },

  async handleGuess(ctx, session, rawInput, isFullWord) {
    const state = session.state;
    if (!state || state.over) return;
    return enqueue(state, () => this.playGuess(ctx, session, rawInput, isFullWord));
  },

  async playGuess(ctx, session, rawInput, isFullWord) {
    const state = session.state;
    if (state.over || session.ended) return;
    {
      const input = normalize(rawInput);
      const name = playerLabel(ctx);

      if (!isFullWord) {
        if (state.guessedLetters.has(input) || state.wrongLetters.has(input)) {
          await ctx.transport.sendText(
            ctx.groupJid,
            `⚠️ A letra *${input.toUpperCase()}* já foi tentada!`,
          );
          return;
        }

        resetInactivityTimers(ctx, session, state);
        if (state.normalizedWord.includes(input)) {
          state.guessedLetters.add(input);
          try {
            if (isWordSolved(state.word, state.guessedLetters)) {
              state.over = true;
              clearInactivityTimers(session, state);
              const caption = ownerCaption(session, buildCaption(state, `🎉 *${name}* acertou a palavra *${state.word.toUpperCase()}*!\n🪙 +10 moedas · ✨ +10 XP`));
              await sendImage(
                ctx,
                getImage('win'),
                caption.text,
                caption.mentions,
              );
              await saveWin(ctx, name);
              session.end();
              await recordSoloGame(ctx, session);
              return;
            }

            const caption = ownerCaption(session, buildCaption(state, `✅ *${name}* acertou a letra *${input.toUpperCase()}*!`), 'Jogador');
            await sendImage(
              ctx,
              getStageImagePath(state.wrongLetters.size),
              caption.text,
              caption.mentions,
            );
          } catch (err) {
            state.guessedLetters.delete(input);
            if (!session.ended) {
              state.over = false;
              resetInactivityTimers(ctx, session, state);
            }
            throw err;
          }
        } else {
          state.wrongLetters.add(input);
          try {
            if (state.wrongLetters.size >= MAX_ERRORS) {
              state.over = true;
              clearInactivityTimers(session, state);
              const caption = ownerCaption(session, buildCaption(state, `💀 *Fim de jogo!* A palavra era *${state.word.toUpperCase()}*.`));
              await sendImage(
                ctx,
                getImage('stage_6'),
                caption.text,
                caption.mentions,
              );
              session.end();
              await recordSoloGame(ctx, session);
              return;
            }

            const caption = ownerCaption(session, buildCaption(state, `❌ *${name}* errou — não tem a letra *${input.toUpperCase()}*.`), 'Jogador');
            await sendImage(
              ctx,
              getStageImagePath(state.wrongLetters.size),
              caption.text,
              caption.mentions,
            );
          } catch (err) {
            state.wrongLetters.delete(input);
            if (!session.ended) {
              state.over = false;
              resetInactivityTimers(ctx, session, state);
            }
            throw err;
          }
        }
      } else {
        // Palavra errada é ignorada e não reinicia o tempo de inatividade.
        if (input === state.normalizedWord) {
          const prevGuessed = new Set(state.guessedLetters);
          for (const ch of state.normalizedWord) {
            if (/[a-z]/.test(ch)) state.guessedLetters.add(ch);
          }
          state.over = true;
          clearInactivityTimers(session, state);
          try {
            const caption = ownerCaption(session, buildCaption(state, `🎉 *${name}* acertou a palavra inteira: *${state.word.toUpperCase()}*!\n🪙 +10 moedas · ✨ +10 XP`));
            await sendImage(
              ctx,
              getImage('win'),
              caption.text,
              caption.mentions,
            );
            await saveWin(ctx, name);
            session.end();
            await recordSoloGame(ctx, session);
            return;
          } catch (err) {
            state.guessedLetters = prevGuessed;
            if (!session.ended) {
              state.over = false;
              resetInactivityTimers(ctx, session, state);
            }
            throw err;
          }
        }
      }
    }
  },

  async onStop(ctx, session) {
    if (session.state) {
      session.state.over = true;
      clearInactivityTimers(session, session.state);
    }
    const word = session.state?.word?.toUpperCase() ?? '?';
    session.end();
    try {
      await sayOwner(ctx, session, `🛑 Partida de Forca encerrada! A palavra era *${word}*.`);
    } finally {
      await recordSoloGame(ctx, session);
    }
  },
};
