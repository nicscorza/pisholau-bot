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
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { matchRankingRows, registerCorrect, sendFinalSummary } from '../shared/survival.js';
import { recordGroupRound } from '../shared/tips.js';
import { log, errMsg } from '../../core/logger.js';
import { sleep, formatRanking, plural } from '../../core/utils.js';
import { classifyGuess, buildMask, pickRevealIndexes, countLetters, slugifyAnswer } from './utils.js';

const ASSETS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../assets/gartic');
const REPORTS_PATH = path.resolve(
  process.env.GARTIC_REPORTS_PATH ||
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../gartic_reports.json'),
);

// ---- Configuração ----
const SCALE = Number(process.env.GARTIC_TIME_SCALE) || 1; // só para testes rápidos
const ROUND_MS = 60_000 * SCALE; // tempo de cada rodada
const NEXT_ROUND_DELAY_MS = 3_000 * SCALE; // intervalo entre rodadas
const PAUSE_MS = 800 * SCALE; // pausa entre mensagens consecutivas
const MAX_HINTS = 3; // dicas por partida (do grupo todo)
const MAX_SKIPS = 3; // pulos por partida (do grupo todo)
const MAX_HINT_LEVEL = 1; // por rodada: 1 dica = categoria + máscara + 2 letras reveladas
const HINT_REVEAL_LETTERS = 2; // letras reveladas pela única dica da rodada
const COMMAND_UNLOCK_MS = 30_000 * SCALE; // !dica e !pular liberam 30s após o início da rodada
const RESUME_BONUS_MS = 15_000 * SCALE; // queda/reconexão: +15s ao tempo restante
const COINS_PER_CORRECT = 15; // 15 moedas por acerto, independente das dicas usadas
const NEAR_COOLDOWN_MS = 3_000; // 1 reação "perto" por jogador a cada 3s
const MAX_NEAR_REACTIONS = 20; // teto de reações "perto" por rodada
const EMOJI = { near: '🔥', correct: '🎉' };
const GARTIC_IMAGE_SIZE = 1024; // upscale mantendo proporção para ficar nítido no celular
const GARTIC_IMAGE_QUALITY = 90;
const MAX_UPSCALED_IMAGES = 64;
const upscaledImageCache = new Map();
const activeGarticRound = new Map();
const lastGarticRound = new Map();
const garticMessageMap = new Map();
const MAX_GARTIC_MESSAGES_PER_CHAT = 50;
let reportWrites = Promise.resolve();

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

function rememberClosedRound(chatId, round) {
  if (activeGarticRound.get(chatId) === round) activeGarticRound.delete(chatId);
  lastGarticRound.set(chatId, round);
}

function rememberGarticMessage(chatId, messageId, entry, round = null) {
  if (!messageId) return;
  let messages = garticMessageMap.get(chatId);
  if (!messages) garticMessageMap.set(chatId, (messages = new Map()));
  messages.delete(messageId);
  messages.set(messageId, {
    slug: entry.id.split('/').at(-1),
    categoria: entry.categoria,
    palavra: entry.resposta,
    arquivo: entry.imagem,
    round,
  });
  if (messages.size > MAX_GARTIC_MESSAGES_PER_CHAT) {
    messages.delete(messages.keys().next().value);
  }
}

