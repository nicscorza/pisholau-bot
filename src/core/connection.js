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
import { performance } from 'node:perf_hooks';
import { log, errMsg } from './logger.js';
import { rememberChatMessage } from '../services/aiContext.js';

const CONNECTED_RETRY_DELAY_MS = 2_500;
const CONNECTION_RETRY_TIMEOUT_MS = 20_000;
const CONNECTION_POLL_INTERVAL_MS = 200;
const MESSAGE_RETRY_CACHE_TTL_MS = 60 * 60 * 1_000;
const MESSAGE_RETRY_CACHE_MAX_ENTRIES = 10_000;
const DECRYPT_ERROR_LOG_INTERVAL_MS = 60 * 1_000;
const SENT_MESSAGE_CACHE_MAX_ENTRIES = 1_000;
const ADMIN_META_MAX_AGE_MS = 60 * 1_000;
const SEND_META_MAX_AGE_MS = 5 * 60 * 1_000;
const PROBE_TIMEOUT_MS = 10_000;

/** Últimas mensagens enviadas, para o Baileys reenviar a quem não conseguiu descriptografar. */
export function createSentMessageStore(maxEntries = SENT_MESSAGE_CACHE_MAX_ENTRIES) {
  const messages = new Map();
  return {
    remember(sent) {
      if (!sent?.key?.id || !sent.message) return;
      if (messages.size >= maxEntries) messages.delete(messages.keys().next().value);
      messages.set(sent.key.id, { fromMe: sent.key.fromMe, message: sent.message });
    },
    get(key) {
      const id = typeof key === 'string' ? key : key?.id;
      const entry = messages.get(id);
      if (key && typeof key === 'object' && entry?.fromMe !== key.fromMe) return undefined;
      return entry?.message;
    },
  };
}

/** Cache de metadados de grupo. Invalidar descarta também buscas ainda em andamento. */
export function createGroupMetadataCache(fetchMetadata) {
  const entries = new Map();
  return {
    get(jid, maxAgeMs) {
      const hit = entries.get(jid);
      if (hit && Date.now() - hit.at < maxAgeMs) return hit.promise;
      const entry = { at: Date.now() };
      entry.promise = Promise.resolve()
        .then(() => fetchMetadata(jid))
        .catch((error) => {
          if (entries.get(jid) === entry) entries.delete(jid);
          throw error;
        });
      entries.set(jid, entry);
      return entry.promise;
    },
    invalidate(jid) {
      entries.delete(jid);
    },
    clear() {
      entries.clear();
    },
  };
}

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

async function waitBeforeRetry(isConnected, waitForConnection) {
  const deadline = Date.now() + CONNECTION_RETRY_TIMEOUT_MS;
  if (isConnected()) {
    await new Promise((resolve) => setTimeout(resolve, CONNECTED_RETRY_DELAY_MS));
  }
  if (isConnected()) return true;
  if (waitForConnection) return waitForConnection(Math.max(0, deadline - Date.now()));
  while (!isConnected() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, CONNECTION_POLL_INTERVAL_MS));
  }
  return isConnected();
}

