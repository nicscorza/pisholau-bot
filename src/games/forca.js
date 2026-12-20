// Jogo da Forca para grupos e PV no Pisholau com imagens ilustrativas.
// Compatível com o contrato do router.js: { type, name, description, startCommands, commands, start, onCommand, onMessage, onStop }

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORDS } from './forcaWords.js'; // ou mantenha o array direto no arquivo se preferir!
import { log, errMsg } from '../core/logger.js';

const ASSETS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../assets/forca');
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

async function saveWin(ctx, name) {
  try {
    await ctx.db?.addWin(ctx.groupJid, 'forca', ctx.senderJid, name);
  } catch (e) {
    log.error(`[${ctx.groupJid}] falha ao salvar vitória da forca: ${errMsg(e)}`);
  }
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
      processing: false,
      hintUsed: false,
    };

    const caption =
      buildCaption(session.state, '🎮 *Jogo da Forca iniciado!*') +
      `\n\nSó quem iniciou a partida pode jogar. Envie *1 letra* para tentar, ou digite a *palavra inteira* para arriscar.`;

    await ctx.transport.sendImage(ctx.groupJid, getImage('stage_0'), caption);
  },

  async onCommand(ctx, cmd, session, args) {
    const state = session.state;
    if (!state || state.processing) return;

    if (cmd === 'dica') {
      if (state.hintUsed) {
        return ctx.transport.sendText(ctx.groupJid, '⚠️ A dica desta rodada já foi usada!');
      }
      const hidden = [...new Set([...state.normalizedWord])].filter(
        (ch) => /[a-z]/.test(ch) && !state.guessedLetters.has(ch),
      );
      if (!hidden.length) return;

      const reveal = hidden[Math.floor(Math.random() * hidden.length)];
      state.guessedLetters.add(reveal);
      state.hintUsed = true;

      try {
        if (isWordSolved(state.word, state.guessedLetters)) {
          await ctx.transport.sendImage(
            ctx.groupJid,
            getImage('win'),
            buildCaption(state, `🎉 Dica revelou a letra *${reveal.toUpperCase()}* e completou a palavra!`),
          );
          await saveWin(ctx, playerLabel(ctx));
          session.end();
          return;
        }

        await ctx.transport.sendImage(
          ctx.groupJid,
          getStageImagePath(state.wrongLetters.size),
          buildCaption(state, `💡 *Dica:* a palavra tem a letra *${reveal.toUpperCase()}*!`),
        );
      } catch (err) {
        state.guessedLetters.delete(reveal);
        state.hintUsed = false;
        throw err;
      }
      return;
    }
  },

  async onMessage(ctx, session) {
    const state = session.state;
    if (!state || state.processing) return;

    const raw = (ctx.text ?? '').trim();
    const norm = normalize(raw);
    if (!norm) return;

    if (/^[a-z]$/.test(norm)) {
      return this.handleGuess(ctx, session, norm, false);
    }

    if (norm === state.normalizedWord) {
      return this.handleGuess(ctx, session, raw, true);
    }
  },

  async handleGuess(ctx, session, rawInput, isFullWord) {
    const state = session.state;
    if (!state || state.processing) return;

    state.processing = true;
    try {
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

        if (state.normalizedWord.includes(input)) {
          state.guessedLetters.add(input);
          try {
            if (isWordSolved(state.word, state.guessedLetters)) {
              await ctx.transport.sendImage(
                ctx.groupJid,
                getImage('win'),
                buildCaption(state, `🎉 *${name}* acertou a palavra *${state.word.toUpperCase()}*! (+10 pts)`),
              );
              await saveWin(ctx, name);
              session.end();
              return;
            }

            await ctx.transport.sendImage(
              ctx.groupJid,
              getStageImagePath(state.wrongLetters.size),
              buildCaption(state, `✅ *${name}* acertou a letra *${input.toUpperCase()}*!`),
            );
          } catch (err) {
            state.guessedLetters.delete(input);
            throw err;
          }
        } else {
          state.wrongLetters.add(input);
          try {
            if (state.wrongLetters.size >= MAX_ERRORS) {
              await ctx.transport.sendImage(
                ctx.groupJid,
                getImage('stage_6'),
                buildCaption(state, `💀 *Fim de jogo!* A palavra era *${state.word.toUpperCase()}*.`),
              );
              session.end();
              return;
            }

            await ctx.transport.sendImage(
              ctx.groupJid,
              getStageImagePath(state.wrongLetters.size),
              buildCaption(state, `❌ *${name}* errou — não tem a letra *${input.toUpperCase()}*.`),
            );
          } catch (err) {
            state.wrongLetters.delete(input);
            throw err;
          }
        }
      } else {
        if (input === state.normalizedWord) {
          const prevGuessed = new Set(state.guessedLetters);
          for (const ch of state.normalizedWord) {
            if (/[a-z]/.test(ch)) state.guessedLetters.add(ch);
          }
          try {
            await ctx.transport.sendImage(
              ctx.groupJid,
              getImage('win'),
              buildCaption(state, `🎉 *${name}* acertou a palavra inteira: *${state.word.toUpperCase()}*! (+15 pts)`),
            );
            await saveWin(ctx, name);
            session.end();
            return;
          } catch (err) {
            state.guessedLetters = prevGuessed;
            throw err;
          }
        }
      }
    } finally {
      state.processing = false;
    }
  },

  async onStop(ctx, session) {
    const word = session.state?.word?.toUpperCase() ?? '?';
    session.end();
    await ctx.transport.sendText(ctx.groupJid, `🛑 Partida de Forca encerrada! A palavra era *${word}*.`);
  },
};