async function appendReport(report) {
  const write = reportWrites.then(async () => {
    let reports;
    try {
      reports = JSON.parse(await readFile(REPORTS_PATH, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      reports = [];
    }
    if (!Array.isArray(reports)) throw new TypeError('gartic_reports.json precisa conter uma lista JSON');
    reports.push(report);
    await mkdir(path.dirname(REPORTS_PATH), { recursive: true });
    const temporaryPath = `${REPORTS_PATH}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(reports, null, 2)}\n`);
    await rename(temporaryPath, REPORTS_PATH);
  });
  reportWrites = write.catch(() => {});
  await write;
}

// ---- Ciclo de rodadas ----
function scheduleNextRound(ctx, session) {
  // Timer da sessão: se alguém usar !parar durante a transição, end() o cancela.
  if (session.ended) return;
  session.setTimeout(() => {
    if (session.ended) return;
    return startRound(ctx, session); // erros caem no try/catch da sessão
  }, NEXT_ROUND_DELAY_MS);
}

function armRound(ctx, session, round, options = {}) {
  const durationMs = options.durationMs ?? ROUND_MS;
  const warnings = [30, 15].map((seconds) => ({
    atMs: durationMs > seconds * 1_000 ? durationMs - seconds * 1_000 : 0,
    fn: () => {
      if (session.ended || round.closed || session.data.round !== round) return;
      if (seconds === 30) {
        const prefix = ctx.prefix ?? '!';
        return say(
          ctx,
          `⏳ Faltam 30 segundos!\n` +
            `💡 *!dica* e ⏭️ *!pular* já estão liberados!\n` +
            `${resourcesLine(session.data)} (na partida)\n` +
            `🎒 Fichas extras são individuais — dá para comprar dicas e pulos na loja (*${prefix}loja*).`,
        );
      }
      return say(ctx, `⏳ Faltam ${seconds} segundos!`);
    },
  }));
  session.startTurn(durationMs, () => onRoundTimeout(ctx, session, round), {
    keepOpenedAt: Boolean(options.keepOpenedAt),
    warnings,
  });
  round.startedAt = session.openedAt ?? round.startedAt ?? Date.now();
}

/**
 * Prepara o buffer do desenho em resolução maior, só no momento do envio.
 * Mantém a proporção (fit: inside) e guarda em cache para retomadas/reenvios.
 */
export async function prepareGarticImage(entry) {
  const imagePath = path.isAbsolute(entry.imagem)
    ? entry.imagem
    : path.join(ASSETS_DIR, entry.imagem);
  const cacheKey = entry.id ?? entry.imagem ?? imagePath;
  if (upscaledImageCache.has(cacheKey)) {
    const cached = upscaledImageCache.get(cacheKey);
    upscaledImageCache.delete(cacheKey);
    upscaledImageCache.set(cacheKey, cached);
    return cached;
  }
  try {
    const original = await readFile(imagePath);
    const upscaled = await sharp(original)
      .resize({
        width: GARTIC_IMAGE_SIZE,
        height: GARTIC_IMAGE_SIZE,
        fit: 'inside',
        withoutEnlargement: false,
        kernel: 'lanczos3',
      })
      .jpeg({ quality: GARTIC_IMAGE_QUALITY })
      .toBuffer();
    upscaledImageCache.set(cacheKey, upscaled);
    if (upscaledImageCache.size > MAX_UPSCALED_IMAGES) {
      upscaledImageCache.delete(upscaledImageCache.keys().next().value);
    }
    return upscaled;
  } catch (error) {
    log.warn(`Gartic: não foi possível ampliar ${entry.imagem} (${errMsg(error)}); enviando original.`);
    return imagePath;
  }
}

/** Envia a imagem sem legenda e o texto da rodada em uma mensagem separada. */
async function sendRound(ctx, session, round) {
  const m = session.data;
  if (session.ended || round.closed) return false;
  const image = await prepareGarticImage(round.entry);
  const key = await ctx.transport.sendImageAndGetKey(
    session.groupJid,
    image,
    '',
  );
  if (key === false) return false;
  if (key?.id) rememberGarticMessage(session.groupJid, key.id, round.entry, round);
  if (session.ended || round.closed) return key || true;
  const text =
    `🎨 *GARTIC — Rodada ${round.id}* | 🔥 ${m.solved}\n` +
    `⏱️ ${Math.round(ROUND_MS / 1000)}s · 💡 Dicas: ${m.hintsLeft}/${MAX_HINTS} · ⏭️ Pulos: ${m.skipsLeft}/${MAX_SKIPS}\n` +
    `🪙 +15 moedas por acerto — digite a resposta!\n\n` +
    `⚠️ _Desenho/resposta sem sentido? Depois que a rodada acabar, responda esta imagem com *!reportar*_`;
  if ((await say(ctx, text)) === false) return false;
  return key || true;
}

/** Retomada após queda: reenvia o desenho da rodada aberta e soma só +15s ao tempo restante. */
async function resume(ctx, session) {
  const round = session.data?.round;
  if (!round?.ready || round.closed) return; // entre rodadas: a próxima já está agendada
  const remainingMs = Number.isFinite(session.turn?.remainingMs)
    ? session.turn.remainingMs
    : ROUND_MS;
  const status = await session.deliver(() => sendRound(ctx, session, round));
  if (status !== 'sent') return status;
  if (session.ended || round.closed || session.data.round !== round) return;
  armRound(ctx, session, round, {
    keepOpenedAt: true,
    durationMs: remainingMs + RESUME_BONUS_MS,
  });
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
    startedAt: null,
    revealed: new Set(pickRevealIndexes(entry.resposta, HINT_REVEAL_LETTERS)),
    nearCooldown: new Map(),
    nearCount: 0,
  };
  m.round = round;

  if (reshuffled) {
    await say(ctx, '🔄 Vocês já viram todos os desenhos! Embaralhando tudo de novo...');
    if (session.ended || round.closed || m.round !== round) return;
  }

  // Aceita palpites assim que o envio começa: a mensagem de resposta pode chegar antes
  // de sendImage resolver, embora a imagem já tenha sido publicada no grupo.
  round.ready = true;
  activeGarticRound.set(session.groupJid, round);
  const status = await session.deliver(() => sendRound(ctx, session, round));
  if (status === 'deferred') return; // queda no envio: resume() reenvia
  if (status === 'failed') {
    log.error(`[${session.groupJid}] falha ao enviar imagem ${entry.imagem}`);
    round.closed = true;
    if (activeGarticRound.get(session.groupJid) === round) activeGarticRound.delete(session.groupJid);
    return finishMatch(ctx, session, 'error');
  }
  if (session.ended || round.closed || m.round !== round) return; // !parar/fim enquanto a imagem subia

  armRound(ctx, session, round);
  if (session.ended || round.closed || m.round !== round) return;
  await recordGroupRound(ctx, 'gartic');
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
    session.stopTurn();
    if (activeGarticRound.get(session.groupJid) === round) activeGarticRound.delete(session.groupJid);
    if (reason !== 'error') rememberClosedRound(session.groupJid, round);
  }

  const header = {
    timeout: `⏰ *Tempo esgotado!* A resposta era *${round ? answerOf(round.entry) : '?'}*.`,
    stop: '🛑 Partida encerrada por um admin.',
    error: '😕 Não consegui enviar o desenho, então a partida foi encerrada.',
  }[reason];
  await say(ctx, header);
  await sendFinalSummary(ctx, session, 'gartic', PAUSE_MS);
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

