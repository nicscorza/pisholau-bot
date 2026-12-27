// Entrypoint: inicializa banco, gerenciador de jogos, router e conexão com o WhatsApp.
import { config } from './config.js';
import { log } from './core/logger.js';
import { createDatabase } from './db/database.js';
import { GameManager } from './core/gameManager.js';
import { createRouter } from './core/router.js';
import { connectToWhatsApp } from './core/connection.js';
import { games } from './games/index.js';
import { createPiscaBridge } from './core/bridge.js';
import { createResilience } from './core/resilience.js';
import { createScheduledMessageScheduler } from './services/scheduledMessages.js';

process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err?.stack || err?.message || err);
});

const db = createDatabase(config.dbPath);
const gameManager = new GameManager();
let connection = null;
const router = createRouter({
  games,
  gameManager,
  db,
  prefix: config.prefix,
  cooldownMs: config.commandCooldownMs,
  logGroupId: config.announceGroupId,
  getActiveGroups: async () => connection?.getActiveGroups?.() ?? [],
});

const resilience = createResilience({
  games,
  gameManager,
  handle: router.handle,
  getPrefix: (jid) => db.getGroupPrefix(jid) ?? config.prefix,
});

const piscaBridge = createPiscaBridge();

log.info(`Pisholau iniciando — jogos: ${games.map((g) => g.name).join(', ')}`);

connection = await connectToWhatsApp({
  authDir: config.authDir,
  logLevel: config.baileysLogLevel,
  prefix: config.prefix,
  getGroupPrefix: db.getGroupPrefix,
  allowSelfCommands: config.allowSelfCommands,
  announceGroupId: config.announceGroupId,
  onMessage: resilience.receive,
  onReaction: router.handleReaction,
  onDisconnect: resilience.disconnected,
  onReconnect: resilience.reconnected,
  onConnectionOpen: router.reprocessPendingAiMentions,
  onSynced: resilience.synced,
  onIdentity: db.linkIdentity,
  onBotIdentity: (botJids) => {
    const primaryBotJid = botJids.find((jid) => jid?.endsWith('@s.whatsapp.net')) ?? botJids[0];
    if (primaryBotJid) {
      const result = db.ensureOwnerBotMarriage(primaryBotJid);
      if (result.ok && !result.alreadyMarried) {
        log.info(`Casamento oficial registrado entre dono (${config.ownerJid}) e bot (${primaryBotJid}).`);
      }
    }
  },
  bridge: piscaBridge,
});
piscaBridge.start(connection);

// Frases diárias automáticas desativadas por preferência do dono.
// Use o !aviso (manual ou agendado) ou as mensagens programadas quando quiser.
const scheduledMessages = createScheduledMessageScheduler({
  getActiveGroups: connection.getActiveGroups,
  sendText: connection.sendText,
  sendImage: connection.sendImage,
  shouldSendToGroup: (jid) => Boolean(db.getGroupSettings(jid).bot_enabled),
});
scheduledMessages.start();

resilience.watch(connection.checkAlive);

function shutdown(signal) {
  log.info(`${signal} recebido, encerrando...`);
  resilience.stop();
  piscaBridge.stop();
  scheduledMessages.stop();
  gameManager.endAll(); // cancela todos os timers
  connection.stop();
  db.close();
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
