// Router: interpreta comandos e despacha para o jogo certo.
// Não conhece Baileys — recebe um `ctx` já montado pela camada de conexão (ou pelo mock):
//   { transport, groupJid, senderJid, senderName, text, key, isGroup }
import { access, mkdir, writeFile } from 'node:fs/promises';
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
import {
  claimPrivateIntroduction,
  completePrivateIntroduction,
  getRecentChatMessages,
  rememberChatMessage,
  releasePrivateIntroduction,
} from '../services/aiContext.js';

const senderIds = (ctx) => [ctx.senderJid, ...(ctx.senderAltJids ?? [])];
const isOwner = (ctx) => Boolean(OWNER_JID) && senderIds(ctx).includes(OWNER_JID);
const isVip = (ctx, db) => senderIds(ctx).some((id) => hasVipAccess(db, id));

const ASSETS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../assets');
const DEFAULT_AVATAR = path.join(ASSETS_DIR, 'default-avatar.png');
const BACKGROUNDS_DIR = path.join(ASSETS_DIR, 'backgrounds');
const MAX_BACKGROUND_SIZE = 1800; // o card desenha o fundo em 900x260

async function fileExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export function createRouter({ games, gameManager, db, prefix = '!', cooldownMs = 2000 }) {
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
  async function respondToBotInteraction(ctx, history) {
    const text = ctx.quotedText
      ? `Mensagem citada: ${ctx.quotedText}\nMensagem atual: ${ctx.text}`
      : ctx.text;
    const reply = await generateReply({
      text,
      userId: ctx.senderJid,
      sender: ctx.senderName?.trim() || jidToNumber(ctx.senderJid),
      prefix: ctx.prefix,
      history,
    });
    if (reply) await ctx.transport.sendText(ctx.groupJid, reply, [], ctx.msg);
  }
  async function respondToPrivateMessage(ctx, history, isFirstInteraction) {
    try {
      const reply = await generateReply({
        text: ctx.text,
        userId: ctx.senderJid,
        sender: ctx.senderName?.trim() || jidToNumber(ctx.senderJid),
        prefix: ctx.prefix,
        history,
      });
      const introduction =
        `👋 oi! sou o pisholau, um bot focado em minigames no whatsapp. ` +
        `tem forca, gartic, termo, adivinhe a bandeira e show do milhão 🎮\n` +
        `posso ajudar com os jogos, comandos ou só conversar por aqui`;
      const message = isFirstInteraction
        ? [introduction, reply].filter(Boolean).join('\n\n')
        : reply;
      if (!message) {
        if (isFirstInteraction) releasePrivateIntroduction(ctx.senderJid);
        return;
      }

      const sent = await ctx.transport.sendText(ctx.groupJid, message, [], ctx.msg);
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
    `• ${prefix}individuais on/off — permite ou bloqueia novos jogos individuais\n` +
    `• ${prefix}coop admin/todos — restringe jogos cooperativos a admins ou libera para todos`;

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
      `👋 Oi! Eu sou o *Pisholau*, o bot de minigames do grupo. 🎮\n` +
        `Mande *${ctx.prefix}ajuda* para ver meus comandos e jogos.`,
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
    async jogos(ctx) {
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
          themeId: profile.equipped_theme,
        });
        await ctx.transport.sendImage(ctx.groupJid, card, message.text, message.mentions);
      } catch (error) {
        log.warn(`[${ctx.groupJid}] falha ao gerar card do perfil; usando avatar padrão (${errMsg(error)}).`);
        await ctx.transport.sendImage(ctx.groupJid, DEFAULT_AVATAR, message.text, message.mentions);
      }
    },
    async bio(ctx, args = []) {
      const currentBio = db.getBio(ctx.groupJid, ctx.senderJid);
      const text = args.join(' ').replace(/\s+/gu, ' ').trim();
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
      const characters = Array.from(text);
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
          `Benefícios atuais: usar um background personalizado no perfil com *${ctx.prefix}bgcustom*, sem precisar comprar na loja.\n\n` +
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
      const backgrounds = shopItems
        .filter(({ type }) => type === 'bg')
        .map(({ id, name, price }) =>
          `• *${id}* — ${name} · ${ownedItems.has(id) ? '✅ Comprado' : `🪙 ${price} moedas`}`,
        )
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
        `*🎨 Backgrounds de perfil*\n${backgrounds}\n\n` +
        `*🎮 Itens para jogos*\n${consumables}\n\n` +
        `*Ajuda*\n` +
        `· Pré-visualizar fundo: ${ctx.prefix}ver <id>\n` +
        `· Comprar: ${ctx.prefix}comprar <id>\n` +
        `· Equipar fundo: ${ctx.prefix}equipar <id>`;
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
      if (item.type === 'consumable') {
        const quantity = db.getInventory(ctx.groupJid, ctx.senderJid)[item.inventoryKey];
        await say(
          ctx,
          `✅ Você comprou *${item.name}* e recebeu +1 ficha. 🎒 Total: *${quantity}* · 🪙 Saldo: *${db.getProfile(ctx.groupJid, ctx.senderJid).coins} moedas*.`,
        );
        return;
      }
      db.setEquippedBg(ctx.groupJid, ctx.senderJid, item.id);
      await say(ctx, `✅ Você comprou *${item.name}* e já equipou. 🪙 Saldo: *${db.getProfile(ctx.groupJid, ctx.senderJid).coins} moedas*.`);
    },
    async equipar(ctx, args = []) {
      const itemId = args[0]?.toLowerCase();
      if (itemId === 'default') {
        db.setEquippedBg(ctx.groupJid, ctx.senderJid, 'default');
        await say(ctx, '✅ Background padrão equipado.');
        return;
      }
      const item = shopItems.find(({ id }) => id === itemId);
      if (!item) {
        await say(ctx, `⚠️ Informe um ID válido ou *default*. Consulte a loja com *${ctx.prefix}loja*.`);
        return;
      }
      if (item.type !== 'bg') {
        await say(ctx, `⚠️ Esse item é usado durante os jogos e não pode ser equipado. Consulte *${ctx.prefix}inventario*.`);
        return;
      }
      if (!db.hasUserItem(ctx.groupJid, ctx.senderJid, item.id)) {
        await say(ctx, '🔒 Você precisa possuir esse item para equipá-lo.');
        return;
      }
      db.setEquippedBg(ctx.groupJid, ctx.senderJid, item.id);
      await say(ctx, `✅ *${item.name}* equipado no seu perfil.`);
    },
    async ver(ctx, args = []) {
      const itemId = args[0]?.toLowerCase();
      if (!itemId) {
        await say(ctx, `⚠️ Uso correto: *${ctx.prefix}ver <id>*.\nVeja as opções com *${ctx.prefix}loja*.`);
        return;
      }

      const isDefault = itemId === 'default';
      const item = isDefault ? null : shopItems.find(({ id, type }) => id === itemId && type === 'bg');
      if (!isDefault && !item) {
        await say(ctx, `🤔 ID inválido. Consulte os itens disponíveis com *${ctx.prefix}loja*.`);
        return;
      }

      const profile = db.getProfile(ctx.groupJid, ctx.senderJid);
      const level = getLevelProgress(profile.xp);
      const assetDirectory = BACKGROUNDS_DIR;
      const assetFile = isDefault ? 'default.png' : item.file;
      const assetExists = await fileExists(path.join(assetDirectory, assetFile));
      const card = await generateProfileCard({
        name: profile.user_name || ctx.senderName || jidToNumber(ctx.senderJid),
        avatarBufferOrUrl: DEFAULT_AVATAR,
        level: level.level,
        title: getLevelTitle(level.level),
        xp: profile.xp,
        xpPercent: level.progressPercent,
        coins: profile.coins,
        wins: profile.totalWins,
        bio: profile.bio,
        backgroundId: itemId,
        frameId: profile.equipped_frame,
        themeId: profile.equipped_theme,
      });

      const name = isDefault ? 'Background padrão' : item.name;
      const price = isDefault ? 'Grátis / Padrão' : `${item.price} moedas`;
      const ownership = isDefault
        ? '✅ Padrão'
        : db.hasUserItem(ctx.groupJid, ctx.senderJid, item.id)
          ? '✅ Comprado'
          : `Use *${ctx.prefix}comprar ${item.id}*`;
      const fallbackNote = assetExists ? '' : '\n⚠️ PNG ainda não disponível; exibindo a prévia padrão/fallback.';
      await ctx.transport.sendImage(
        ctx.groupJid,
        card,
        `🖼️ *Prévia do item*\n${name} (*${itemId}*)\nPreço: ${price}\n${ownership}${fallbackNote}`,
      );
    },
    async temas(ctx) {
      const equippedTheme = db.getEquippedTheme(ctx.groupJid, ctx.senderJid);
      const themes = Object.keys(CARD_THEMES)
        .map((themeId) => `• ${themeId}${themeId === equippedTheme ? ' — equipado' : ''}`)
        .join('\n');
      await say(ctx, `🎨 *Temas gratuitos do card de perfil*\n${themes}`);
    },
    async tema(ctx, args = []) {
      const themeId = args[0]?.toLowerCase();
      if (!themeId || !Object.hasOwn(CARD_THEMES, themeId)) {
        await say(
          ctx,
          `⚠️ Uso correto: *${ctx.prefix}tema <id>*.\nVeja os temas disponíveis com *${ctx.prefix}temas*.`,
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
      await say(
        ctx,
        `⚙️ *Configurações deste grupo*\n` +
          `🔤 Prefixo: *${ctx.prefix}*\n` +
          `👤 Jogos individuais: *${settings.allow_individual ? 'ligados' : 'desligados'}*\n` +
          `🤝 Jogos cooperativos: *${settings.coop_admin_only ? 'somente admins' : 'todos'}*`,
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
      await say(ctx, `✅ Novos jogos individuais ${value === 'on' ? 'ativados' : 'desativados'} neste grupo.`);
    },
    async coop(ctx, args = []) {
      if (!ctx.isGroup) return say(ctx, '🔒 Esta configuração só pode ser alterada em um grupo.');
      if (!(await isAdmin(ctx))) return say(ctx, '🔒 Apenas administradores do grupo podem alterar as configurações.');
      const value = args[0]?.toLowerCase();
      if (!['admin', 'todos'].includes(value)) {
        return say(ctx, `Use *${ctx.prefix}coop admin* ou *${ctx.prefix}coop todos*.`);
      }
      db.setGroupSettings(ctx.groupJid, { coop_admin_only: value === 'admin' ? 1 : 0 }, ctx.prefix);
      await say(
        ctx,
        `✅ Jogos cooperativos ${value === 'admin' ? 'restritos a admins' : 'liberados para todos'} neste grupo.`,
      );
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
          `• ${p}gartic — acertem desenhos até o tempo acabar\n` +
          `• ${p}bandeira (${p}bandeiras/${p}flag/${p}flags) — acertem bandeiras\n` +
          `_Individuais:_\n` +
          `• ${p}forca — adivinhe a palavra letra por letra\n` +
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
          `• ${p}ver <id> — pré-visualiza um background\n` +
          `• ${p}inventario / ${p}mochila — suas fichas de dica e pulo\n\n` +
          `*👤 Perfil & Ranking*\n` +
          `• ${p}perfil [@pessoa] — mostra seu card e estatísticas\n` +
          `• ${p}bio <texto|limpar> — define ou apaga sua bio\n` +
          `• ${p}temas — lista as cores/temas grátis do perfil\n` +
          `• ${p}tema <id> — troca a cor do seu perfil\n` +
          `• ${p}equipar <id|default> — equipa um background comprado\n` +
          `• ${p}ranking [jogo] — ranking geral ou por jogo\n` +
          `• ${p}recorde [jogo] — recordes de Gartic e Bandeira\n` +
          `• ${p}vip — vê benefícios VIP\n` +
          `• ${p}bgcustom — define background personalizado (VIP)\n\n` +
          `*🛡️ Admins do Grupo*\n` +
          `• ${p}config — mostra as configurações atuais\n` +
          `• ${p}prefixo <novo> — altera o prefixo do bot\n` +
          `• ${p}individuais on/off — liga/desliga jogos individuais\n` +
          `• ${p}coop admin/todos — define quem inicia Gartic/Bandeira\n\n` +
          `*ℹ️ Sistema*\n` +
          `• ${p}ajuda / ${p}help / ${p}menu — mostra esta mensagem\n` +
          `• ${p}ping — verifica se o bot está online\n` +
          `• ${p}id — mostra IDs do chat e do usuário` +
          ownerSection,
      );
    },
    async ping(ctx) {
      const latency = Math.max(0, Math.round(performance.now() - ctx.startedAt));
      const connected = typeof ctx.transport.isConnected === 'function'
        ? ctx.transport.isConnected()
        : null;
      const connectionStatus = connected === true
        ? 'conectado'
        : connected === false ? 'desconectado' : 'não informado';
      await say(
        ctx,
        `🏓 Pong! • Processamento: *${latency} ms* • WhatsApp: *${connectionStatus}* • Online há *${formatUptime(process.uptime())}*`,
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
  globalCommands.s = globalCommands.fig;
  globalCommands.sticker = globalCommands.fig;
  globalCommands.rename = globalCommands.renomear;

  async function handleCommand(ctx, text) {
    const [raw = '', ...args] = text.slice(ctx.prefix.length).trim().split(/\s+/);
    const cmd = raw.toLowerCase();

    const global = Object.hasOwn(globalCommands, cmd) ? globalCommands[cmd] : undefined;
    const startGame = startCommands.get(cmd);
    const candidates = gameCommands.get(cmd) ?? [];
    const activeNow = gameManager.get(ctx.groupJid);
    // Escolhe o jogo da partida ativa; sem partida, usa o primeiro (só para a mensagem de "não há partida").
    const inGame = candidates.find((g) => g.type === activeNow?.type) ?? candidates[0];

    // !parar tem comportamento proprio em alguns jogos (ex.: o Show do Milhao permite
    // que o jogador da partida pare sem precisar de privilegios de admin).
    if (cmd === 'parar' && activeNow) {
      const game = byType.get(activeNow.type);
      const allowed = activeNow.mode === 'solo' && activeNow.ownerId === ctx.senderJid
        ? true
        : await isAdmin(ctx);
      if (!allowed) {
        return say(
          ctx,
          activeNow.mode === 'solo'
            ? '🔒 Só quem iniciou a partida ou um admin do grupo pode encerrá-la.'
            : '🔒 Só admins do grupo podem encerrar a partida.',
        );
      }
      if (game?.onStop) return game.onStop(ctx, activeNow);
      activeNow.end();
      return say(ctx, '🛑 Partida encerrada.');
    }

    if (!global && !startGame && !inGame) {
      // Permite palpitar usando "!palavra" (útil para testar no próprio número com ALLOW_SELF_COMMANDS)
      const active = gameManager.get(ctx.groupJid);
      if (active && (active.mode !== 'solo' || active.ownerId === ctx.senderJid)) {
        const guessText = text.slice(ctx.prefix.length).trim();
        if (guessText) {
          await byType.get(active.type)?.onMessage?.({ ...ctx, text: guessText }, active);
        }
      }
      return;
    }
    if (rateLimited(ctx)) return;

    if (global) return global(ctx, args);

    const active = gameManager.get(ctx.groupJid);

    // Comando que inicia partida (ex.: !gartic)
    if (startGame) {
      const settings = ctx.groupSettings;
      if (ctx.isGroup && startGame.mode === 'solo' && !settings.allow_individual) {
        return say(ctx, '🚫 Os jogos individuais estão desativados neste grupo.');
      }
      if (ctx.isGroup && startGame.mode === 'coop' && settings.coop_admin_only && !(await isAdmin(ctx))) {
        return say(ctx, '🔒 Apenas admins podem iniciar jogos cooperativos neste grupo.');
      }
      // Relê após o await acima: outra mensagem pode ter iniciado uma partida.
      const running = gameManager.get(ctx.groupJid);
      if (running) {
        const name = byType.get(running.type)?.name ?? running.type;
        return say(ctx, `⚠️ Já existe uma partida de *${name}* em andamento. Use *${ctx.prefix}parar* para encerrar.`);
      }
      const session = gameManager.create(ctx.groupJid, startGame.type);
      session.mode = startGame.mode;
      session.ctx = ctx;
      if (startGame.mode === 'solo') session.ownerId = ctx.senderJid;
      try {
        await startGame.start(ctx, session, args);
      } catch (e) {
        log.error(`[${ctx.groupJid}] falha ao iniciar ${startGame.type}: ${errMsg(e)}`);
        session.end();
        await say(ctx, '😕 Ocorreu um erro ao iniciar o jogo. Tente novamente.');
      }
      return;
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
        : { prefix: null, allow_individual: 1, coop_admin_only: 0 };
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
      const session = gameManager.get(ctx.groupJid);
      if (session && (session.mode !== 'solo' || session.ownerId === ctx.senderJid)) {
        await byType.get(session.type)?.onMessage?.(ctx, session);
      }

      if (ctx.isGroup && !session && (ctx.isBotMentioned || ctx.isReplyToBot)) {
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
      if (ctx.isBotMentioned && !(session && ctx.isReplyToBot)) await introduce(ctx);
    } catch (e) {
      if (commandName) {
        log.error(`[${rawCtx.groupJid}] falha ao processar ${commandName}: ${errMsg(e)}`);
      } else {
        log.error(`erro no router: ${errMsg(e)}`);
      }
    }
  }

  return { handle };
}