async function onCommand(ctx, cmd, session, args = []) {
  if (cmd === 'reportar') {
    const messageId = ctx.quotedKey?.id;
    if (!messageId) {
      return say(ctx, '⚠️ Responda diretamente à imagem do desenho que deseja reportar com *!reportar [motivo]*.');
    }
    const desenho = garticMessageMap.get(ctx.groupJid)?.get(messageId);
    if (!desenho) {
      return say(ctx, '⚠️ Não foi possível identificar essa imagem (talvez seja de antes do bot reiniciar). Responda a uma imagem recente do Gartic com *!reportar [motivo]*.');
    }
    if (desenho.round && !desenho.round.closed) {
      return say(ctx, '⏳ O report só pode ser enviado depois que a rodada acabar. Tente novamente quando o tempo esgotar ou alguém acertar.');
    }
    const report = {
      data: new Date().toISOString(),
      chatId: ctx.groupJid,
      user: ctx.senderJid,
      arquivo: desenho.arquivo,
      palavra: desenho.palavra,
      motivo: args.join(' ').trim() || 'sem motivo informado',
    };
    try {
      await appendReport(report);
    } catch (error) {
      log.error(`[${ctx.groupJid}] falha ao salvar report do Gartic: ${errMsg(error)}`);
      return say(ctx, '⚠️ Não consegui salvar o report agora. Tente novamente mais tarde.');
    }
    log.info(`[${ctx.groupJid}] report Gartic salvo: ${report.palavra} (${report.arquivo}) — ${report.motivo}`);
    return say(ctx, '✅ Report registrado para revisão! Valeu pelo aviso.');
  }
  if (!session || session.ended) return;
  const m = session.data;
  const round = m.round;
  if (!round) return;
  if (round.closed) return say(ctx, '⏳ Aguarde o próximo desenho!'); // transição entre rodadas
  if (!round.ready) return;

  if (cmd === 'dica' || cmd === 'pular') {
    const roundStartedAt = session.openedAt ?? round.startedAt ?? Date.now();
    if (Date.now() - roundStartedAt < COMMAND_UNLOCK_MS) {
      return say(ctx, `⏳ Calma! *!${cmd}* só libera depois de 30 segundos do início da rodada.`);
    }
  }

  if (cmd === 'dica') {
    if (round.hintLevel >= MAX_HINT_LEVEL) {
      return say(ctx, 'Esta rodada já teve sua dica — nenhuma dica foi gasta. 😉');
    }
    const usedConsumable = m.hintsLeft <= 0;
    if (usedConsumable && !ctx.db?.consumeItem(ctx.groupJid, ctx.senderJid, 'dica')) {
      return say(ctx, 'Não há mais dicas disponíveis nesta partida nem fichas de dica. 🤐');
    }
    // Consumo síncrono (antes de qualquer await): dois !dica simultâneos não gastam dicas a mais.
    if (!usedConsumable) m.hintsLeft--;
    round.hintLevel++;
    const mask = buildMask(round.entry.resposta, round.revealed);
    const body =
      `💡 *Dica* — Categoria: *${round.entry.categoria ?? 'Geral'}*\n` +
      `🔤 ${mask} (${countLetters(round.entry.resposta)} letras)`;
    return say(ctx, `${body}\n${resourcesLine(m)}${usedConsumable ? '\n🎒 Ficha de dica usada.' : ''}`);
  }

  if (cmd === 'pular') {
    const usedConsumable = m.skipsLeft <= 0;
    if (usedConsumable && !ctx.db?.consumeItem(ctx.groupJid, ctx.senderJid, 'pulo')) {
      return say(ctx, 'Não há mais pulos disponíveis nesta partida nem fichas de pulo. 🚫');
    }
    // Fecha a rodada de forma síncrona: impede acerto/timeout/outro pulo ao mesmo tempo.
    round.closed = true;
    rememberClosedRound(ctx.groupJid, round);
    session.stopTurn();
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
  rememberClosedRound(ctx.groupJid, round);
  session.stopTurn();

  const coins = COINS_PER_CORRECT;
  const { number, name } = registerCorrect(m, ctx, coins);

  try {
    ctx.db.addWin(ctx.groupJid, 'gartic', ctx.senderJid, name, { coins, xp: 0 });
  } catch (e) {
    log.error(`[${ctx.groupJid}] falha ao salvar recompensas: ${errMsg(e)}`); // não impede o jogo
  }

  await ctx.transport.react(ctx.groupJid, ctx.key, EMOJI.correct);
  if (session.ended) return; // !parar durante o envio: o fim da partida já cuida da mensagem final

  await say(ctx, `✅ @${number} acertou! A resposta era *${answerOf(round.entry)}*.\n🪙 +${coinLabel(coins)}`, [ctx.senderJid]);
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
  commands: ['gartic', 'dica', 'pular', 'reportar'],
  commandsWithoutSession: ['reportar'],
  start,
  onCommand,
  onMessage,
  onStop,
  resume,
};

export default garticGame;
