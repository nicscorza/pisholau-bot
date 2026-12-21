// Conexão com o WhatsApp (Baileys): autenticação por QR Code, reconexão e montagem do `ctx`.
// Isolar o Baileys aqui mantém o router e os jogos testáveis sem WhatsApp.
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadContentFromMessage,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  normalizeMessageContent,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { readFile } from 'node:fs/promises';
import { log, errMsg } from './logger.js';

const CONNECTED_RETRY_DELAY_MS = 2_500;
const CONNECTION_RETRY_TIMEOUT_MS = 7_000;
const CONNECTION_POLL_INTERVAL_MS = 200;
const MESSAGE_RETRY_CACHE_TTL_MS = 60 * 60 * 1_000;
const MESSAGE_RETRY_CACHE_MAX_ENTRIES = 10_000;
const DECRYPT_ERROR_LOG_INTERVAL_MS = 60 * 1_000;

export function createMessageRetryCounterCache() {
  const entries = new Map();
  let writes = 0;

  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= Date.now()) {
        entries.delete(key);
        return undefined;
      }
      return entry.value;
    },
    set(key, value) {
      if (++writes % 256 === 0) {
        const now = Date.now();
        for (const [entryKey, entry] of entries) {
          if (entry.expiresAt <= now) entries.delete(entryKey);
        }
      }
      if (!entries.has(key) && entries.size >= MESSAGE_RETRY_CACHE_MAX_ENTRIES) {
        entries.delete(entries.keys().next().value);
      }
      entries.set(key, { value, expiresAt: Date.now() + MESSAGE_RETRY_CACHE_TTL_MS });
      return true;
    },
    del(key) {
      return entries.delete(key) ? 1 : 0;
    },
  };
}

function createBaileysLogger(logLevel) {
  let lastDecryptErrorLogAt = 0;
  let suppressedDecryptErrors = 0;

  return pino({
    level: logLevel,
    hooks: {
      logMethod(args, method) {
        if (args[1] !== 'failed to decrypt message') return method.apply(this, args);

        const now = Date.now();
        if (now - lastDecryptErrorLogAt < DECRYPT_ERROR_LOG_INTERVAL_MS) {
          suppressedDecryptErrors++;
          return;
        }

        const suppressed = suppressedDecryptErrors;
        suppressedDecryptErrors = 0;
        lastDecryptErrorLogAt = now;
        const errorMessage = args[0]?.err?.message;
        return method.call(
          this,
          { error: typeof errorMessage === 'string' ? errorMessage : 'erro de descriptografia', suppressed },
          `falha ao descriptografar mensagem antiga${suppressed ? `; ${suppressed} erros semelhantes suprimidos` : ''}`,
        );
      },
    },
  });
}

function isTemporarySendError(error) {
  const statusCode = error?.output?.statusCode ?? error?.statusCode ?? error?.status;
  const code = error?.code ?? error?.output?.payload?.code;
  const message = errMsg(error);
  return [408, 428, 1006].includes(Number(statusCode))
    || [408, 428, 1006].includes(Number(code))
    || code === 'ETIMEDOUT'
    || code === 'ECONNRESET'
    || code === 'ECONNREFUSED'
    || code === 'EHOSTUNREACH'
    || code === 'ENETUNREACH'
    || code === 'EPIPE'
    || /timed?\s*out|timeout|connection\s+(?:closed|reset|lost)|socket\s+(?:closed|hang up)|\b(?:408|428|1006)\b/i.test(message);
}

async function waitBeforeRetry(isConnected) {
  const deadline = Date.now() + CONNECTION_RETRY_TIMEOUT_MS;
  if (isConnected()) {
    await new Promise((resolve) => setTimeout(resolve, CONNECTED_RETRY_DELAY_MS));
  }
  while (!isConnected() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, CONNECTION_POLL_INTERVAL_MS));
  }
}

