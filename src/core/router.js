// Router: interpreta comandos e despacha para o jogo certo.
// Não conhece Baileys — recebe um `ctx` já montado pela camada de conexão (ou pelo mock):
//   { transport, groupJid, senderJid, senderName, text, key, isGroup }
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { log, errMsg } from './logger.js';
import {
  formatMention,
  formatRanking,
  formatRecord,
  getLevelProgress,
  getLevelTitle,
  jidToNumber,
  plural,
} from './utils.js';
import { CARD_THEMES, generateProfileCard } from '../utils/profileCard.js';
import { shopItems } from '../data/shopItems.js';
import { OWNER_JID } from '../config.js';
import { hasVipAccess } from '../db/database.js';
import { createSticker, renameSticker } from '../utils/sticker.js';
import { generateReply } from '../services/ai.js';
import { createAutoResponder } from '../services/autoResponses.js';
import {
  claimPrivateIntroduction,
  completePrivateIntroduction,
  getRecentChatMessages,
  rememberChatMessage,
  releasePrivateIntroduction,
} from '../services/aiContext.js';

const senderIds = (ctx) => [ctx.senderJid, ...(ctx.senderAltJids ?? [])];
const bioGraphemeSegmenter = new Intl.Segmenter('pt-BR', { granularity: 'grapheme' });
const isOwner = (ctx) => Boolean(OWNER_JID) && senderIds(ctx).includes(OWNER_JID);
const isVip = (ctx, db) => senderIds(ctx).some((id) => hasVipAccess(db, id));
const normalizeThemeName = (value) => String(value ?? '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .replace(/[^a-z0-9]/g, '');
const resolveThemeId = (value) => {
  const normalized = normalizeThemeName(value);
  if (normalized === 'default' || normalized === 'padrao') return 'padrao';
  const namedTheme = shopItems.find(({ name, type }) =>
    type === 'theme' && normalizeThemeName(name) === normalized);
  return namedTheme?.id ??
    Object.keys(CARD_THEMES).find((themeId) => normalizeThemeName(themeId) === normalized);
};
const DEFAULT_THEME_ID = 'padrao';
const THEME_PRICE = 100;
const hasThemeAccess = (ctx, db, themeId, userId = ctx.senderJid) => {
  if (!Object.hasOwn(CARD_THEMES, themeId)) return false;
  if (themeId === DEFAULT_THEME_ID || db.hasUserItem(ctx.groupJid, userId, themeId)) return true;
  return userId === ctx.senderJid ? isVip(ctx, db) : hasVipAccess(db, userId);
};
const LEGACY_BACKGROUND_NAMES = new Map([
  ['noite-neon', 'Noite Neon'],
  ['oceano', 'Oceano'],
  ['cyber-roxo', 'Cyber Roxo'],
  ['dourado-dark', 'Dourado Dark'],
]);

const ASSETS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../assets');
const DEFAULT_AVATAR = path.join(ASSETS_DIR, 'default-avatar.png');
const BACKGROUNDS_DIR = path.join(ASSETS_DIR, 'backgrounds');
const MAX_BACKGROUND_SIZE = 1800; // o card desenha o fundo em 900x260
const PENDING_AI_MENTIONS_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../data/pending-ai-mentions.json',
);
const PENDING_AI_MENTION_MAX_AGE_MS = 30 * 60 * 1_000;
const MAX_RECOVERED_AI_MENTIONS = 5;
const AI_REPLY_LINE_DELAY_MS = 500;

