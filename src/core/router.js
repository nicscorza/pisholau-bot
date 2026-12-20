// Router: interpreta comandos e despacha para o jogo certo.
// Não conhece Baileys — recebe um `ctx` já montado pela camada de conexão (ou pelo mock):
//   { transport, groupJid, senderJid, senderName, text, key, isGroup }
import { log, errMsg } from './logger.js';
import { formatRanking, formatRecord } from './utils.js';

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
      const lines = games.map((g) => `• *${g.name}* — ${g.description} (${ctx.prefix}${g.startCommands[0]})`);
      await say(ctx, `🎮 *Jogos disponíveis no Pisholau*\n\n${lines.join('\n')}`);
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

      // Só admins do grupo podem encerrar (ctx.isAdmin é fornecido pela conexão/mock).
      const allowed = ctx.isAdmin ? await ctx.isAdmin() : false;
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
    async ajuda(ctx) {
      const jogos = games.map((g) => `• ${ctx.prefix}${g.startCommands[0]} — ${g.description}`).join('\n');
      const recordGameNames = recordGames.map((g) => g.name).join(' e ') || 'nenhum jogo no momento';
      await say(
        ctx,
        `📖 *Ajuda do Pisholau*\n\n` +
          `*🎮 Jogos*\n${jogos}\n\n` +
          `*🕹️ Durante a partida*\n` +
          `• ${ctx.prefix}dica — pede a próxima dica\n` +
          `• ${ctx.prefix}pular — pula a rodada\n` +
          `• ${ctx.prefix}parar — encerra a partida (só admins)\n\n` +
          `*📊 Ranking & Estatísticas*\n` +
          `• ${ctx.prefix}ranking [jogo] — top 10 por jogo; acertos em Gartic/Bandeiras, vitórias nos demais\n` +
          `• ${ctx.prefix}recorde [jogo] — recordes de ${recordGameNames}\n\n` +
          `*⚙️ Utilidades*\n` +
          `• ${ctx.prefix}prefixo [novo] — consulta ou altera o prefixo (alteração só por admins do grupo)\n` +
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
    if (cmd === 'parar' && activeNow && inGame?.type === activeNow.type) {
      return inGame.onCommand(ctx, cmd, activeNow, args);
    }

    if (!global && !startGame && !inGame) {
    // Permite palpitar usando "!palavra" (útil para testar no próprio número com ALLOW_SELF_COMMANDS)
     const active = gameManager.get(ctx.groupJid);
     if (active) {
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
      if (active) {
        const name = byType.get(active.type)?.name ?? active.type;
        return say(ctx, `⚠️ Já existe uma partida de *${name}* em andamento. Use *${ctx.prefix}parar* para encerrar.`);
      }
      const session = gameManager.create(ctx.groupJid, startGame.type);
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
    await inGame.onCommand(ctx, cmd, active, args);
  }

  /** Ponto de entrada: chamado para cada mensagem de texto recebida. */
  async function handle(rawCtx) {
    const startedAt = Date.now();
    try {
      // if (!rawCtx.isGroup) return; // v1: apenas grupos
      const activePrefix =
        rawCtx.isGroup ? db.getGroupPrefix(rawCtx.groupJid) ?? prefix : prefix;
      const ctx = { ...rawCtx, db, gameManager, prefix: activePrefix, startedAt };
      const text = (ctx.text ?? '').trim();
      if (!text) return;

      if (text.startsWith(activePrefix)) return await handleCommand(ctx, text);

      // Mensagem comum: se há partida ativa, é um possível palpite.
      const session = gameManager.get(ctx.groupJid);
      if (session) await byType.get(session.type)?.onMessage?.(ctx, session);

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
