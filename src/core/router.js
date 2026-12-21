// Router: interpreta comandos e despacha para o jogo certo.
// Não conhece Baileys — recebe um `ctx` já montado pela camada de conexão (ou pelo mock):
//   { transport, groupJid, senderJid, senderName, text, key, isGroup }
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
import { generateProfileCard } from '../utils/profileCard.js';

const DEFAULT_AVATAR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../assets/default-avatar.png');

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
  const privateIntroductionCooldownMs = 60 * 60 * 1000;
  const lastPrivateIntroductionAt = new Map();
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

  async function introduceInPrivate(ctx) {
    const now = Date.now();
    if (now - (lastPrivateIntroductionAt.get(ctx.senderJid) ?? 0) < privateIntroductionCooldownMs) return;
    lastPrivateIntroductionAt.set(ctx.senderJid, now);
    if (lastPrivateIntroductionAt.size > 5000) {
      for (const [jid, time] of lastPrivateIntroductionAt) {
        if (now - time > privateIntroductionCooldownMs) lastPrivateIntroductionAt.delete(jid);
      }
    }
    await ctx.transport.sendText(
      ctx.groupJid,
      `👋 Oi! Eu sou o *Pisholau*, seu bot de minigames. 🎮\n` +
        `Para começar, experimente *${ctx.prefix}jogos*, *${ctx.prefix}ajuda*, *${ctx.prefix}ranking* ou *${ctx.prefix}recorde*.`,
    );
  }

  // ---- Comandos globais ----
  const globalCommands = {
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
      const name = profile.user_name || (userId === ctx.senderJid ? ctx.senderName : null) || jidToNumber(userId);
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
      } catch {
        log.warn(`[${ctx.groupJid}] foto de perfil indisponível; usando avatar padrão.`);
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
    async parar(ctx) {
      const session = gameManager.get(ctx.groupJid);
      if (!session) return say(ctx, 'Não há nenhuma partida em andamento. 🙂');

      const allowed = session.mode === 'solo' && session.ownerId === ctx.senderJid
        ? true
        : await isAdmin(ctx);
      if (!allowed) return say(ctx, '🔒 Só admins do grupo podem encerrar a partida.');

      const game = byType.get(session.type);
      if (game?.onStop) return game.onStop(ctx, session); // o jogo fecha a partida (ranking final, recorde...)
      session.end();
      await say(ctx, '🛑 Partida encerrada.');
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
      const recordGameNames = recordGames.map((g) => g.name).join(' e ') || 'nenhum jogo no momento';
      await say(
        ctx,
        `📖 *Ajuda do Pisholau*\n\n` +
          `*🎮 Jogos*\n${gameSections(ctx)}\n\n` +
          `*🕹️ Durante a partida*\n` +
          `• ${ctx.prefix}dica — pede a próxima dica\n` +
          `• ${ctx.prefix}pular — pula a rodada\n` +
          `• ${ctx.prefix}parar — encerra a partida (iniciador em individuais; admins nos demais)\n\n` +
          `*📊 Ranking & Estatísticas*\n` +
          `• ${ctx.prefix}ranking [jogo] — top 10 por jogo; acertos em Gartic/Bandeiras, vitórias nos demais\n` +
          `• ${ctx.prefix}perfil [@pessoa] — consulta seu perfil ou o de uma pessoa mencionada\n` +
          `• ${ctx.prefix}bio <texto> — define sua bio (até 60 caracteres); use *${ctx.prefix}bio limpar* para remover\n` +
          `• ${ctx.prefix}recorde [jogo] — recordes de ${recordGameNames}\n\n` +
          `*⚙️ Utilidades*\n` +
          `• ${ctx.prefix}prefixo [novo] — consulta ou altera o prefixo (alteração só por admins do grupo)\n` +
          `${configurationCommands(ctx.prefix)}\n` +
          `• ${ctx.prefix}ping — status do bot\n` +
          `• ${ctx.prefix}id — mostra o ID deste chat\n` +
          `• ${ctx.prefix}ajuda (${ctx.prefix}help / ${ctx.prefix}menu) — esta mensagem`,
      );
    },
    async ping(ctx) {
      const latency = Math.max(0, Date.now() - (ctx.startedAt ?? Date.now()));
      await say(ctx, `🏓 Pong! *${latency}ms* • Online há *${formatUptime(process.uptime())}*`);
    },
    async id(ctx) {
      await say(ctx, `🆔 ID deste chat: \`${ctx.groupJid}\``);
    },
  };

  // Aliases de !ajuda
  globalCommands.help = globalCommands.ajuda;
  globalCommands.menu = globalCommands.ajuda;
  globalCommands.profile = globalCommands.perfil;

  async function handleCommand(ctx, text) {
    const [raw = '', ...args] = text.slice(ctx.prefix.length).trim().split(/\s+/);
    const cmd = raw.toLowerCase();

    const global = globalCommands[cmd];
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
      if (active) {
        const name = byType.get(active.type)?.name ?? active.type;
        return say(ctx, `⚠️ Já existe uma partida de *${name}* em andamento. Use *${ctx.prefix}parar* para encerrar.`);
      }
      const session = gameManager.create(ctx.groupJid, startGame.type);
      session.mode = startGame.mode;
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
    if (!active || active.type !== inGame.type) {
      return say(ctx, `Não há partida de *${inGame.name}* em andamento. Use *${ctx.prefix}${inGame.startCommands[0]}* para começar.`);
    }
    if (active.mode === 'solo' && active.ownerId !== ctx.senderJid) return;
    await inGame.onCommand(ctx, cmd, active, args);
  }

  /** Ponto de entrada: chamado para cada mensagem de texto recebida. */
  async function handle(rawCtx) {
    const startedAt = Date.now();
    try {
      // if (!rawCtx.isGroup) return; // v1: apenas grupos
      const activePrefix =
        rawCtx.isGroup ? db.getGroupPrefix(rawCtx.groupJid) ?? prefix : prefix;
      const groupSettings = rawCtx.isGroup
        ? db.getGroupSettings(rawCtx.groupJid)
        : { prefix: null, allow_individual: 1, coop_admin_only: 0 };
      const ctx = { ...rawCtx, db, gameManager, prefix: activePrefix, groupSettings, startedAt };
      const text = (ctx.text ?? '').trim();
      if (!text) return;

      if (text.startsWith(activePrefix)) return await handleCommand(ctx, text);

      // Mensagem comum: se há partida ativa, é um possível palpite.
      const session = gameManager.get(ctx.groupJid);
      if (session && (session.mode !== 'solo' || session.ownerId === ctx.senderJid)) {
        await byType.get(session.type)?.onMessage?.(ctx, session);
      }

      // No PV, apresenta-se uma vez por contato a cada hora; comandos seguem o fluxo normal.
      if (!ctx.isGroup) await introduceInPrivate(ctx);

      // Menção ao bot (que não seja reply para uma partida ativa): apresenta-se.
      if (ctx.isBotMentioned && !(session && ctx.isReplyToBot)) await introduce(ctx);
    } catch (e) {
      log.error(`erro no router: ${errMsg(e)}`);
    }
  }

  return { handle };
}