async function sendWithRetry(label, send, isConnected) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await send();
      return true;
    } catch (error) {
      if (attempt === 0 && isTemporarySendError(error)) {
        log.warn(`${label}: falha temporária; aguardando reconexão antes do retry (${errMsg(error)})`);
        try {
          await waitBeforeRetry(isConnected);
        } catch (waitError) {
          log.error(`${label}: falha ao aguardar reconexão: ${errMsg(waitError)}`);
          return false;
        }
        continue;
      }
      log.error(`${label}: ${errMsg(error)}`);
      return false;
    }
  }
  return false;
}

/**
 * Transport = o que os jogos enxergam do WhatsApp. Recebe um getter para sempre usar o socket atual
 * (o socket muda a cada reconexão).
 */
export function createWhatsAppTransport(getSock, isConnected = () => true) {
  return {
    async sendText(jid, text, mentions = [], quoted = null) {
      return sendWithRetry('falha ao enviar texto', async () => {
        const options = quoted ? { quoted } : undefined;
        await getSock().sendMessage(jid, { text, mentions }, options);
      }, isConnected);
    },
    async sendImage(jid, filePath, caption, mentions = []) {
      return sendWithRetry('falha ao enviar imagem', async () => {
        const image = Buffer.isBuffer(filePath) ? filePath : await readFile(filePath);
        const message = { image, caption };
        if (mentions.length) message.mentions = mentions;
        await getSock().sendMessage(jid, message);
      }, isConnected);
    },
    async downloadImage(message) {
      const content = normalizeMessageContent(message?.message);
      const quoted = content?.extendedTextMessage?.contextInfo?.quotedMessage;
      const imageMessage = content?.imageMessage
        ?? normalizeMessageContent(quoted)?.imageMessage;
      if (!imageMessage) return null;
      const stream = await downloadContentFromMessage(imageMessage, 'image');
      const chunks = [];
      for await (const chunk of stream) chunks.push(chunk);
      return Buffer.concat(chunks);
    },
    async getProfilePictureUrl(jid) {
      return getSock().profilePictureUrl(jid, 'image');
    },
    async react(jid, key, emoji) {
      return sendWithRetry('falha ao reagir', async () => {
        await getSock().sendMessage(jid, { react: { text: emoji, key } });
      }, isConnected);
    },
  };
}

function extractText(msg) {
  const content = normalizeMessageContent(msg.message); // desembrulha efêmeras/viewOnce
  return content?.conversation ?? content?.extendedTextMessage?.text ?? content?.imageMessage?.caption ?? '';
}

const toSeconds = (ts) => (typeof ts === 'number' ? ts : (ts?.toNumber?.() ?? Number(ts) ?? 0));