async function sendWithRetry(label, send, isConnected, waitForConnection) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await send();
      return true;
    } catch (error) {
      if (attempt === 0 && isTemporarySendError(error)) {
        log.warn(`${label}: falha temporária; aguardando reconexão antes do retry (${errMsg(error)})`);
        try {
          const connected = await waitBeforeRetry(isConnected, waitForConnection);
          if (!connected) {
            log.error(`${label}: conexão não foi restabelecida em ${CONNECTION_RETRY_TIMEOUT_MS / 1000}s`);
            return false;
          }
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

const MENTION_NUMBER_PATTERN = /@(\d{6,20})(?!\d)/g;

const mentionDigits = (jid) => {
  const raw = String(jid ?? '').split('@')[0].split(':')[0];
  return /^\d+$/.test(raw) ? raw : '';
};

/**
 * Deixa menções prontas para o WhatsApp: resolvedor de LID -> telefone quando disponível,
 * `mentions` sem duplicatas e tokens `@número` alinhados ao JID realmente mencionado.
 */
export function normalizeOutgoingContent(content, resolvePhone = null) {
  if (!content || typeof content !== 'object') return content;
  const textKey = typeof content.text === 'string'
    ? 'text'
    : (typeof content.caption === 'string' ? 'caption' : null);
  const originalText = textKey ? content[textKey] : '';
  const originalMentions = Array.isArray(content.mentions) ? content.mentions : [];
  const canResolve = typeof resolvePhone === 'function';
  const resolveSafe = (jid) => {
    const raw = String(jid ?? '').trim();
    if (!raw) return raw;
    if (!canResolve) return raw;
    try {
      return String(resolvePhone(raw) || raw).trim();
    } catch {
      return raw;
    }
  };
  const finalMentions = [];
  const addMention = (jid) => {
    if (jid && !finalMentions.includes(jid)) finalMentions.push(jid);
  };
  const rewriteByDigits = new Map();
  for (const rawJid of originalMentions) {
    const original = String(rawJid ?? '').trim();
    if (!original) continue;
    const resolved = resolveSafe(original);
    const fromDigits = mentionDigits(original);
    const toDigits = mentionDigits(resolved);
    if (fromDigits) rewriteByDigits.set(fromDigits, toDigits || fromDigits);
    addMention(resolved);
  }

  let nextText = originalText;
  if (textKey && originalText) {
    nextText = originalText.replace(MENTION_NUMBER_PATTERN, (match, digits) => {
      let targetJid = null;
      if (rewriteByDigits.has(digits)) {
        const targetDigits = rewriteByDigits.get(digits);
        targetJid = finalMentions.find((jid) => mentionDigits(jid) === targetDigits) ?? null;
      }
      if (!targetJid && canResolve) {
        // Um token pode ser o número de um LID já vinculado a um telefone.
        const resolvedLid = resolveSafe(`${digits}@lid`);
        if (resolvedLid.endsWith('@s.whatsapp.net') && mentionDigits(resolvedLid) !== digits) {
          targetJid = resolvedLid;
        } else {
          const directPhone = resolveSafe(`${digits}@s.whatsapp.net`);
          if (directPhone.endsWith('@s.whatsapp.net')) targetJid = directPhone;
        }
      }
      if (!targetJid && digits.length >= 8) targetJid = `${digits}@s.whatsapp.net`;
      if (!targetJid) return match;
      addMention(targetJid);
      return `@${mentionDigits(targetJid) || digits}`;
    });
  }

  const mentionsChanged = finalMentions.length !== originalMentions.length
    || finalMentions.some((jid, index) => jid !== originalMentions[index]);
  const textChanged = nextText !== originalText;
  if (!mentionsChanged && !textChanged) return content;

  const normalized = { ...content };
  if (textKey && textChanged) normalized[textKey] = nextText;
  if (finalMentions.length) normalized.mentions = finalMentions;
  else if ('mentions' in content) normalized.mentions = finalMentions;
  return normalized;
}

/**
 * Transport = o que os jogos enxergam do WhatsApp. Recebe um getter para sempre usar o socket atual
 * (o socket muda a cada reconexão).
 */
export function createWhatsAppTransport(
  getSock,
  isConnected = () => true,
  sentMessages = null,
  waitForConnection = null,
  resolvePhone = null,
) {
  async function send(jid, content, options = {}) {
    const normalized = normalizeOutgoingContent(content, resolvePhone);
    const sent = await getSock().sendMessage(jid, normalized, { useCachedGroupMetadata: true, ...options });
    sentMessages?.remember(sent);
    return sent;
  }

  async function sendImage(jid, filePath, caption, mentions = [], returnKey = false, quoted = null) {
    let sentMessage;
    const sent = await sendWithRetry('falha ao enviar imagem', async () => {
      const image = Buffer.isBuffer(filePath) ? filePath : await readFile(filePath);
      const message = { image };
      if (caption) message.caption = caption;
      if (mentions.length) message.mentions = mentions;
      sentMessage = await send(jid, message, quoted ? { quoted } : {});
    }, isConnected, waitForConnection);
    if (sent && caption) rememberChatMessage(jid, 'Pisholau', caption);
    return sent ? (returnKey ? sentMessage?.key ?? true : true) : false;
  }

  return {
    isConnected,
    async sendTextAndGetKey(jid, text, mentions = []) {
      let sentMessage;
      const sent = await sendWithRetry('falha ao enviar texto', async () => {
        sentMessage = await send(jid, { text, ...(mentions.length ? { mentions } : {}) });
      }, isConnected, waitForConnection);
      return sent ? sentMessage?.key ?? false : false;
    },
    async editText(jid, key, text) {
      return sendWithRetry('falha ao editar texto', async () => {
        await send(jid, { text, edit: key });
      }, isConnected, waitForConnection);
    },
    async sendText(jid, text, mentions = [], quoted = null) {
      const sent = await sendWithRetry('falha ao enviar texto', async () => {
        await send(jid, { text, ...(mentions.length ? { mentions } : {}) }, quoted ? { quoted } : {});
      }, isConnected, waitForConnection);
      if (sent) rememberChatMessage(jid, 'Pisholau', text);
      return sent;
    },
    sendImage: (jid, filePath, caption, mentions = [], quoted = null) =>
      sendImage(jid, filePath, caption, mentions, false, quoted),
    sendImageAndGetKey: (jid, filePath, caption, mentions = [], quoted = null) =>
      sendImage(jid, filePath, caption, mentions, true, quoted),
    async sendSticker(jid, sticker, sound = null) {
      return sendWithRetry('falha ao enviar figurinha', async () => {
        await send(jid, { sticker, ...(sound ? { sound } : {}) });
      }, isConnected, waitForConnection);
    },
    async sendVideo(jid, video, caption = '', options = {}) {
      return sendWithRetry('falha ao enviar vídeo', async () => {
        const buffer = Buffer.isBuffer(video) ? video : await readFile(video);
        const message = {
          video: buffer,
          mimetype: options.mimetype || 'video/mp4',
          ...(caption ? { caption } : {}),
          ...(options.gifPlayback ? { gifPlayback: true } : {}),
          ...(options.mentions?.length ? { mentions: options.mentions } : {}),
        };
        await send(jid, message, options.quoted ? { quoted: options.quoted } : {});
      }, isConnected, waitForConnection);
    },
    async sendAudio(jid, audio, options = {}) {
      return sendWithRetry('falha ao enviar áudio', async () => {
        const buffer = Buffer.isBuffer(audio) ? audio : await readFile(audio);
        const message = {
          audio: buffer,
          mimetype: options.mimetype || 'audio/mpeg',
          ptt: Boolean(options.ptt),
        };
        await send(jid, message, options.quoted ? { quoted: options.quoted } : {});
      }, isConnected, waitForConnection);
    },
    async sendDocument(jid, document, options = {}) {
      return sendWithRetry('falha ao enviar documento', async () => {
        const buffer = Buffer.isBuffer(document) ? document : await readFile(document);
        const message = {
          document: buffer,
          mimetype: options.mimetype || 'application/octet-stream',
          fileName: options.fileName || 'arquivo',
          ...(options.caption ? { caption: options.caption } : {}),
        };
        await send(jid, message, options.quoted ? { quoted: options.quoted } : {});
      }, isConnected, waitForConnection);
    },
    async sendPoll(jid, { name, values, selectableCount = 1 }) {
      return sendWithRetry('falha ao enviar enquete', async () => {
        await send(jid, {
          poll: {
            name,
            values,
            selectableCount,
          },
        });
      }, isConnected, waitForConnection);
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
        await send(jid, { react: { text: emoji, key } });
      }, isConnected, waitForConnection);
    },
  };
}

function extractText(msg) {
  const content = normalizeMessageContent(msg.message); // desembrulha efêmeras/viewOnce
  return content?.conversation
    ?? content?.extendedTextMessage?.text
    ?? content?.imageMessage?.caption
    ?? content?.videoMessage?.caption
    ?? '';
}

const toSeconds = (ts) => (typeof ts === 'number' ? ts : (ts?.toNumber?.() ?? Number(ts) ?? 0));

/** Prefixo efetivo de um grupo; usa o configurado no grupo e cai para "!" por padrão. */
export function resolveGroupPrefix(getGroupPrefix, groupJid, fallback = '!') {
  let configured = null;
  try {
    configured = typeof getGroupPrefix === 'function' ? getGroupPrefix(groupJid) : null;
  } catch {
    configured = null;
  }
  const normalized = typeof configured === 'string' ? configured.trim() : '';
  const safeFallback = typeof fallback === 'string' && fallback.trim() ? fallback.trim() : '!';
  return normalized || safeFallback;
}

export async function connectToWhatsApp({
  authDir,
  logLevel = 'silent',
  prefix,
  getGroupPrefix = () => null,
  allowSelfCommands,
  announceGroupId,
  onMessage,
  onReaction = null,
  onIdentity = () => {},
  onDisconnect = () => {},
  onReconnect = () => {},
  onConnectionOpen = async () => {},
  onSynced = () => {},
  onBotIdentity = () => {},
  resolvePhone = null,
  bridge = null,
}) {
  let sock = null;
  let stopped = false;
  let retries = 0;
  let reconnectTimer = null;
  let connectionOpen = false;
  const connectionWaiters = new Set();
  let announcedOnline = false;
  const startedAt = Date.now() / 1000;
  const sentMessages = createSentMessageStore();
  const isConnected = () => connectionOpen;
  const getSock = () => sock;

  function waitForConnection(timeoutMs = CONNECTION_RETRY_TIMEOUT_MS) {
    if (connectionOpen) return Promise.resolve(true);
    if (stopped) return Promise.resolve(false);
    return new Promise((resolve) => {
      const waiter = {
        timer: setTimeout(() => {
          connectionWaiters.delete(waiter);
          resolve(false);
        }, timeoutMs),
        resolve,
      };
      connectionWaiters.add(waiter);
    });
  }
  function resolveConnectionWaiters(connected) {
    for (const waiter of connectionWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(connected);
    }
    connectionWaiters.clear();
  }
  const transport = createWhatsAppTransport(
    getSock,
    isConnected,
    sentMessages,
    waitForConnection,
    resolvePhone,
  );

  function markDisconnected() {
    if (!connectionOpen) return;
    connectionOpen = false;
    onDisconnect();
  }

  // Ping de verdade no servidor. Se não houver resposta, o socket está morto mesmo "aberto".
  let probing = null;
  function checkAlive() {
    if (!connectionOpen) return Promise.resolve(false);
    const probed = sock;
    probing ??= probed
      .query({ tag: 'iq', attrs: { to: '@s.whatsapp.net', type: 'get', xmlns: 'w:p' }, content: [{ tag: 'ping', attrs: {} }] }, PROBE_TIMEOUT_MS)
      .then(() => true)
      .catch((error) => {
        if (!isTemporarySendError(error)) return true; // o servidor respondeu, ainda que com erro
        if (probed === sock && connectionOpen) {
          log.warn(`Socket sem resposta (${errMsg(error)}). Forçando reconexão...`);
          markDisconnected();
          Promise.resolve(probed.end(Object.assign(new Error('socket zumbi'), { output: { statusCode: 408 } })))
            .catch((e) => log.error(`falha ao encerrar socket: ${errMsg(e)}`));
        }
        return false;
      })
      .finally(() => {
        probing = null;
      });
    return probing;
  }
  transport.checkAlive = checkAlive;
  transport.getActiveGroups = async () => {
    const groups = await sock.groupFetchAllParticipating();
    return Object.keys(groups);
  };
  const msgRetryCounterCache = createMessageRetryCounterCache();
  const baileysLogger = createBaileysLogger(logLevel);
  const welcomed = new Map();
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));

  // Cache de metadados: usado na checagem de admin e nos envios para grupos.
  const groupCache = createGroupMetadataCache(async (jid) => {
    const meta = await sock.groupMetadata(jid);
    for (const p of meta.participants) learnIdentity([p.id, p.jid, p.lid, p.phoneNumber]);
    return meta;
  });
  transport.getBotIds = () => [...botIds()];
  transport.getGroupMetadata = (jid) => groupCache.get(jid, ADMIN_META_MAX_AGE_MS);
  transport.isBotAdmin = async (jid) => {
    const mine = botIds();
    const meta = await groupCache.get(jid, ADMIN_META_MAX_AGE_MS);
    const bot = meta.participants.find((participant) =>
      [participant.id, participant.lid, participant.jid, participant.phoneNumber]
        .map(normJid)
        .some((id) => id && mine.has(id)));
    return bot?.admin === 'admin' || bot?.admin === 'superadmin';
  };
  transport.setGroupAnnouncement = async (jid, setting) => {
    const result = await sock.groupSettingUpdate(jid, setting);
    groupCache.invalidate(jid);
    return result;
  };
  transport.updateGroupParticipants = async (jid, participants, action) => {
    const result = await sock.groupParticipantsUpdate(jid, participants, action);
    const failedParticipant = Array.isArray(result)
      ? result.find((participant) => participant.status !== '200')
      : null;
    if (!Array.isArray(result) || result.length !== participants.length || failedParticipant) {
      const status = failedParticipant?.status ?? 'sem confirmação';
      throw new Error(`ação ${action} recusada pelo WhatsApp (status ${status})`);
    }
    groupCache.invalidate(jid);
    return result;
  };
  transport.deleteMessage = (jid, key) => sock.sendMessage(jid, { delete: key });

  /** Informa que estes IDs (PN e LID) são da mesma pessoa. Falhas não afetam a mensagem. */
  function learnIdentity(ids) {
    try {
      onIdentity(ids.map(normJid).filter(Boolean));
    } catch (e) {
      log.error(`falha ao vincular IDs: ${errMsg(e)}`);
    }
  }
  async function cachedGroupMetadata(jid) {
    try {
      return await groupCache.get(jid, SEND_META_MAX_AGE_MS);
    } catch (e) {
      log.warn(`[${jid}] metadados indisponíveis no cache: ${errMsg(e)}`);
      return undefined; // o Baileys busca por conta própria
    }
  }

  const normJid = (j) => (j ? jidNormalizedUser(j) : null);

  /** O remetente é admin do grupo? Compara todas as formas de ID (@s.whatsapp.net e @lid). */
  async function isGroupAdmin(msg, senderJid) {
    if (msg.key.fromMe) return true; // o próprio dono do número do bot
    try {
      const mine = new Set(
        [msg.key.participant, msg.key.participantAlt, msg.key.participantPn, senderJid].map(normJid).filter(Boolean),
      );
      const meta = await groupCache.get(msg.key.remoteJid, ADMIN_META_MAX_AGE_MS);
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
    const receivedAt = performance.now();
    if (!msg.message || !msg.key?.remoteJid) return null;
    const groupJid = msg.key.remoteJid;
    if (process.env.ALLOWED_GROUP_ID && groupJid !== process.env.ALLOWED_GROUP_ID) return null; // trava de teste no Fedora
    const isGroup = groupJid.endsWith('@g.us');
    // Ignora status@broadcast, canais (@newsletter) e listas de transmissão.
    if (!isGroup && !/@(s\.whatsapp\.net|lid)$/.test(groupJid)) return null;
    const activePrefix = isGroup ? getGroupPrefix(groupJid) ?? prefix : prefix;

    // Ignora histórico antigo entregue na reconexão.
    const msgTimestamp = toSeconds(msg.messageTimestamp);
    if (msgTimestamp < startedAt - 10) return null;

    const text = extractText(msg);
    if (!text) return null;
    const contextInfo = normalizeMessageContent(msg.message)?.extendedTextMessage?.contextInfo;

    const fromMe = Boolean(msg.key.fromMe);
    const botInteraction = getBotInteraction(msg);
    const isSelfTestInteraction =
      allowSelfCommands && (botInteraction.isBotMentioned || botInteraction.isReplyToBot);
    // Evita loops; em modo de teste, também aceita menções/replies explícitos enviados por você.
    if (
      fromMe &&
      !(allowSelfCommands && text.trimStart().startsWith(activePrefix)) &&
      !isSelfTestInteraction
    ) return null;

    const senderJid = fromMe
      ? jidNormalizedUser(sock.user.id)
      : (isGroup
          ? [msg.key.participant, msg.key.participantAlt, msg.key.participantPn].map(normJid).find(Boolean)
          : groupJid);
    if (!senderJid) {
      log.warn(`[${groupJid}] mensagem de grupo ignorada: participante sem JID identificável.`);
      return null;
    }

    // Outras formas do ID do remetente (PN e LID), só para checar dono/VIP.
    const { key } = msg;
    const senderAltJids = (fromMe
      ? [sock.user.id, sock.user.lid]
      : [
          key.participant,
          key.participantAlt,
          key.participantPn,
          key.participantLid,
          key.senderPn,
          key.senderLid,
          ...(!isGroup ? [key.remoteJidAlt] : []),
        ]
    ).map(normJid).filter(Boolean);

    learnIdentity([senderJid, ...senderAltJids]);

    const resolveMentionJid = (jid) => {
      if (!jid) return jid;
      if (typeof resolvePhone !== 'function') return jid;
      try {
        return String(resolvePhone(jid) || jid);
      } catch {
        return jid;
      }
    };
    const mentionedJids = [...new Set(
      (normalizeMessageContent(msg.message)?.extendedTextMessage?.contextInfo?.mentionedJid ?? [])
        .map(normJid)
        .filter(Boolean)
        .map(resolveMentionJid),
    )];

    return {
      transport,
      groupJid,
      senderJid,
      senderAltJids,
      senderName: msg.pushName || null,
      mentionedJids,
      repliedJid: normJid(normalizeMessageContent(msg.message)?.extendedTextMessage?.contextInfo?.participant),
      quotedKey: contextInfo?.stanzaId
        ? {
            remoteJid: groupJid,
            id: contextInfo.stanzaId,
            participant: normJid(contextInfo.participant),
            fromMe: Boolean(contextInfo.fromMe),
          }
        : null,
      quotedText: extractText({ message: contextInfo?.quotedMessage }),
      text,
      sentAt: msgTimestamp * 1_000,
      receivedAt,
      key: msg.key,
      msg,
      raw: msg,
      isGroup,
      fromMe,
      ...botInteraction,
      isAdmin: () => (isGroup ? isGroupAdmin(msg, senderJid) : true),
    };
  }

  // Se a própria reconexão falhar, tenta de novo em vez de ficar offline.
  function reconnect() {
    start().catch((e) => {
      log.error(`falha ao reconectar: ${errMsg(e)}`);
      if (!stopped && !reconnectTimer) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          reconnect();
        }, 30_000);
      }
    });
  }

  async function start() {
    const currentSock = makeWASocket({
      version,
      auth: state,
      logger: baileysLogger,
      browser: Browsers.ubuntu('Pisholau'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      keepAliveIntervalMs: 25_000,
      msgRetryCounterCache,
      getMessage: async (key) => sentMessages.get(key),
      cachedGroupMetadata,
    });
    sock = currentSock;

    currentSock.ev.on('creds.update', saveCreds);
    if (bridge) {
      currentSock.ws.on('CB:ack,class:message', ({ attrs }) => bridge.handleAck(attrs));
    }
    currentSock.ev.on('messages.reaction', (reactions) => {
      if (sock !== currentSock) return;
      for (const item of reactions) {
        if (bridge) {
          bridge.handleReaction(currentSock, item).catch((e) => log.error(`erro na reação: ${errMsg(e)}`));
        }
        if (onReaction) {
          const { key, reaction } = item ?? {};
          const emoji = reaction?.text?.trim() ?? '';
          const reactor = reaction?.key ?? key;
          const chatJid = reactor?.remoteJid ?? key?.remoteJid;
          const fromMe = Boolean(reactor?.fromMe);
          const isGroup = Boolean(chatJid?.endsWith('@g.us'));
          const senderJid = fromMe
            ? jidNormalizedUser(currentSock.user.id)
            : (isGroup
                ? [reactor?.participant, reactor?.participantAlt, reactor?.participantPn].map(normJid).find(Boolean)
                : chatJid);
          const senderAltJids = (fromMe
            ? [currentSock.user.id, currentSock.user.lid]
            : [
                reactor?.participant,
                reactor?.participantAlt,
                reactor?.participantPn,
                reactor?.participantLid,
                reactor?.senderPn,
                reactor?.senderLid,
                ...(isGroup ? [] : [reactor?.remoteJidAlt]),
              ]
          ).map(normJid).filter(Boolean);
          if (senderJid) learnIdentity([senderJid, ...senderAltJids]);
          Promise.resolve(onReaction({
            transport,
            groupJid: chatJid,
            targetKey: key,
            targetMessageId: key?.id ?? null,
            emoji,
            senderJid,
            senderAltJids,
            fromMe,
            isGroup,
          })).catch((e) => log.error(`erro ao processar reação: ${errMsg(e)}`));
        }
      }
    });

    currentSock.ev.on('connection.update', async ({ connection, lastDisconnect, qr, receivedPendingNotifications }) => {
      if (sock !== currentSock) return;
      if (qr) {
        log.info('Escaneie o QR Code abaixo (WhatsApp > Aparelhos conectados):');
        qrcode.generate(qr, { small: true });
      }
      if (receivedPendingNotifications) onSynced(); // o servidor terminou de entregar o que ficou offline
      if (connection === 'open') {
        connectionOpen = true;
        onReconnect();
        try {
          await onConnectionOpen(transport);
        } catch (error) {
          log.error(`falha ao recuperar menções da IA: ${errMsg(error)}`);
        }
        resolveConnectionWaiters(true);
        groupCache.clear(); // eventos podem ter sido perdidos enquanto estava offline
        retries = 0;
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        log.info(`Conectado ao WhatsApp como ${jidNormalizedUser(sock.user.id)}`);
        try {
          onBotIdentity([...botIds()]);
        } catch (e) {
          log.warn(`falha ao registrar identidade do bot: ${errMsg(e)}`);
        }
        if (announceGroupId && !announcedOnline) {
          announcedOnline = true;
          await transport.sendText(
            announceGroupId,
            `🟢 Pisholau está online! Mande \`${getGroupPrefix(announceGroupId) ?? prefix}ajuda\` para ver as opções.`,
          );
        }
      }
      if (connection === 'close') {
        markDisconnected();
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
            reconnect();
          }, delay);
        }
        currentSock.ev.removeAllListeners();
      }
    });

    currentSock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (sock !== currentSock) return;
      // 'append' = enviadas enquanto o bot estava fora. Quem decide se ainda valem é a resiliência.
      if (type !== 'notify' && type !== 'append') return;
      for (const msg of messages) {
        try {
          if (bridge && await bridge.handleMessage(currentSock, msg)) continue;
          if (type === 'append' && msg.key?.fromMe) continue; // eco dos próprios envios
          const ctx = buildContext(msg);
          if (ctx) await onMessage(ctx, type);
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
      const activePrefix = resolveGroupPrefix(getGroupPrefix, groupJid);
      await transport.sendText(
        groupJid,
        `👋 Olá, pessoal! Eu sou o *Pisholau*, um bot de minigames para o grupo.\n\n` +
          `Meus comandos começam com *${activePrefix}*.\n` +
          `Os jogos já vêm liberados por padrão. Admins podem usar *${activePrefix}jogos off* ou *${activePrefix}ia off* para desativar recursos específicos, ou *${activePrefix}bot off* / *${activePrefix}bot on* para desligar e ligar o bot no grupo.\n\n` +
          `✨ Cada mensagem pode render XP. Admins podem desativar isso a qualquer momento com *${activePrefix}xp off*.\n\n` +
          `Mande *${activePrefix}ajuda* (ou *${activePrefix}menu*) para ver os jogos disponíveis. 🎮`,
      );
    }

    // Gatilho 1: o bot aparece na lista de participantes adicionados.
    currentSock.ev.on('group-participants.update', async ({ id, participants, action }) => {
      if (sock !== currentSock) return;
      groupCache.invalidate(id);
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

    currentSock.ev.on('groups.update', (updates) => {
      if (sock !== currentSock) return;
      for (const update of updates) groupCache.invalidate(update.id);
    });

    // Gatilho 2: o bot entrou em um grupo novo (o WhatsApp entrega os metadados do grupo).
    currentSock.ev.on('groups.upsert', async (groups) => {
      if (sock !== currentSock) return;
      for (const g of groups) {
        groupCache.invalidate(g.id);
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
    async getActiveGroups() {
      const groups = await sock.groupFetchAllParticipating();
      return Object.keys(groups);
    },
    sendText: transport.sendText,
    sendImage: transport.sendImage,
    sendVideo: transport.sendVideo,
    sendAudio: transport.sendAudio,
    sendDocument: transport.sendDocument,
    sendPoll: transport.sendPoll,
    getBotIds: transport.getBotIds,
    getSock,
    sentMessages,
    stop() {
      stopped = true;
      resolveConnectionWaiters(false);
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
    isConnected,
    waitForConnection,
    checkAlive,
  };
}