export function createRouter({
  games,
  gameManager,
  db,
  prefix = '!',
  cooldownMs = 2000,
  pendingAiMentionsPath = PENDING_AI_MENTIONS_PATH,
  autoResponsesPath,
}) {
  const autoResponder = createAutoResponder({ configPath: autoResponsesPath });
  const byType = new Map(games.map((g) => [g.type, g]));
  const normalizeGameKey = (value) =>
    String(value ?? '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');
  const gameIdentifiers = (game) => [
    game.type,
    game.name,
    ...game.startCommands,
    ...(game.type === 'bandeira' ? ['bandeiras'] : []),
  ];
  const gameKeys = new Map();
  for (const game of games) {
    for (const key of gameIdentifiers(game)) {
      gameKeys.set(normalizeGameKey(key), game);
    }
  }
  const recordGames = games.filter((game) => game.supportsRecord);
  const recordGameKeys = new Map();
  for (const game of recordGames) {
    for (const key of gameIdentifiers(game)) {
      recordGameKeys.set(normalizeGameKey(key), game);
    }
  }
  const startCommands = new Map(); // comandos que iniciam partida -> jogo
  const gameCommands = new Map(); // comandos usados durante a partida -> lista de jogos (vários jogos podem compartilhar !dica, !pular...)
  for (const g of games) {
    g.startCommands.forEach((c) => startCommands.set(c, g));
    g.commands.forEach((c) => gameCommands.set(c, [...(gameCommands.get(c) ?? []), g]));
  }

  // Anti-flood de comandos: 1 comando a cada `cooldownMs` por usuário/grupo.
  const lastCommandAt = new Map();
  function rateLimited(ctx) {
    const now = Date.now();
    const key = `${ctx.groupJid}|${ctx.senderJid}`;
    if (now - (lastCommandAt.get(key) ?? 0) < cooldownMs) return true;
    lastCommandAt.set(key, now);
    if (lastCommandAt.size > 5000) {
      for (const [k, t] of lastCommandAt) if (now - t > 60_000) lastCommandAt.delete(k);
    }
    return false;
  }

  const say = (ctx, text) => ctx.transport.sendText(ctx.groupJid, text);
  async function sendAiReply(ctx, message) {
    const lines = message.split('\n').map((line) => line.trim()).filter(Boolean).slice(0, 3);
    for (const [index, line] of lines.entries()) {
      if (index > 0) {
        await new Promise((resolve) => setTimeout(resolve, AI_REPLY_LINE_DELAY_MS));
      }
      const sent = await ctx.transport.sendText(
        ctx.groupJid,
        line,
        [],
        index === 0 ? ctx.msg : null,
      );
      if (!sent) return false;
    }
    return true;
  }
  let pendingAiMentions = null;
  let pendingAiMentionsLoad = null;
  let pendingAiMentionsWrite = Promise.resolve();
  async function loadPendingAiMentions() {
    if (pendingAiMentions) return pendingAiMentions;
    pendingAiMentionsLoad ??= (async () => {
      try {
        const saved = JSON.parse(await readFile(pendingAiMentionsPath, 'utf8'));
        if (!Array.isArray(saved)) throw new TypeError('a fila persistida não é uma lista');
        pendingAiMentions = saved.filter((item) =>
          item &&
          typeof item.jid === 'string' &&
          typeof item.sender === 'string' &&
          typeof item.text === 'string' &&
          Number.isFinite(item.timestamp),
        );
        if (pendingAiMentions.length !== saved.length) {
          log.warn('[IA] a fila persistida continha menções inválidas, que foram descartadas.');
        }
      } catch (error) {
        if (error.code === 'ENOENT') {
          pendingAiMentions = [];
        } else {
          log.warn(`[IA] não foi possível ler a fila de menções pendentes (${errMsg(error)}).`);
          throw error;
        }
      }
      return pendingAiMentions;
    })();
    return pendingAiMentionsLoad;
  }
  async function persistPendingAiMentions() {
    const snapshot = JSON.stringify(pendingAiMentions);
    const temporaryPath = `${pendingAiMentionsPath}.tmp`;
    const write = pendingAiMentionsWrite.catch(() => {}).then(async () => {
      await mkdir(path.dirname(pendingAiMentionsPath), { recursive: true });
      await writeFile(temporaryPath, snapshot);
      await rename(temporaryPath, pendingAiMentionsPath);
    });
    pendingAiMentionsWrite = write;
    await write;
  }
  async function enqueueAiMention(ctx, text) {
    await loadPendingAiMentions();
    const queue = pendingAiMentions;
    const id = ctx.key?.id;
    if (id && queue.some((item) =>
      item.jid === ctx.groupJid && item.messageKey?.id === id)) return;
    queue.push({
      jid: ctx.groupJid,
      messageKey: ctx.key ?? null,
      sender: ctx.senderJid,
      text,
      timestamp: Date.now(),
    });
    await persistPendingAiMentions();
  }
  async function reactToFailedAiMessage(ctx) {
    if (!ctx.key) {
      log.warn(`[${ctx.groupJid}] não foi possível reagir à mensagem sem chave.`);
      return;
    }
    const reacted = await ctx.transport.react(ctx.groupJid, ctx.key, '🤐');
    if (!reacted) log.warn(`[${ctx.groupJid}] não foi possível enviar a reação de falha da IA.`);
  }
  async function handleAiFailure(ctx, text, queueOnFailure) {
    if (queueOnFailure) {
      try {
        await enqueueAiMention(ctx, text);
      } catch (error) {
        log.error(`[${ctx.groupJid}] falha ao salvar menção pendente da IA: ${errMsg(error)}`);
      }
    }
    await reactToFailedAiMessage(ctx);
  }
  async function respondToBotInteraction(
    ctx,
    history,
    { queueOnFailure = true, skipCooldown = false, recovering = false } = {},
  ) {
    if (ctx.isGroup && !db.getGroupSettings(ctx.groupJid).ai_enabled) return;
    const text = ctx.quotedText
      ? `Mensagem citada: ${ctx.quotedText}\nMensagem atual: ${ctx.text}`
      : ctx.text;
    if (ctx.transport.isConnected?.() === false) {
      await handleAiFailure(ctx, text, queueOnFailure);
      return;
    }
    const reply = await generateReply({
      text,
      userId: ctx.senderJid,
      chatId: ctx.groupJid,
      sender: ctx.senderName?.trim() || jidToNumber(ctx.senderJid),
      prefix: ctx.prefix,
      history,
      skipCooldown,
    });
    if (!reply) {
      await handleAiFailure(ctx, text, queueOnFailure);
      return;
    }
    const message = recovering
      ? `mal aí, tinha caído aqui mas já voltei!\n\n${reply}`
      : reply;
    const sent = await sendAiReply(ctx, message);
    if (!sent) {
      await handleAiFailure(ctx, text, queueOnFailure);
    }
  }
  async function reprocessPendingAiMentions(transport) {
    const queue = await loadPendingAiMentions();
    const now = Date.now();
    const recent = queue
      .filter((item) => {
        const age = now - item.timestamp;
        return age >= 0 && age <= PENDING_AI_MENTION_MAX_AGE_MS;
      })
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, MAX_RECOVERED_AI_MENTIONS);

    pendingAiMentions = [];
    await persistPendingAiMentions();

    for (const item of recent) {
      if (!db.getGroupSettings(item.jid).ai_enabled) continue;
      const ctx = {
        transport,
        groupJid: item.jid,
        senderJid: item.sender,
        senderName: jidToNumber(item.sender),
        text: item.text,
        key: item.messageKey,
        isGroup: true,
        isBotMentioned: true,
        prefix: db.getGroupPrefix(item.jid) ?? prefix,
      };
      try {
        await respondToBotInteraction(
          ctx,
          getRecentChatMessages(item.jid),
          { queueOnFailure: false, skipCooldown: true, recovering: true },
        );
      } catch (error) {
        log.error(`[${item.jid}] falha ao recuperar menção pendente: ${errMsg(error)}`);
      }
    }
  }
  async function respondToPrivateMessage(ctx, history, isFirstInteraction) {
    try {
      const reply = await generateReply({
        text: ctx.text,
        userId: ctx.senderJid,
        chatId: ctx.groupJid,
        sender: ctx.senderName?.trim() || jidToNumber(ctx.senderJid),
        prefix: ctx.prefix,
        history,
      });
      if (!reply) {
        if (isFirstInteraction) releasePrivateIntroduction(ctx.senderJid);
        await reactToFailedAiMessage(ctx);
        return;
      }
      const introduction =
        'oi, sou o pisholau, um bot de minigames no whatsapp';
      const message = isFirstInteraction ? `${introduction}\n\n${reply}` : reply;

      const sent = await sendAiReply(ctx, message);
      if (isFirstInteraction) {
        if (sent) completePrivateIntroduction(ctx.senderJid);
        else releasePrivateIntroduction(ctx.senderJid);
      }
    } catch (error) {
      if (isFirstInteraction) releasePrivateIntroduction(ctx.senderJid);
      throw error;
    }
  }
  function stickerMemberName(ctx) {
    const savedName = ctx.db.getProfile(ctx.groupJid, ctx.senderJid).user_name?.trim();
    const pushName = ctx.senderName?.trim();
    const isRawLidName = (value) => ctx.senderJid.endsWith('@lid') && value === jidToNumber(ctx.senderJid);
    return [savedName, pushName].find((value) => value && !isRawLidName(value)) || 'Jogador';
  }
  const isAdmin = async (ctx) => (ctx.isAdmin ? ctx.isAdmin() : false);
  const canModerate = async (ctx) => isOwner(ctx) || await isAdmin(ctx);
  async function requireModerationPermission(ctx) {
    if (!ctx.isGroup) {
      await say(ctx, '🔒 Este comando só pode ser usado em um grupo.');
      return false;
    }
    if (!(await canModerate(ctx))) {
      await say(ctx, '🔒 Apenas administradores do grupo ou o dono do bot podem usar este comando.');
      return false;
    }
    return true;
  }
  async function requireBotAdmin(ctx) {
    if (typeof ctx.transport.isBotAdmin !== 'function') {
      await say(ctx, '⚠️ Não consegui verificar se o bot é administrador do grupo.');
      return false;
    }
    try {
      if (await ctx.transport.isBotAdmin(ctx.groupJid)) return true;
    } catch (error) {
      log.error(`[${ctx.groupJid}] falha ao verificar se o bot é admin: ${errMsg(error)}`);
      await say(ctx, '⚠️ Não consegui verificar se o bot é administrador do grupo.');
      return false;
    }
    await say(ctx, '🔒 O bot precisa ser administrador do grupo para executar essa ação.');
    return false;
  }
  const moderationTarget = (ctx) => ctx.mentionedJids?.[0] ?? ctx.repliedJid ?? null;
  const mentionText = (jid) => `@${jidToNumber(jid)}`;
  async function performGroupAction(ctx, action, run) {
    try {
      await run();
      return true;
    } catch (error) {
      log.error(`[${ctx.groupJid}] falha ao ${action}: ${errMsg(error)}`);
      await say(ctx, `⚠️ Não consegui ${action}. Verifique as permissões do grupo e tente novamente.`);
      return false;
    }
  }
  const getCoopMode = (settings) =>
    !settings.coop_enabled ? 'off' : settings.coop_admin_only ? 'admin' : 'on';
  const gameControlGuide = (activePrefix) =>
    `⚙️ *Controle (admins):*\n` +
    `• ${activePrefix}jogos on/off — todos os jogos\n` +
    `• ${activePrefix}coop on/admin/off — Forca, Gartic e Bandeiras\n` +
    `• ${activePrefix}individuais on/off — Termo e Show do Milhão\n\n` +
    `Legenda: ✅ liberado · 👑 só admins · 🚫 desativado`;
  const gameStartBlockedMessage = (ctx, mode) => {
    const settings = ctx.groupSettings;
    const coopMode = getCoopMode(settings);
    const individualsEnabled = Boolean(settings.allow_individual);
    let message;
    if (coopMode === 'off' && !individualsEnabled) {
      message = '🚫 Todos os jogos estão desativados neste grupo.';
    } else if (mode === 'solo') {
      message = '🚫 Os jogos individuais estão desativados neste grupo.';
    } else if (coopMode === 'off') {
      message = '🚫 Os jogos cooperativos estão desativados neste grupo.';
    } else {
      message = '👑 Os jogos cooperativos estão liberados apenas para admins neste grupo.';
    }
    return `${message}\n\n${gameControlGuide(ctx.prefix)}`;
  };
  const gameSections = (ctx) => {
    const render = (mode) => games
      .filter((game) => game.mode === mode)
      .map((game) => `• ${ctx.prefix}${game.startCommands[0]} — ${game.description}`)
      .join('\n') || '• Nenhum jogo disponível';
    return `*🤝 Cooperativos*\n${render('coop')}\n\n*👤 Individuais*\n${render('solo')}`;
  };
  const configurationCommands = (prefix) =>
    `*⚙️ Configuração do grupo* (alterações por admins)\n` +
    `• ${prefix}config — mostra as configurações atuais\n` +
    `• ${prefix}jogos on/off — libera ou desativa todos os jogos\n` +
    `• ${prefix}individuais on/off — permite ou bloqueia novos jogos individuais (Termo e Show do Milhão)\n` +
    `• ${prefix}coop on/admin/off — libera, restringe a admins ou desativa Forca, Gartic e Bandeiras\n` +
    `• ${prefix}ia on/off — ativa ou desativa as respostas da IA no grupo`;

  /** 98765 -> "1d 3h 26min 5s"; unidades zeradas são omitidas (mínimo "0s"). */
  function formatUptime(totalSeconds) {
    let s = Math.max(0, Math.floor(totalSeconds));
    const d = Math.floor(s / 86400);
    s %= 86400;
    const h = Math.floor(s / 3600);
    s %= 3600;
    const m = Math.floor(s / 60);
    s %= 60;
    const parts = [d && `${d}d`, h && `${h}h`, m && `${m}min`, s && `${s}s`].filter(Boolean);
    return parts.length ? parts.join(' ') : '0s';
  }

  // Cooldown curto por grupo para respostas a menções (evita spam).
  const mentionCooldownMs = 15_000;
  const lastMentionAt = new Map();
  async function introduce(ctx) {
    const now = Date.now();
    if (now - (lastMentionAt.get(ctx.groupJid) ?? 0) < mentionCooldownMs) return;
    lastMentionAt.set(ctx.groupJid, now);
    await say(
      ctx,
      `oi, sou o pisholau, o bot de minigames do grupo\n` +
        `manda ${ctx.prefix}ajuda pra ver os comandos e jogos`,
    );
  }

  // ---- Comandos globais ----
  const globalCommands = {
    async fig(ctx, args = []) {
      await createSticker(ctx, { memberName: stickerMemberName(ctx), fit: args[0] });
    },
    async renomear(ctx, args = []) {
      await renameSticker(ctx, args.join(' '), stickerMemberName(ctx));
    },
    async figsom(ctx, args = []) {
      await createSticker(ctx, { videoOnly: true, fit: args[0] });
    },
    async jogos(ctx, args = []) {
      const value = args[0]?.toLowerCase();
      if (value !== undefined) {
        if (!ctx.isGroup) return say(ctx, '🔒 Esta configuração só pode ser alterada em um grupo.');
        if (!(await isAdmin(ctx))) return say(ctx, '🔒 Apenas administradores do grupo podem alterar as configurações.');
        if (!['on', 'off'].includes(value)) {
          return say(ctx, `Use *${ctx.prefix}jogos on* ou *${ctx.prefix}jogos off*.`);
        }
        const enabled = value === 'on' ? 1 : 0;
        db.setGroupSettings(
          ctx.groupJid,
          { allow_individual: enabled, coop_admin_only: 0, coop_enabled: enabled },
          ctx.prefix,
        );
        return say(
          ctx,
          value === 'on'
            ? '✅ Todos os jogos liberados neste grupo.'
            : '🚫 Todos os jogos desativados neste grupo.',
        );
      }
      const render = (mode) => games
        .filter((game) => game.mode === mode)
        .map((game) => `• *${game.name}* — ${game.description} (${ctx.prefix}${game.startCommands[0]})`)
        .join('\n') || '• Nenhum jogo disponível';
      await say(
        ctx,
        `🎮 *Jogos disponíveis no Pisholau*\n\n` +
          `*🤝 Cooperativos*\n${render('coop')}\n\n` +
          `*👤 Individuais*\n${render('solo')}\n\n` +
          `${configurationCommands(ctx.prefix)}`,
      );
    },
    async ranking(ctx, args = []) {
      const requestedGame = args.join(' ').trim();
      if (!requestedGame) {
        const sections = games
          .map((game) => {
            const rows = db.getRanking(ctx.groupJid, game.type, 10);
            return rows.length
              ? formatRanking(rows, `🏆 *${game.name}*`, game.rankingLabels)
              : null;
          })
          .filter(Boolean);
        await say(ctx, sections.length ? sections.join('\n\n') : '🏆 Ainda não há registros de vitórias nos jogos.');
        return;
      }

      const game = gameKeys.get(normalizeGameKey(requestedGame));
      if (!game) {
        const options = games.map((g) => `• ${g.type} — ${g.name}`).join('\n');
        await say(ctx, `🤔 Não reconheço esse jogo. Opções válidas:\n${options}`);
        return;
      }
      await say(
        ctx,
        formatRanking(
          db.getRanking(ctx.groupJid, game.type, 10),
          `🏆 *Ranking de ${game.name}*`,
          game.rankingLabels,
        ),
      );
    },
    async perfil(ctx) {
      const userId = ctx.mentionedJids?.[0] ?? ctx.senderJid;
      const profile = db.getProfile(ctx.groupJid, userId);
      const savedName = profile.user_name?.trim();
      const senderName = userId === ctx.senderJid ? ctx.senderName?.trim() : null;
      const isRawLidName = (value) => userId.endsWith('@lid') && value === jidToNumber(userId);
      const name = [savedName, senderName].find((value) => value && !isRawLidName(value)) || 'Jogador';
      const level = getLevelProgress(profile.xp);
      const gameStats = [
        ['Forca', profile.wins.forca, 'vitórias'],
        ['Termo', profile.wins.termo, 'vitórias'],
        ['Show do Milhão', profile.wins.milhao, 'vitórias'],
        ['Gartic', profile.wins.gartic, 'acertos'],
        ['Bandeiras', profile.wins.bandeira, 'acertos'],
      ];
      const details = [
        `*${name}*`,
        '',
        `✨ *Nível ${level.level} — ${getLevelTitle(level.level)}*`,
        `${level.progressBar} ${level.progressPercent}% • ${level.currentLevelXp}/${level.nextLevelXp} XP`,
        '',
        `🪙 Moedas: ${profile.coins}`,
        `🏆 Total de vitórias: ${profile.totalWins}`,
        '',
        '🎮 *Resumo por jogo*',
        ...gameStats.map(([game, count, label]) =>
          `· ${game}: ${count} ${label === 'vitórias' ? plural(count, 'vitória', 'vitórias') : plural(count, 'acerto', 'acertos')}`,
        ),
      ];
      const recordNames = { gartic: 'Gartic', bandeira: 'Bandeiras' };
      const records = Object.entries(profile.records)
        .filter(([, rounds]) => rounds > 0)
        .map(([game, rounds]) => `${recordNames[game] ?? game}: ${rounds} ${rounds === 1 ? 'rodada' : 'rodadas'}`);
      if (records.length) details.push('', '🎖️ *Recordes do grupo*', ...records.map((r) => `· ${r}`));
      if (
        profile.totalWins === 0 &&
        profile.wins.gartic === 0 &&
        profile.wins.bandeira === 0 &&
        records.length === 0
      ) {
        details.push('', '🎮 Ainda não há partidas registradas. Que tal começar a jogar?');
      }
      const message = formatMention(userId, details.join('\n'), '👤 Perfil');
      let avatarBufferOrUrl = DEFAULT_AVATAR;
      try {
        const pictureUrl = await ctx.transport.getProfilePictureUrl?.(userId);
        if (pictureUrl) avatarBufferOrUrl = pictureUrl;
      } catch (error) {
        log.warn(`[${ctx.groupJid}] foto de perfil indisponível; usando avatar padrão (${errMsg(error)}).`);
      }
      try {
        const card = await generateProfileCard({
          name,
          avatarBufferOrUrl,
          level: level.level,
          title: getLevelTitle(level.level),
          xp: profile.xp,
          xpPercent: level.progressPercent,
          coins: profile.coins,
          wins: profile.totalWins,
          bio: profile.bio,
          backgroundId: profile.equipped_bg,
          frameId: profile.equipped_frame,
          themeId: hasThemeAccess(ctx, db, profile.equipped_theme, userId)
            ? profile.equipped_theme
            : DEFAULT_THEME_ID,
        });
        await ctx.transport.sendImage(ctx.groupJid, card, message.text, message.mentions);
      } catch (error) {
        log.warn(`[${ctx.groupJid}] falha ao gerar card do perfil; usando avatar padrão (${errMsg(error)}).`);
        await ctx.transport.sendImage(ctx.groupJid, DEFAULT_AVATAR, message.text, message.mentions);
      }
    },
    async bio(ctx, args = [], rawText) {
      const currentBio = db.getBio(ctx.groupJid, ctx.senderJid);
      const text = (rawText ?? args.join(' ')).trim();
      if (!text) {
        await say(
          ctx,
          `📝 Sua bio: ${currentBio || 'ainda não definida'}\n` +
            `Para alterar: *${ctx.prefix}bio <texto>* (até 60 caracteres). Use *${ctx.prefix}bio limpar* para remover.`,
        );
        return;
      }
      if (text.toLocaleLowerCase('pt-BR') === 'limpar') {
        db.setBio(ctx.groupJid, ctx.senderJid, '');
        await say(ctx, '✅ Sua bio foi removida.');
        return;
      }
      const characters = Array.from(
        bioGraphemeSegmenter.segment(text),
        ({ segment }) => segment,
      );
      const value = characters.slice(0, 60).join('');
      db.setBio(ctx.groupJid, ctx.senderJid, value);
      await say(
        ctx,
        characters.length > 60
          ? '✅ Bio salva com o limite de 60 caracteres.'
          : '✅ Bio salva e aparecerá no seu card de perfil.',
      );
    },
    async vip(ctx) {
      const active = isVip(ctx, db);
      await say(
        ctx,
        `💎 *VIP do Pisholau*\n` +
          `Benefícios atuais: resgatar grátis qualquer tema da loja e usar um background personalizado no perfil com *${ctx.prefix}bgcustom*.\n\n` +
          `Seu VIP: *${active ? 'ativo ✅' : 'inativo 🔒'}*`,
      );
    },
    async bgcustom(ctx) {
      if (!isVip(ctx, db)) {
        await say(ctx, '🔒 Este comando é exclusivo para usuários VIP.');
        return;
      }
      if (typeof ctx.transport.downloadImage !== 'function') {
        await say(ctx, '⚠️ O download de imagens não está disponível neste transporte.');
        return;
      }

      let imageBuffer;
      try {
        imageBuffer = await ctx.transport.downloadImage(ctx.msg);
      } catch (error) {
        log.error(`[${ctx.groupJid}] falha ao baixar imagem do background VIP: ${errMsg(error)}`);
        await say(ctx, '⚠️ Não consegui baixar essa imagem. Tente enviá-la novamente ou responda à imagem com o comando.');
        return;
      }
      if (!imageBuffer) {
        await say(ctx, `🖼️ Envie uma imagem com *${ctx.prefix}bgcustom* ou responda a uma imagem com esse comando.`);
        return;
      }

      try {
        const image = await loadImage(imageBuffer);
        const scale = Math.min(1, MAX_BACKGROUND_SIZE / image.width);
        const width = Math.max(1, Math.round(image.width * scale));
        const scaledHeight = Math.max(1, Math.round(image.height * scale));
        // Imagens muito altas: corta pelo centro (o card já recorta pelo centro).
        const height = Math.min(scaledHeight, MAX_BACKGROUND_SIZE);
        const canvas = createCanvas(width, height);
        canvas.getContext('2d').drawImage(image, 0, Math.round((height - scaledHeight) / 2), width, scaledHeight);
        const png = canvas.toBuffer('image/png');
        const backgroundId = `custom-${ctx.senderJid.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
        await mkdir(BACKGROUNDS_DIR, { recursive: true });
        await writeFile(path.join(BACKGROUNDS_DIR, `${backgroundId}.png`), png);
        db.setEquippedBg(ctx.groupJid, ctx.senderJid, backgroundId);
        await say(ctx, '✅ Seu background personalizado foi salvo e equipado no perfil.');
      } catch (error) {
        log.error(`[${ctx.groupJid}] falha ao salvar background VIP: ${errMsg(error)}`);
        await say(ctx, '⚠️ Não consegui processar essa imagem. Envie uma imagem válida e tente novamente.');
      }
    },
    async darvip(ctx) {
      if (!isOwner(ctx)) {
        await say(ctx, '🔒 Apenas o dono do bot pode conceder VIP.');
        return;
      }
      const userJid = ctx.mentionedJids?.[0];
      if (!userJid) {
        await say(ctx, `⚠️ Mencione alguém: *${ctx.prefix}darvip @pessoa*.`);
        return;
      }
      db.addVip(userJid);
      await ctx.transport.sendText(
        ctx.groupJid,
        `💎 VIP ativado para @${jidToNumber(userJid)}.`,
        [userJid],
      );
    },
    async remvip(ctx) {
      if (!isOwner(ctx)) {
        await say(ctx, '🔒 Apenas o dono do bot pode remover VIP.');
        return;
      }
      const userJid = ctx.mentionedJids?.[0];
      if (!userJid) {
        await say(ctx, `⚠️ Mencione alguém: *${ctx.prefix}remvip @pessoa*.`);
        return;
      }
      if (db.removeVip(userJid)) {
        await ctx.transport.sendText(
          ctx.groupJid,
          `✅ VIP removido de @${jidToNumber(userJid)}.`,
          [userJid],
        );
      } else {
        await say(ctx, 'ℹ️ Esse usuário não tinha VIP ativo.');
      }
    },
    async dar(ctx, args = []) {
      if (!isOwner(ctx)) {
        await say(ctx, '🔒 Apenas o dono do bot pode conceder moedas e XP.');
        return;
      }
      const userJid = ctx.mentionedJids?.[0];
      if (!userJid) {
        await say(ctx, `⚠️ Mencione alguém: *${ctx.prefix}dar @pessoa <moedas> [xp]*.`);
        return;
      }
      const values = args.filter((arg) => !arg.startsWith('@'));
      if (values.length < 1 || values.length > 2 || values.some((value) => !/^\d+$/.test(value))) {
        await say(ctx, `⚠️ Uso correto: *${ctx.prefix}dar @pessoa <moedas> [xp]*.`);
        return;
      }
      const [coins, xp = '0'] = values.map(Number);
      if (![coins, xp].every(Number.isSafeInteger)) {
        await say(ctx, '⚠️ Moedas e XP devem ser inteiros válidos.');
        return;
      }
      db.addRewards(ctx.groupJid, userJid, { coins, xp });
      await ctx.transport.sendText(
        ctx.groupJid,
        `✅ @${jidToNumber(userJid)} recebeu *${coins} moedas* e *${xp} XP*.`,
        [userJid],
      );
    },
    async loja(ctx) {
      const profile = db.getProfile(ctx.groupJid, ctx.senderJid);
      const ownedItems = new Set(
        db.listUserItems(ctx.groupJid, ctx.senderJid).map(({ item_id }) => item_id),
      );
      const vip = isVip(ctx, db);
      const themes = Object.keys(CARD_THEMES)
        .map((themeId) => {
          if (themeId === DEFAULT_THEME_ID) {
            const status = vip ? '💎 Liberado (VIP) · ✅ Grátis' : 'Padrão · ✅ Grátis';
            return `• *${themeId}* — ${status}`;
          }
          const item = shopItems.find(({ id, type }) => id === themeId && type === 'theme');
          const status = vip
            ? '💎 Liberado (VIP)'
            : ownedItems.has(themeId) ? '✅ Comprado' : `🪙 ${THEME_PRICE} moedas`;
          return `• *${themeId}* — ${item?.name ?? themeId} · ${status}`;
        })
        .join('\n');
      const consumables = shopItems
        .filter(({ type }) => type === 'consumable')
        .map(({ id, name, price, inventoryKey }) =>
          `• *${id}* — ${name}: 🪙 ${price} moedas · Fichas: ${profile[inventoryKey]}`,
        )
        .join('\n');
      const message =
        `🛍️ *Loja do Pisholau*\n@${jidToNumber(ctx.senderJid)}\n\n` +
        `🪙 Seu saldo: ${profile.coins} moedas\n\n` +
        `🔥 PROMOÇÃO: todos os temas por 100 moedas! VIP tem todos liberados.\n\n` +
        `*🎨 Temas de perfil*\n${themes}\n\n` +
        `*🎮 Itens para jogos*\n${consumables}\n\n` +
        `*Ajuda*\n` +
        `· Pré-visualizar tema: ${ctx.prefix}ver <tema>\n` +
        `· Comprar: ${ctx.prefix}comprar <id>\n` +
        `· Equipar tema comprado: ${ctx.prefix}tema <id>`;
      await ctx.transport.sendText(ctx.groupJid, message, [ctx.senderJid]);
    },
    async comprar(ctx, args = []) {
      const itemId = args[0]?.toLowerCase();
      if (!itemId) {
        await say(ctx, `⚠️ Uso correto: *${ctx.prefix}comprar <id>*.\nConsulte os itens com *${ctx.prefix}loja*.`);
        return;
      }
      const item = shopItems.find(({ id }) => id === itemId);
      if (!item) {
        await say(ctx, `🤔 Não encontrei esse item. Consulte a loja com *${ctx.prefix}loja*.`);
        return;
      }
      if (item.type === 'theme' && item.id === DEFAULT_THEME_ID) {
        await say(ctx, '✅ O tema padrão já é grátis e está liberado para todos.');
        return;
      }
      if (item.type === 'theme' && isVip(ctx, db)) {
        await say(
          ctx,
          `💎 Como VIP, você já tem todos os temas liberados. Equipe este com *${ctx.prefix}tema ${item.id}*.`,
        );
        return;
      }
      const result = item.type === 'consumable'
        ? db.purchaseConsumable(ctx.groupJid, ctx.senderJid, item.id, item.price)
        : db.purchaseItem(ctx.groupJid, ctx.senderJid, item.id, item.price);
      if (!result.purchased) {
        await say(
          ctx,
          result.reason === 'already_owned'
            ? '✅ Você já possui esse item.'
            : '🪙 Você não tem moedas suficientes para comprar esse item.',
        );
        return;
      }
      if (item.type === 'theme') {
        db.setEquippedTheme(ctx.groupJid, ctx.senderJid, item.id);
        const balance = db.getProfile(ctx.groupJid, ctx.senderJid).coins;
        await say(
          ctx,
          `✅ Você comprou o tema *${item.name}* e já equipou. ` +
            `🪙 Saldo: *${balance} moedas*.`,
        );
        return;
      }
      if (item.type === 'consumable') {
        const quantity = db.getInventory(ctx.groupJid, ctx.senderJid)[item.inventoryKey];
        await say(
          ctx,
          `✅ Você comprou *${item.name}* e recebeu +1 ficha. 🎒 Total: *${quantity}* · 🪙 Saldo: *${db.getProfile(ctx.groupJid, ctx.senderJid).coins} moedas*.`,
        );
        return;
      }
      await say(ctx, '⚠️ Esse tipo de item não pode ser comprado pela loja.');
    },
    async equipar(ctx, args = []) {
      const itemId = args[0]?.toLowerCase();
      if (itemId === 'default') {
        db.setEquippedBg(ctx.groupJid, ctx.senderJid, 'default');
        await say(ctx, '✅ Background padrão equipado.');
        return;
      }
      const item = shopItems.find(({ id, type }) => id === itemId && type === 'bg');
      if (shopItems.some(({ id, type }) => id === itemId && type === 'theme')) {
        await say(ctx, `🎨 Para equipar um tema, use *${ctx.prefix}tema ${itemId}*.`);
        return;
      }
      const ownedLegacyBackground = itemId && db.hasUserItem(ctx.groupJid, ctx.senderJid, itemId);
      if (!/^[\w-]+$/.test(itemId ?? '') ||
        (!item && !LEGACY_BACKGROUND_NAMES.has(itemId) && !ownedLegacyBackground)) {
        await say(ctx, `⚠️ Informe um ID válido ou *default*. Consulte a loja com *${ctx.prefix}loja*.`);
        return;
      }
      if ((item || LEGACY_BACKGROUND_NAMES.has(itemId)) && !ownedLegacyBackground) {
        await say(ctx, '🔒 Você precisa possuir esse item para equipá-lo.');
        return;
      }
      db.setEquippedBg(ctx.groupJid, ctx.senderJid, itemId);
      await say(ctx, `✅ *${item?.name ?? LEGACY_BACKGROUND_NAMES.get(itemId) ?? itemId}* equipado no seu perfil.`);
    },
    async ver(ctx, args = []) {
      const requestedTheme = args.join(' ').trim();
      const themeId = resolveThemeId(requestedTheme);
      if (!requestedTheme) {
        await say(ctx, `⚠️ Uso correto: *${ctx.prefix}ver <tema>*.\nVeja as opções com *${ctx.prefix}temas*.`);
        return;
      }
      if (!themeId) {
        await say(
          ctx,
          `🤔 Tema inválido. Opções: ${Object.keys(CARD_THEMES).join(', ')} (ou *default*). Veja *${ctx.prefix}temas*.`,
        );
        return;
      }

      const profile = db.getProfile(ctx.groupJid, ctx.senderJid);
      const level = getLevelProgress(profile.xp);
      let avatarBufferOrUrl = DEFAULT_AVATAR;
      try {
        const pictureUrl = await ctx.transport.getProfilePictureUrl?.(ctx.senderJid);
        if (pictureUrl) avatarBufferOrUrl = pictureUrl;
      } catch (error) {
        log.warn(`[${ctx.groupJid}] foto de perfil indisponível para prévia; usando avatar padrão (${errMsg(error)}).`);
      }
      const card = await generateProfileCard({
        name: profile.user_name || ctx.senderName || jidToNumber(ctx.senderJid),
        avatarBufferOrUrl,
        level: level.level,
        title: getLevelTitle(level.level),
        xp: profile.xp,
        xpPercent: level.progressPercent,
        coins: profile.coins,
        wins: profile.totalWins,
        bio: profile.bio,
        backgroundId: profile.equipped_bg,
        frameId: profile.equipped_frame,
        themeId,
      });

      const item = shopItems.find(({ id, type }) => id === themeId && type === 'theme');
      const owned = hasThemeAccess(ctx, db, themeId);
      const price = themeId === DEFAULT_THEME_ID
        ? 'Grátis (padrão)'
        : isVip(ctx, db) ? 'Liberado (VIP)' : owned ? 'Comprado' : `${THEME_PRICE} moedas`;
      const ownership = isVip(ctx, db) && themeId !== DEFAULT_THEME_ID
        ? `💎 Liberado para equipar com *${ctx.prefix}tema ${themeId}*`
        : owned
        ? '✅ Você já possui este tema'
        : `Use *${ctx.prefix}comprar ${themeId}* para desbloqueá-lo`;
      await ctx.transport.sendImage(
        ctx.groupJid,
        card,
        `🖼️ *Prévia do tema*\n${item?.name ?? themeId} (*${themeId}*)\nPreço: ${price}\n${ownership}`,
      );
    },
    async temas(ctx) {
      const configuredTheme = db.getEquippedTheme(ctx.groupJid, ctx.senderJid);
      const equippedTheme = hasThemeAccess(ctx, db, configuredTheme) ? configuredTheme : DEFAULT_THEME_ID;
      const vip = isVip(ctx, db);
      const themes = Object.keys(CARD_THEMES)
        .map((themeId) => {
          const status = vip
            ? themeId === DEFAULT_THEME_ID
              ? '💎 Liberado (VIP) · ✅ Grátis (padrão)'
              : '💎 Liberado (VIP)'
            : themeId === DEFAULT_THEME_ID
              ? '✅ Grátis / liberado (padrão)'
              : db.hasUserItem(ctx.groupJid, ctx.senderJid, themeId)
                ? '✅ Já possui'
                : `🪙 ${THEME_PRICE} moedas`;
          return `• ${themeId}${themeId === equippedTheme ? ' — equipado' : ''} · ${status}`;
        })
        .join('\n');
      await say(
        ctx,
        `🎨 *Temas do card de perfil*\n${themes}\n\n` +
          `Prévia: *${ctx.prefix}ver <tema>* · Comprar/resgatar: *${ctx.prefix}comprar <id>* · ` +
          `Equipar: *${ctx.prefix}tema <id>*`,
      );
    },
    async tema(ctx, args = []) {
      const requestedTheme = args.join(' ').trim();
      const themeId = resolveThemeId(requestedTheme);
      if (!themeId) {
        await say(
          ctx,
          `⚠️ Uso correto: *${ctx.prefix}tema <id>*.\nVeja os temas disponíveis com *${ctx.prefix}temas*.`,
        );
        return;
      }
      if (
        !hasThemeAccess(ctx, db, themeId)
      ) {
        await say(
          ctx,
          `🔒 Você ainda não possui esse tema. Compre por ${THEME_PRICE} moedas usando *${ctx.prefix}comprar ${themeId}*.`,
        );
        return;
      }
      db.setEquippedTheme(ctx.groupJid, ctx.senderJid, themeId);
      await say(ctx, `✅ Tema *${themeId}* equipado no seu card de perfil.`);
    },
    async daily(ctx) {
      const result = db.claimDaily(ctx.groupJid, ctx.senderJid, Date.now());
      if (!result.claimed) {
        const totalSeconds = Math.ceil(result.remainingMs / 1000);
        const hours = Math.floor(totalSeconds / 3600);
        const minutes = Math.floor((totalSeconds % 3600) / 60);
        const seconds = totalSeconds % 60;
        const remaining = [
          hours && `${hours}h`,
          minutes && `${minutes}min`,
          seconds && `${seconds}s`,
        ].filter(Boolean).join(' ');
        await say(ctx, `⏳ Você já resgatou seu daily. Tente novamente em *${remaining || '0s'}*.`);
        return;
      }
      await say(
        ctx,
        `🎁 Você recebeu *${result.reward} moedas* no daily! 🪙\n` +
          `🔥 Streak: *${result.dailyStreak}* ${plural(result.dailyStreak, 'dia', 'dias')}.`,
      );
    },
    async money(ctx) {
      const userId = ctx.mentionedJids?.[0] ?? ctx.senderJid;
      const balance = db.getProfile(ctx.groupJid, userId).coins;
      if (userId === ctx.senderJid) {
        await say(ctx, `🪙 Seu saldo atual é de *${balance} moedas*.`);
        return;
      }
      await ctx.transport.sendText(
        ctx.groupJid,
        `🪙 Saldo de @${jidToNumber(userId)}: *${balance} moedas*.`,
        [userId],
      );
    },
    async inventario(ctx) {
      const inventory = db.getInventory(ctx.groupJid, ctx.senderJid);
      await say(
        ctx,
        `🎒 *Seu inventário*\n` +
          `💡 Dicas: *${inventory.hints}* ficha(s)\n` +
          `⏭️ Pulos: *${inventory.skips}* ficha(s)`,
      );
    },
    async pagar(ctx, args = []) {
      const recipient = ctx.mentionedJids?.[0];
      if (!recipient) {
        await say(ctx, `⚠️ Mencione alguém para pagar: *${ctx.prefix}pagar @pessoa <valor>*.`);
        return;
      }
      if (db.resolveUserId(recipient) === db.resolveUserId(ctx.senderJid)) {
        await say(ctx, '⚠️ Você não pode pagar a si mesmo.');
        return;
      }
      if (args.length !== 2 || !/^\d+$/.test(args[1])) {
        await say(ctx, `⚠️ Informe um valor inteiro positivo: *${ctx.prefix}pagar @pessoa <valor>*.`);
        return;
      }
      const amount = Number(args[1]);
      if (!Number.isSafeInteger(amount) || amount <= 0) {
        await say(ctx, '⚠️ O valor deve ser um inteiro positivo.');
        return;
      }
      if (!db.transferCoins(ctx.groupJid, ctx.senderJid, recipient, amount)) {
        await say(ctx, '🪙 Você não tem moedas suficientes para essa transferência.');
        return;
      }
      await ctx.transport.sendText(
        ctx.groupJid,
        `✅ Você pagou *${amount} moedas* para @${jidToNumber(recipient)}.`,
        [recipient],
      );
    },
    async recorde(ctx, args = []) {
      const requestedGame = args.join(' ').trim();
      if (!recordGames.length) {
        await say(ctx, '🎖️ Nenhum jogo tem recordes habilitados no momento.');
        return;
      }
      if (requestedGame) {
        const game = recordGameKeys.get(normalizeGameKey(requestedGame));
        if (!game) {
          const options = recordGames.map((g) => `• ${g.type} — ${g.name}`).join('\n');
          await say(ctx, `🤔 O comando ${ctx.prefix}recorde só está disponível para estes jogos:\n${options}`);
          return;
        }
        await say(ctx, formatRecord(db.getRecord(ctx.groupJid, game.type), `🎖️ *Recorde de ${game.name}*`));
        return;
      }
      const records = recordGames.map((game) =>
        formatRecord(db.getRecord(ctx.groupJid, game.type), `🎖️ *Recorde de ${game.name}*`),
      );
      await say(ctx, records.join('\n\n'));
    },
    // Com partida ativa, o !parar é tratado em handleCommand.
    async parar(ctx) {
      await say(ctx, 'Não há nenhuma partida em andamento. 🙂');
    },
    async prefixo(ctx, args = []) {
      const newPrefix = args.join(' ');
      if (!newPrefix) {
        await say(
          ctx,
          `🔤 O prefixo atual deste chat é *${ctx.prefix}*.\n` +
            `Para alterar: *${ctx.prefix}prefixo <novo>* (somente admins em grupos).`,
        );
        return;
      }
      if (!ctx.isGroup) {
        await say(ctx, '🔒 O prefixo só pode ser alterado em um grupo.');
        return;
      }
      const allowed = ctx.isAdmin ? await ctx.isAdmin() : false;
      if (!allowed) {
        await say(ctx, '🔒 Apenas administradores do grupo podem mudar o prefixo.');
        return;
      }
      if ([...newPrefix].length > 2 || /\s/.test(newPrefix)) {
        await say(ctx, '⚠️ O novo prefixo deve ter 1 ou 2 caracteres e não pode conter espaços.');
        return;
      }
      db.setGroupPrefix(ctx.groupJid, newPrefix);
      await say(ctx, `✅ Prefixo deste grupo alterado para *${newPrefix}*.`);
    },
    async config(ctx) {
      const settings = ctx.groupSettings;
      const coopMode = getCoopMode(settings);
      await say(
        ctx,
        `⚙️ *Configurações deste grupo*\n` +
          `🔤 Prefixo: *${ctx.prefix}*\n` +
          `👤 Jogos individuais (Termo e Show do Milhão): ${settings.allow_individual ? '✅ liberados' : '🚫 desativados'}\n` +
          `🤝 Jogos cooperativos (Forca, Gartic e Bandeiras): ${coopMode === 'on' ? '✅ liberados para todos' : coopMode === 'admin' ? '👑 só admins' : '🚫 desativados'}\n` +
          `🤖 IA: *${settings.ai_enabled ? 'ligada' : 'desligada'}*`,
      );
    },
    async individuais(ctx, args = []) {
      if (!ctx.isGroup) return say(ctx, '🔒 Esta configuração só pode ser alterada em um grupo.');
      if (!(await isAdmin(ctx))) return say(ctx, '🔒 Apenas administradores do grupo podem alterar as configurações.');
      const value = args[0]?.toLowerCase();
      if (!['on', 'off'].includes(value)) {
        return say(ctx, `Use *${ctx.prefix}individuais on* ou *${ctx.prefix}individuais off*.`);
      }
      db.setGroupSettings(ctx.groupJid, { allow_individual: value === 'on' ? 1 : 0 }, ctx.prefix);
      await say(
        ctx,
        value === 'on'
          ? '✅ Novos jogos individuais liberados neste grupo.'
          : '🚫 Novos jogos individuais desativados neste grupo.',
      );
    },
    async coop(ctx, args = []) {
      if (!ctx.isGroup) return say(ctx, '🔒 Esta configuração só pode ser alterada em um grupo.');
      if (!(await isAdmin(ctx))) return say(ctx, '🔒 Apenas administradores do grupo podem alterar as configurações.');
      const value = args[0]?.toLowerCase();
      if (!['on', 'admin', 'off', 'todos'].includes(value)) {
        return say(ctx, `Use *${ctx.prefix}coop on*, *${ctx.prefix}coop admin* ou *${ctx.prefix}coop off*.`);
      }
      const mode = value === 'todos' ? 'on' : value;
      db.setGroupSettings(
        ctx.groupJid,
        {
          coop_enabled: mode === 'off' ? 0 : 1,
          coop_admin_only: mode === 'admin' ? 1 : 0,
        },
        ctx.prefix,
      );
      const confirmation = {
        on: '✅ Jogos cooperativos liberados para todos neste grupo.',
        admin: '👑 Jogos cooperativos restritos a admins neste grupo.',
        off: '🚫 Jogos cooperativos desativados neste grupo.',
      };
      await say(ctx, confirmation[mode]);
    },
    async ia(ctx, args = []) {
      if (!ctx.isGroup) return say(ctx, '🔒 Esta configuração só pode ser alterada em um grupo.');
      if (!(await isAdmin(ctx))) return say(ctx, '🔒 Apenas administradores do grupo podem alterar as configurações.');
      const value = args[0]?.toLowerCase();
      if (!['on', 'off'].includes(value)) {
        return say(ctx, `Use *${ctx.prefix}ia on* ou *${ctx.prefix}ia off*.`);
      }
      db.setGroupSettings(ctx.groupJid, { ai_enabled: value === 'on' ? 1 : 0 }, ctx.prefix);
      await say(ctx, `✅ IA ${value === 'on' ? 'ativada' : 'desativada'} neste grupo.`);
    },
    async advertir(ctx, args = []) {
      if (!(await requireModerationPermission(ctx))) return;
      const target = moderationTarget(ctx);
      if (!target) return say(ctx, `⚠️ Use *${ctx.prefix}advertir @pessoa [motivo]* ou responda à mensagem dela.`);
      const reason = args.slice(ctx.mentionedJids?.length ? 1 : 0).join(' ').trim() || 'não informado';
      const warnings = db.addWarning(ctx.groupJid, target);
      let result = `⚠️ ${mentionText(target)} recebeu uma advertência (${warnings}/3).\nMotivo: ${reason}`;
      if (warnings >= 3) {
        if (!(await requireBotAdmin(ctx))) {
          result += `\nNão consegui remover ${mentionText(target)}: o bot precisa ser admin.`;
          return ctx.transport.sendText(ctx.groupJid, result, [target]);
        }
        const removed = await performGroupAction(ctx, 'remover a pessoa após a terceira advertência', async () => {
          await ctx.transport.updateGroupParticipants(ctx.groupJid, [target], 'remove');
        });
        if (removed) result += `\n🚪 ${mentionText(target)} foi removido do grupo ao atingir 3/3 advertências.`;
        return ctx.transport.sendText(ctx.groupJid, result, [target]);
      }
      return ctx.transport.sendText(ctx.groupJid, result, [target]);
    },
    async limparadv(ctx, _args = []) {
      if (!(await requireModerationPermission(ctx))) return;
      const target = moderationTarget(ctx);
      if (!target) return say(ctx, `⚠️ Use *${ctx.prefix}limparadv @pessoa* ou responda à mensagem dela.`);
      const removed = db.clearWarnings(ctx.groupJid, target);
      return ctx.transport.sendText(
        ctx.groupJid,
        removed
          ? `✅ Advertências de ${mentionText(target)} zeradas.`
          : `ℹ️ ${mentionText(target)} não tinha advertências.`,
        [target],
      );
    },
    async ban(ctx, _args = []) {
      if (!(await requireModerationPermission(ctx))) return;
      const target = moderationTarget(ctx);
      if (!target) return say(ctx, `⚠️ Use *${ctx.prefix}ban @pessoa* ou responda à mensagem dela.`);
      if (!(await requireBotAdmin(ctx))) return;
      const removed = await performGroupAction(ctx, 'remover a pessoa do grupo', async () => {
        await ctx.transport.updateGroupParticipants(ctx.groupJid, [target], 'remove');
      });
      if (removed) {
        return ctx.transport.sendText(ctx.groupJid, `🚪 ${mentionText(target)} foi removido do grupo.`, [target]);
      }
    },
    async fechar(ctx) {
      if (!(await requireModerationPermission(ctx))) return;
      if (!(await requireBotAdmin(ctx))) return;
      const updated = await performGroupAction(ctx, 'fechar o grupo', async () => {
        await ctx.transport.setGroupAnnouncement(ctx.groupJid, 'announcement');
      });
      if (updated) return say(ctx, '🔒 Grupo fechado: somente admins podem enviar mensagens.');
    },
    async abrir(ctx) {
      if (!(await requireModerationPermission(ctx))) return;
      if (!(await requireBotAdmin(ctx))) return;
      const updated = await performGroupAction(ctx, 'abrir o grupo', async () => {
        await ctx.transport.setGroupAnnouncement(ctx.groupJid, 'not_announcement');
      });
      if (updated) return say(ctx, '🔓 Grupo aberto: todos podem enviar mensagens.');
    },
    async adm(ctx, _args = []) {
      if (!(await requireModerationPermission(ctx))) return;
      const target = moderationTarget(ctx);
      if (!target) return say(ctx, `⚠️ Use *${ctx.prefix}adm @pessoa* ou responda à mensagem dela.`);
      if (!(await requireBotAdmin(ctx))) return;
      const promoted = await performGroupAction(ctx, 'promover a pessoa a admin', async () => {
        await ctx.transport.updateGroupParticipants(ctx.groupJid, [target], 'promote');
      });
      if (promoted) {
        return ctx.transport.sendText(ctx.groupJid, `✅ ${mentionText(target)} agora é admin.`, [target]);
      }
    },
    async rebaixar(ctx, _args = []) {
      if (!(await requireModerationPermission(ctx))) return;
      const target = moderationTarget(ctx);
      if (!target) return say(ctx, `⚠️ Use *${ctx.prefix}rebaixar @pessoa* ou responda à mensagem dela.`);
      if (!(await requireBotAdmin(ctx))) return;
      const demoted = await performGroupAction(ctx, 'remover o cargo de admin', async () => {
        await ctx.transport.updateGroupParticipants(ctx.groupJid, [target], 'demote');
      });
      if (demoted) {
        return ctx.transport.sendText(ctx.groupJid, `✅ O cargo de admin de ${mentionText(target)} foi removido.`, [target]);
      }
    },
    async apagar(ctx) {
      if (!(await requireModerationPermission(ctx))) return;
      if (!ctx.quotedKey) return say(ctx, `⚠️ Responda à mensagem que deseja apagar com *${ctx.prefix}apagar*.`);
      if (!(await requireBotAdmin(ctx))) return;
      const deleted = await performGroupAction(ctx, 'apagar a mensagem', async () => {
        await ctx.transport.deleteMessage(ctx.groupJid, ctx.quotedKey);
      });
      if (deleted) return say(ctx, '🗑️ Mensagem apagada para todos.');
    },
    async todos(ctx, args = []) {
      if (!(await requireModerationPermission(ctx))) return;
      if (typeof ctx.transport.getGroupMetadata !== 'function') {
        return say(ctx, '⚠️ Não consegui carregar os membros do grupo.');
      }
      try {
        const metadata = await ctx.transport.getGroupMetadata(ctx.groupJid);
        const participants = [...new Set((metadata.participants ?? [])
          .map((participant) => participant.id ?? participant.jid ?? participant.lid)
          .filter(Boolean))];
        if (!participants.length) return say(ctx, '⚠️ Não encontrei membros para mencionar.');
        const message = args.join(' ').trim();
        const text = `📢 *Aviso para todos*\n${message ? `\n${message}\n` : ''}\n${participants.map(mentionText).join(' ')}`;
        return ctx.transport.sendText(ctx.groupJid, text, participants);
      } catch (error) {
        log.error(`[${ctx.groupJid}] falha ao carregar membros para mencionar todos: ${errMsg(error)}`);
        return say(ctx, '⚠️ Não consegui carregar os membros do grupo para mencionar todos.');
      }
    },
    async regras(ctx) {
      if (!(await requireModerationPermission(ctx))) return;
      const rules = db.getGroupRules(ctx.groupJid);
      return say(ctx, rules ? `📜 *Regras do grupo*\n\n${rules}` : '📜 Ainda não há regras definidas para este grupo.');
    },
    async setregras(ctx, _args = [], rawText = '') {
      if (!(await requireModerationPermission(ctx))) return;
      const rules = rawText.trim();
      if (!rules) return say(ctx, `⚠️ Uso: *${ctx.prefix}setregras <texto das regras>*.`);
      db.setGroupRules(ctx.groupJid, rules);
      return say(ctx, '✅ Regras do grupo atualizadas.');
    },
    async ajuda(ctx) {
      const p = ctx.prefix;
      const ownerSection = isOwner(ctx)
        ? `\n\n👑 *Dono do Bot*\n` +
          `• ${p}darvip @pessoa — concede VIP\n` +
          `• ${p}remvip @pessoa — remove VIP\n` +
          `• ${p}dar @pessoa <moedas> [xp] — adiciona moedas e/ou XP`
        : '';
      await say(
        ctx,
        `📖 *Ajuda do Pisholau*\n\n` +
          `*🎮 Jogos*\n` +
          `_Cooperativos:_\n` +
          `• ${p}forca — descubram a palavra juntos, letra por letra\n` +
          `• ${p}gartic — acertem desenhos até o tempo acabar\n` +
          `• ${p}bandeira (${p}bandeiras/${p}flag/${p}flags) — acertem bandeiras\n` +
          `_Individuais:_\n` +
          `• ${p}termo — descubra a palavra de 5 letras em 6 tentativas\n` +
          `• ${p}showdomilhao (${p}show/${p}milhao) — 16 perguntas até R$ 1 milhão\n` +
          `_Partida:_\n` +
          `• ${p}dica — pede uma dica · ${p}pular — pula a rodada\n` +
          `• ${p}parar — encerra a partida · ${p}jogos — lista detalhada\n\n` +
          `*🖼️ Figurinhas*\n` +
          `• ${p}fig [modo] (${p}s/${p}sticker) — cria figurinha (\`crop\` padrão)\n` +
          `• ${p}figsom [modo] — figurinha de vídeo com som (até 10s)\n` +
          `• [modo]: \`inteiro\`, \`esticar\` ou \`crop\`\n` +
          `• ${p}renomear / ${p}rename — muda \`Pacote | Autor\` da figurinha\n\n` +
          `*💰 Economia & Loja*\n` +
          `• ${p}daily / ${p}diario — resgata moedas diárias\n` +
          `• ${p}money / ${p}dinheiro — consulta seu saldo\n` +
          `• ${p}pagar @pessoa <valor> — transfere moedas\n` +
          `• ${p}loja — lista os itens à venda\n` +
          `• ${p}comprar <id> — compra um item da loja\n` +
          `• ${p}ver <tema> — pré-visualiza um tema do perfil\n` +
          `• ${p}inventario / ${p}mochila — suas fichas de dica e pulo\n\n` +
          `*👤 Perfil & Ranking*\n` +
          `• ${p}perfil [@pessoa] — mostra seu card e estatísticas\n` +
          `• ${p}bio <texto|limpar> — define ou apaga sua bio\n` +
          `• ${p}temas — lista temas, preços e temas desbloqueados\n` +
          `• ${p}tema <id> — equipa um tema grátis ou comprado\n` +
          `• ${p}equipar <id|default> — reequipa um background salvo anteriormente\n` +
          `• ${p}ranking [jogo] — ranking geral ou por jogo\n` +
          `• ${p}recorde [jogo] — recordes de Gartic e Bandeira\n` +
          `• ${p}vip — vê benefícios VIP\n` +
          `• ${p}bgcustom — define background personalizado (VIP)\n\n` +
          `*🛡️ Moderação / Admin*\n` +
          `• ${p}advertir @pessoa [motivo] — adiciona advertência; 3/3 remove se o bot for admin\n` +
          `• ${p}limparadv / ${p}removeradv @pessoa — zera advertências\n` +
          `• ${p}ban @pessoa — remove do grupo\n` +
          `• ${p}fechar / ${p}abrir — restringe mensagens a admins ou libera para todos\n` +
          `• ${p}adm / ${p}rebaixar @pessoa — promove ou remove o cargo de admin\n` +
          `• ${p}apagar — apaga a mensagem respondida para todos\n` +
          `• ${p}todos [mensagem] / ${p}marcar — menciona todos os membros\n` +
          `• ${p}regras / ${p}setregras <texto> — consulta ou define as regras\n` +
          `• ${p}config — mostra as configurações atuais\n` +
          `• ${p}prefixo <novo> — altera o prefixo do bot\n` +
          `• ${p}jogos on/off — libera/desativa todos os jogos\n` +
          `• ${p}individuais on/off — liga/desliga jogos individuais (Termo e Show do Milhão)\n` +
          `• ${p}coop on/admin/off — libera, restringe a admins ou desativa Forca, Gartic e Bandeiras\n` +
          `• ${p}ia on/off — liga/desliga a IA neste grupo\n\n` +
          `*ℹ️ Sistema*\n` +
          `• ${p}ajuda / ${p}help / ${p}menu — mostra esta mensagem\n` +
          `• ${p}ping — verifica se o bot está online\n` +
          `• ${p}id — mostra IDs do chat e do usuário` +
          ownerSection,
      );
    },
    async ping(ctx) {
      const startedAt = performance.now();
      const messageKey = await ctx.transport.sendTextAndGetKey(ctx.groupJid, '🏓 Calculando ping...');
      if (!messageKey) return;

      const latency = (performance.now() - startedAt).toFixed(1);
      await ctx.transport.editText(
        ctx.groupJid,
        messageKey,
        `🏓 Pong! • Latência: *${latency} ms* • Online há *${formatUptime(process.uptime())}*`,
      );
    },
    async id(ctx) {
      const userJid = ctx.mentionedJids?.[0] ?? ctx.repliedJid ?? ctx.senderJid;
      await say(ctx, `🆔 ID do chat: \`${ctx.groupJid}\`\n👤 ID do usuário: \`${userJid}\``);
    },
  };

  // Aliases de !ajuda
  globalCommands.help = globalCommands.ajuda;
  globalCommands.menu = globalCommands.ajuda;
  globalCommands.profile = globalCommands.perfil;
  globalCommands.dinheiro = globalCommands.money;
  globalCommands.diario = globalCommands.daily;
  globalCommands.mochila = globalCommands.inventario;
  globalCommands.removeradv = globalCommands.limparadv;
  globalCommands.marcar = globalCommands.todos;
  globalCommands.s = globalCommands.fig;
  globalCommands.sticker = globalCommands.fig;
  globalCommands.rename = globalCommands.renomear;

  async function handleCommand(ctx, text) {
    const commandText = text.slice(ctx.prefix.length).trim();
    const [raw = '', ...args] = commandText.split(/\s+/);
    const cmd = raw.toLowerCase();

    const global = Object.hasOwn(globalCommands, cmd) ? globalCommands[cmd] : undefined;
    const startGame = startCommands.get(cmd);
    const candidates = gameCommands.get(cmd) ?? [];
    const activeNow = gameManager.get(ctx.groupJid, ctx.senderJid);
    // Escolhe o jogo da partida ativa; sem partida, usa o primeiro (só para a mensagem de "não há partida").
    const inGame = candidates.find((g) => g.type === activeNow?.type) ?? candidates[0];

    // !parar tem comportamento proprio em alguns jogos (ex.: o Show do Milhao permite
    // que o jogador da partida pare sem precisar de privilegios de admin).
    if (cmd === 'parar') {
      let stopping = activeNow;
      if (!stopping && await isAdmin(ctx)) stopping = gameManager.get(ctx.groupJid);
      if (stopping) {
        const game = byType.get(stopping.type);
        const allowed = stopping.mode === 'solo' && stopping.ownerId === ctx.senderJid
          ? true
          : await isAdmin(ctx);
        if (!allowed) {
          return say(
            ctx,
            stopping.mode === 'solo'
              ? '🔒 Só quem iniciou a partida ou um admin do grupo pode encerrá-la.'
              : '🔒 Só admins do grupo podem encerrar a partida.',
          );
        }
        if (game?.onStop) return game.onStop(ctx, stopping);
        stopping.end();
        return say(ctx, '🛑 Partida encerrada.');
      }
    }

    if (!global && !startGame && !inGame) {
      // Permite palpitar usando "!palavra" (útil para testar no próprio número com ALLOW_SELF_COMMANDS)
      const active = gameManager.get(ctx.groupJid, ctx.senderJid);
      if (active && (active.mode !== 'solo' || active.ownerId === ctx.senderJid)) {
        const guessText = text.slice(ctx.prefix.length).trim();
        if (guessText) {
          await byType.get(active.type)?.onMessage?.({ ...ctx, text: guessText }, active);
        }
      }
      return;
    }
    if (rateLimited(ctx)) return;

    if (global) {
      const rawArgs = ['bio', 'setregras'].includes(cmd)
        ? commandText.slice(raw.length).trim()
        : undefined;
      return global(ctx, args, rawArgs);
    }

    const active = gameManager.get(ctx.groupJid, ctx.senderJid);

    // Comando que inicia partida (ex.: !gartic)
    if (startGame) {
      const settings = ctx.groupSettings;
      if (ctx.isGroup) {
        const coopMode = getCoopMode(settings);
        const individualsEnabled = Boolean(settings.allow_individual);
        if (coopMode === 'off' && !individualsEnabled) {
          return say(ctx, gameStartBlockedMessage(ctx, startGame.mode));
        }
        if (startGame.mode === 'solo' && !individualsEnabled) {
          return say(ctx, gameStartBlockedMessage(ctx, startGame.mode));
        }
        if (startGame.mode === 'coop' && coopMode === 'off') {
          return say(ctx, gameStartBlockedMessage(ctx, startGame.mode));
        }
        if (startGame.mode === 'coop' && coopMode === 'admin' && !(await isAdmin(ctx))) {
          return say(ctx, gameStartBlockedMessage(ctx, startGame.mode));
        }
      }
      const cooperative = gameManager.getCooperative(ctx.groupJid);
      if (startGame.mode === 'solo' && cooperative) {
        const name = byType.get(cooperative.type)?.name ?? cooperative.type;
        return say(ctx, `⚠️ Há uma partida cooperativa de *${name}* em andamento. Aguarde ela terminar para iniciar um jogo individual.`);
      }
      const playerSession = gameManager.getPlayerSession(ctx.groupJid, ctx.senderJid);
      if (startGame.mode === 'solo' && playerSession) {
        const name = byType.get(playerSession.type)?.name ?? playerSession.type;
        return say(ctx, `⚠️ Já existe uma partida de *${name}* em andamento. Use *${ctx.prefix}parar* para encerrar.`);
      }
      // Revalida a exclusividade cooperativa/individual depois de eventuais awaits de permissão.
      if (startGame.mode === 'coop' && gameManager.has(ctx.groupJid)) {
        const running = gameManager.get(ctx.groupJid);
        const name = byType.get(running.type)?.name ?? running.type;
        return say(ctx, `⚠️ Já existe uma partida de *${name}* em andamento neste grupo.`);
      }
      const session = gameManager.create(ctx.groupJid, startGame.type, {
        mode: startGame.mode,
        ownerId: startGame.mode === 'solo' ? ctx.senderJid : null,
      });
      if (!session) {
        const runningCoop = gameManager.getCooperative(ctx.groupJid);
        if (startGame.mode === 'solo' && runningCoop) {
          const name = byType.get(runningCoop.type)?.name ?? runningCoop.type;
          return say(ctx, `⚠️ Há uma partida cooperativa de *${name}* em andamento. Aguarde ela terminar para iniciar um jogo individual.`);
        }
        return say(ctx, '⚠️ Você já tem uma partida em andamento neste grupo.');
      }
      session.ctx = ctx;
      try {
        await startGame.start(ctx, session, args);
      } catch (e) {
        log.error(`[${ctx.groupJid}] falha ao iniciar ${startGame.type}: ${errMsg(e)}`);
        session.end();
        await say(ctx, '😕 Ocorreu um erro ao iniciar o jogo. Tente novamente.');
      }
      return;
    }

    if (inGame?.commandsWithoutSession?.includes(cmd) && (!active || active.type !== inGame.type)) {
      return inGame.onCommand(ctx, cmd, null, args);
    }

    // Comando de jogo em andamento (ex.: !dica, !pular)
    if (
      !active &&
      ['dica', 'pular'].includes(cmd) &&
      candidates.some((game) => game.type === 'gartic' || game.type === 'bandeira')
    ) {
      return say(ctx, 'Não há nenhuma partida de Gartic ou Bandeira em andamento no momento.');
    }
    if (!active || active.type !== inGame.type) {
      return say(ctx, `Não há partida de *${inGame.name}* em andamento. Use *${ctx.prefix}${inGame.startCommands[0]}* para começar.`);
    }
    if (active.mode === 'solo' && active.ownerId !== ctx.senderJid) return;
    await inGame.onCommand(ctx, cmd, active, args);
  }

  /** Ponto de entrada: chamado para cada mensagem de texto recebida. */
  async function handle(rawCtx) {
    const startedAt = rawCtx.receivedAt ?? performance.now();
    let commandName = null;
    try {
      // if (!rawCtx.isGroup) return; // v1: apenas grupos
      const activePrefix =
        rawCtx.isGroup ? db.getGroupPrefix(rawCtx.groupJid) ?? prefix : prefix;
      const groupSettings = rawCtx.isGroup
        ? db.getGroupSettings(rawCtx.groupJid)
        : {
            prefix: null,
            allow_individual: 1,
            coop_admin_only: 0,
            coop_enabled: 1,
            games_enabled: 1,
            ai_enabled: 1,
          };
      const ctx = { ...rawCtx, db, gameManager, prefix: activePrefix, groupSettings, startedAt };
      const pushName = typeof ctx.senderName === 'string' ? ctx.senderName.trim() : '';
      if (pushName && !(ctx.senderJid.endsWith('@lid') && pushName === jidToNumber(ctx.senderJid))) {
        db.setUserName(ctx.senderJid, pushName);
      }
      const text = (ctx.text ?? '').trim();
      if (!text) return;

      if (text.startsWith(activePrefix)) {
        commandName = text.split(/\s+/)[0];
        return await handleCommand(ctx, text);
      }

      const history = ctx.isGroup
        ? (ctx.isBotMentioned || ctx.isReplyToBot ? getRecentChatMessages(ctx.groupJid) : [])
        : getRecentChatMessages(ctx.groupJid);
      const sender = ctx.fromMe
        ? 'Pisholau'
        : ctx.senderName?.trim() || jidToNumber(ctx.senderJid);
      rememberChatMessage(ctx.groupJid, sender, text);

      // Mensagem comum: se há partida ativa, é um possível palpite.
      const gameWasActive = ctx.isGroup && gameManager.has(ctx.groupJid);
      const session = gameManager.get(ctx.groupJid, ctx.senderJid);
      if (session && (session.mode !== 'solo' || session.ownerId === ctx.senderJid)) {
        await byType.get(session.type)?.onMessage?.(ctx, session);
      }

      if (ctx.isGroup && !ctx.fromMe && !gameWasActive) {
        const reply = await autoResponder.getReply(ctx.groupJid, text);
        if (reply) {
          await ctx.transport.sendText(ctx.groupJid, reply);
          return;
        }
      }

      if (
        ctx.isGroup &&
        ctx.groupSettings.ai_enabled &&
        !session &&
        (ctx.isBotMentioned || ctx.isReplyToBot)
      ) {
        void respondToBotInteraction(ctx, history).catch((e) => {
          log.error(`[${ctx.groupJid}] falha ao responder menção: ${errMsg(e)}`);
        });
        return;
      }

      if (!ctx.isGroup && !session) {
        const isFirstInteraction = claimPrivateIntroduction(ctx.senderJid);
        void respondToPrivateMessage(ctx, history, isFirstInteraction).catch((error) => {
          log.error(`[${ctx.groupJid}] falha ao responder no PV: ${errMsg(error)}`);
        });
        return;
      }

      // Menção ao bot (que não seja reply para uma partida ativa): apresenta-se.
      if (
        ctx.isBotMentioned &&
        (!ctx.isGroup || ctx.groupSettings.ai_enabled) &&
        !(session && ctx.isReplyToBot)
      ) await introduce(ctx);
    } catch (e) {
      if (commandName) {
        log.error(`[${rawCtx.groupJid}] falha ao processar ${commandName}: ${errMsg(e)}`);
      } else {
        log.error(`erro no router: ${errMsg(e)}`);
      }
    }
  }

  return { handle, reprocessPendingAiMentions };
}