export async function connectToWhatsApp({
  authDir,
  logLevel = 'silent',
  prefix,
  getGroupPrefix = () => null,
  allowSelfCommands,
  announceGroupId,
  onMessage,
}) {
  let sock = null;
  let stopped = false;
  let retries = 0;
  let reconnectTimer = null;
  let connectionOpen = false;
  let announcedOnline = false;
  const startedAt = Date.now() / 1000;
  const transport = createWhatsAppTransport(() => sock, () => connectionOpen);
  const msgRetryCounterCache = createMessageRetryCounterCache();
  const baileysLogger = createBaileysLogger(logLevel);
  const welcomed = new Map();
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));

  // Cache curto de metadados de grupo: evita chamar groupMetadata a cada !parar (rate limit).
  const groupCache = new Map();
  async function getGroupMeta(jid) {
    const hit = groupCache.get(jid);
    if (hit && Date.now() - hit.at < 60_000) return hit.meta;
    const meta = await sock.groupMetadata(jid);
    groupCache.set(jid, { at: Date.now(), meta });
    return meta;
  }

  const normJid = (j) => (j ? jidNormalizedUser(j) : null);

  /** O remetente é admin do grupo? Compara todas as formas de ID (@s.whatsapp.net e @lid). */
  async function isGroupAdmin(msg, senderJid) {
    if (msg.key.fromMe) return true; // o próprio dono do número do bot
    try {
      const mine = new Set(
        [msg.key.participant, msg.key.participantAlt, msg.key.participantPn, senderJid].map(normJid).filter(Boolean),
      );
      const meta = await getGroupMeta(msg.key.remoteJid);
      const p = meta.participants.find((x) => [x.id, x.lid, x.jid, x.phoneNumber].map(normJid).some((id) => id && mine.has(id)));
      return p?.admin === 'admin' || p?.admin === 'superadmin';
    } catch (e) {
      log.error(`falha ao checar admin: ${errMsg(e)}`); // na dúvida, nega
      return false;
    }
  }

  /** JIDs/LIDs normalizados do próprio bot. */
  const botIds = () => new Set([sock?.user?.id, sock?.user?.lid].map(normJid).filter(Boolean));

  /** Menção ao bot e reply a mensagem do bot, lidos do contextInfo. */
  function getBotInteraction(msg) {
    const info = normalizeMessageContent(msg.message)?.extendedTextMessage?.contextInfo;
    if (!info) return { isBotMentioned: false, isReplyToBot: false };
    const me = botIds();
    const isBotMentioned = (info.mentionedJid ?? []).some((j) => me.has(normJid(j)));
    const isReplyToBot = Boolean((info.stanzaId || info.quotedMessage) && info.participant && me.has(normJid(info.participant)));
    return { isBotMentioned, isReplyToBot };
  }

  function buildContext(msg) {
    if (!msg.message || !msg.key?.remoteJid) return null;
    const groupJid = msg.key.remoteJid;
    // if (!groupJid.endsWith('@g.us')) return null; // v1: só grupos
    const isGroup = groupJid.endsWith('@g.us');
    const activePrefix = isGroup ? getGroupPrefix(groupJid) ?? prefix : prefix;

    // Ignora histórico antigo entregue na reconexão.
    if (toSeconds(msg.messageTimestamp) < startedAt - 10) return null;

    const text = extractText(msg);
    if (!text) return null;

    // Anti-loop: mensagens do próprio número só valem como COMANDO e só no modo de teste.
    const fromMe = Boolean(msg.key.fromMe);
    if (fromMe && !(allowSelfCommands && text.trimStart().startsWith(activePrefix))) return null;

    const senderJid = fromMe
      ? jidNormalizedUser(sock.user.id)
      : (isGroup
          ? [msg.key.participant, msg.key.participantAlt, msg.key.participantPn].map(normJid).find(Boolean)
          : groupJid);
    if (!senderJid) {
      log.warn(`[${groupJid}] mensagem de grupo ignorada: participante sem JID identificável.`);
      return null;
    }

    return {
      transport,
      groupJid,
      senderJid,
      senderName: msg.pushName || null,
      mentionedJids: (normalizeMessageContent(msg.message)?.extendedTextMessage?.contextInfo?.mentionedJid ?? [])
        .map(normJid)
        .filter(Boolean),
      repliedJid: normJid(normalizeMessageContent(msg.message)?.extendedTextMessage?.contextInfo?.participant),
      text,
      key: msg.key,
      msg,
      raw: msg,
      isGroup,
      ...getBotInteraction(msg),
      isAdmin: () => (isGroup ? isGroupAdmin(msg, senderJid) : true),
    };
  }

  async function start() {
    const currentSock = makeWASocket({
      version,
      auth: state,
      logger: baileysLogger,
      browser: Browsers.ubuntu('Pisholau'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      msgRetryCounterCache,
      getMessage: async () => undefined,
    });
    sock = currentSock;

    currentSock.ev.on('creds.update', saveCreds);

    currentSock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      if (sock !== currentSock) return;
      if (qr) {
        log.info('Escaneie o QR Code abaixo (WhatsApp > Aparelhos conectados):');
        qrcode.generate(qr, { small: true });
      }
      if (connection === 'open') {
        connectionOpen = true;
        retries = 0;
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        log.info(`Conectado ao WhatsApp como ${jidNormalizedUser(sock.user.id)}`);
        if (announceGroupId && !announcedOnline) {
          announcedOnline = true;
          await transport.sendText(
            announceGroupId,
            `🟢 Pisholau está online! Mande \`${getGroupPrefix(announceGroupId) ?? prefix}ajuda\` para ver as opções.`,
          );
        }
      }
      if (connection === 'close') {
        connectionOpen = false;
        if (stopped) {
          currentSock.ev.removeAllListeners();
          return;
        }
        const code = lastDisconnect?.error?.output?.statusCode;
        if (code === DisconnectReason.loggedOut) {
          log.error(`Sessão encerrada pelo WhatsApp. Apague a pasta "${authDir}" e reinicie para novo QR Code.`);
          currentSock.ev.removeAllListeners();
          return;
        }
        // 515 (restartRequired) é normal logo após o pareamento: reconecta na hora.
        const delay = code === DisconnectReason.restartRequired ? 0 : Math.min(30_000, 2_000 * 2 ** retries++);
        log.warn(`Conexão fechada (código ${code ?? '?'}). Reconectando em ${Math.round(delay / 1000)}s...`);
        if (!reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            start().catch((e) => log.error(`falha ao reconectar: ${errMsg(e)}`));
          }, delay);
        }
        currentSock.ev.removeAllListeners();
      }
    });

    currentSock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (sock !== currentSock) return;
      if (type !== 'notify') return;
      for (const msg of messages) {
        try {
          const ctx = buildContext(msg);
          if (ctx) await onMessage(ctx);
        } catch (e) {
          log.error(`erro ao processar mensagem: ${errMsg(e)}`);
        }
      }
    });

    // Boas-vindas quando o próprio bot é adicionado a um grupo.
    // Dois gatilhos (o WhatsApp/Baileys nem sempre dispara os dois); `welcomed` evita mensagem duplicada.
    async function sendWelcome(groupJid) {
      const last = welcomed.get(groupJid) ?? 0;
      if (Date.now() - last < 60_000) return;
      welcomed.set(groupJid, Date.now());
      const activePrefix = getGroupPrefix(groupJid) ?? prefix;
      await transport.sendText(
        groupJid,
        `👋 Olá, pessoal! Eu sou o *Pisholau*, um bot de minigames para o grupo.\n\n` +
          `Meus comandos começam com *${activePrefix}*.\n` +
          `Mande *${activePrefix}ajuda* (ou *${activePrefix}menu*) para ver os jogos disponíveis. 🎮`,
      );
    }

    // Gatilho 1: o bot aparece na lista de participantes adicionados.
    currentSock.ev.on('group-participants.update', async ({ id, participants, action }) => {
      if (sock !== currentSock) return;
      try {
        log.info(`group-participants.update: ${action} em ${id}`);
        if (action !== 'add') return;
        const me = new Set([currentSock.user?.id, currentSock.user?.lid].map(normJid).filter(Boolean));
        // `participants` pode ser string (JID) ou objeto { id, lid, phoneNumber, jid } conforme a versão do Baileys.
        const botAdded = participants.some((p) => {
          const ids = typeof p === 'string' ? [p] : [p.id, p.lid, p.jid, p.phoneNumber];
          return ids.map(normJid).some((j) => j && me.has(j));
        });
        if (botAdded) await sendWelcome(id);
      } catch (e) {
        log.error(`erro ao enviar boas-vindas: ${errMsg(e)}`);
      }
    });

    // Gatilho 2: o bot entrou em um grupo novo (o WhatsApp entrega os metadados do grupo).
    currentSock.ev.on('groups.upsert', async (groups) => {
      if (sock !== currentSock) return;
      for (const g of groups) {
        try {
          log.info(`groups.upsert: ${g.id}`);
          await sendWelcome(g.id);
        } catch (e) {
          log.error(`erro ao enviar boas-vindas: ${errMsg(e)}`);
        }
      }
    });
  }

  await start();

  return {
    stop() {
      stopped = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      try {
        sock?.end(new Error('encerrando'));
      } catch {
        /* já fechado */
      }
      sock?.ev.removeAllListeners();
    },
  };
}
