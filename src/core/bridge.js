// Ponte HTTP com o Pisca Oferta: GET /health e POST /send; repassa ao core os comandos do admin.
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { downloadMediaMessage, generateMessageIDV2, normalizeMessageContent } from '@whiskeysockets/baileys';
import sharp from 'sharp';
import { log, errMsg } from './logger.js';

const MAX_BODY_BYTES = 12 * 1024 * 1024;
const MAX_AGE_S = 300;
const ACK_TIMEOUT_MS = 10_000;

// Só dígitos, sem o 9º dígito BR, que o WhatsApp às vezes omite.
const digits = (value) => {
  const d = String(value ?? '').split('@')[0].split(':')[0].replace(/\D/g, '');
  return d.length === 13 && d.startsWith('55') && d[4] === '9' ? d.slice(0, 4) + d.slice(5) : d;
};
const sameNumber = (a, b) => digits(a) !== '' && digits(a) === digits(b);

export function createPiscaBridge(env = process.env) {
  const token = env.BRIDGE_TOKEN ?? '';
  const admin = env.PISCA_ADMIN_NUMBER ?? '';
  const adminGroup = (env.PISCA_ADMIN_GROUP_JID ?? '').trim();
  const webhookUrl = env.PISCA_WEBHOOK_URL ?? '';
  const enabled = token.length >= 16;
  const acks = new Map();
  let connection = null;
  let adminChat = null; // JID real do PV do admin (pode ser @lid)
  let server = null;

  async function sendMessage(jid, content, options = {}) {
    const sent = await connection.getSock().sendMessage(jid, content, options);
    connection.sentMessages.remember(sent);
    return sent;
  }

  async function send({ jid, text, imageUrl, image_url: snakeUrl, image_base64: base64, require_image: requireImage }) {
    let image = base64 ? Buffer.from(base64, 'base64') : null;
    let dropped = false;
    const url = imageUrl ?? snakeUrl;
    if (!image && url) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
        if (!res.ok || !res.headers.get('content-type')?.startsWith('image/')) throw new Error(`HTTP ${res.status}`);
        image = Buffer.from(await res.arrayBuffer());
      } catch (e) {
        log.warn(`[pisca] imagem indisponível: ${errMsg(e)}`);
        dropped = true;
      }
    }
    if (requireImage && !image) throw new Error('imagem indisponível');

    const toAdmin = jid.endsWith('@s.whatsapp.net') && sameNumber(jid, admin);
    const messageId = generateMessageIDV2(connection.getSock().user.id);
    let timer;
    const ack = new Promise((resolve) => {
      timer = setTimeout(resolve, ACK_TIMEOUT_MS, null);
      acks.set(messageId, resolve);
    });
    try {
      await sendMessage(toAdmin && adminChat ? adminChat : jid, image ? { image, caption: text } : { text }, { messageId });
      const attrs = await ack;
      if (attrs?.error) throw new Error(`WhatsApp recusou a mensagem (erro ${attrs.error})`);
      return { message_id: messageId, confirmed: Boolean(attrs), image_dropped: dropped };
    } finally {
      clearTimeout(timer);
      acks.delete(messageId);
    }
  }

  async function isFromAdmin(sock, key) {
    if (key.fromMe && !sameNumber(sock.user.id, admin)) return false;
    const ids = key.fromMe
      ? [sock.user.id]
      : [key.participant, key.participantAlt, key.remoteJid, key.remoteJidAlt];
    let phone = ids.find((id) => id?.endsWith('@s.whatsapp.net'));
    const lid = ids.find((id) => id?.endsWith('@lid'));
    if (!phone && lid) phone = await sock.signalRepository.lidMapping.getPNForLID(lid);
    return sameNumber(phone, admin);
  }

  // Com grupo de admin, os comandos valem só nele; sem grupo, só no privado do admin.
  const isAdminChat = (jid) => (adminGroup ? jid === adminGroup : /@(s\.whatsapp\.net|lid)$/.test(jid ?? ''));

  async function forward(replyJid, payload) {
    try {
      const res = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ sender: admin, ...payload }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (e) {
      log.error(`[pisca] core indisponível: ${errMsg(e)}`);
      await sendMessage(replyJid, { text: '⚠️ O core Python não está respondendo.' });
    }
  }

  async function forwardMessage(sock, msg) {
    const content = normalizeMessageContent(msg.message);
    const text = (content?.conversation || content?.extendedTextMessage?.text || content?.imageMessage?.caption || '').trim();
    if (!text && !content?.imageMessage) return;
    const quoted = (content?.extendedTextMessage ?? content?.imageMessage)?.contextInfo?.stanzaId;
    let image;
    if (content.imageMessage) {
      const raw = await downloadMediaMessage(msg, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage });
      image = (await sharp(raw).rotate().jpeg({ quality: 90 }).toBuffer()).toString('base64');
    }
    await forward(msg.key.remoteJid, { event: 'message', text, quoted_msg_id: quoted, image_base64: image });
  }

  const fail = (e) => log.error(`[pisca] ${errMsg(e)}`);

  return {
    /** true = a mensagem é do Pisca e não deve chegar aos jogos. */
    async handleMessage(sock, msg) {
      const jid = msg.key?.remoteJid;
      if (!enabled || !webhookUrl || !msg.message || !isAdminChat(jid)) return false;
      if (connection?.sentMessages.get(msg.key.id)) return true; // eco do próprio bot
      const fromAdmin = await isFromAdmin(sock, msg.key);
      if (!fromAdmin) return Boolean(adminGroup);
      if (!adminGroup) adminChat = jid;
      const ts = msg.messageTimestamp?.toNumber?.() ?? Number(msg.messageTimestamp);
      if (Date.now() / 1000 - ts <= MAX_AGE_S) forwardMessage(sock, msg).catch(fail);
      return true;
    },

    async handleReaction(sock, { key, reaction }) {
      const emoji = reaction?.text?.trim();
      const reactor = reaction?.key ?? key;
      const jid = reactor?.remoteJid ?? key?.remoteJid;
      if (!enabled || !webhookUrl || !emoji || !key?.id || !isAdminChat(jid)) return;
      if (!(await isFromAdmin(sock, reactor))) return;
      if (!adminGroup) adminChat = jid;
      await forward(jid, { event: 'reaction', target_msg_id: key.id, reaction: emoji });
    },

    handleAck(attrs) {
      acks.get(attrs.id)?.(attrs);
    },

    start(conn) {
      connection = conn;
      if (!enabled) {
        log.warn('[pisca] BRIDGE_TOKEN ausente ou com menos de 16 caracteres: ponte desligada.');
        return;
      }
      const expected = Buffer.from(`Bearer ${token}`);
      server = http.createServer(async (req, res) => {
        const reply = (status, body) => {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        try {
          const got = Buffer.from(req.headers.authorization ?? '');
          if (got.length !== expected.length || !timingSafeEqual(got, expected)) {
            return reply(401, { ok: false, error: 'não autorizado' });
          }
          if (req.method === 'GET' && req.url === '/health') {
            return reply(200, { ok: true, connected: connection.isConnected() });
          }
          if (req.method !== 'POST' || req.url !== '/send') return reply(404, { ok: false, error: 'não encontrado' });

          const chunks = [];
          let size = 0;
          for await (const chunk of req) {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) return reply(413, { ok: false, error: 'corpo grande demais' });
            chunks.push(chunk);
          }
          let body;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString());
          } catch {
            return reply(400, { ok: false, error: 'JSON inválido' });
          }
          const { jid, text } = body ?? {};
          if (typeof jid !== 'string' || typeof text !== 'string' || !jid || !text) {
            return reply(400, { ok: false, error: 'jid e text são obrigatórios' });
          }
          // Só Canal, grupo de admin e o próprio admin: um token vazado não vira spam.
          const allowed = jid.endsWith('@newsletter') || (adminGroup && jid === adminGroup)
            || (jid.endsWith('@s.whatsapp.net') && sameNumber(jid, admin));
          if (!allowed) return reply(403, { ok: false, error: 'destino não autorizado' });
          if (!connection.isConnected()) return reply(503, { ok: false, error: 'WhatsApp desconectado' });
          return reply(200, { ok: true, ...(await send(body)) });
        } catch (e) {
          fail(e);
          return reply(502, { ok: false, error: errMsg(e) });
        }
      });
      server.on('error', fail);
      const port = Number(env.SERVER_PORT || 2754);
      server.listen(port, '0.0.0.0', () => log.info(`[pisca] ponte HTTP na porta ${port}`));
    },

    stop() {
      server?.close();
    },
  };
}
