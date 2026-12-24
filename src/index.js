// Entrypoint: inicializa banco, gerenciador de jogos, router e conexão com o WhatsApp.
import { config } from './config.js';
import { log } from './core/logger.js';
import { createDatabase } from './db/database.js';
import { GameManager } from './core/gameManager.js';
import { createRouter } from './core/router.js';
import { connectToWhatsApp } from './core/connection.js';
import { games } from './games/index.js';
import { createResilience } from './core/resilience.js';
import { createDailyPhraseScheduler } from './services/dailyPhrases.js';

process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err?.stack || err?.message || err);
});

const db = createDatabase(config.dbPath);
const gameManager = new GameManager();
const router = createRouter({
  games,
  gameManager,
  db,
  prefix: config.prefix,
  cooldownMs: config.commandCooldownMs,
});

const resilience = createResilience({
  games,
  gameManager,
  handle: router.handle,
  getPrefix: (jid) => db.getGroupPrefix(jid) ?? config.prefix,
});

log.info(`Pisholau iniciando — jogos: ${games.map((g) => g.name).join(', ')}`);

const connection = await connectToWhatsApp({
  authDir: config.authDir,
  logLevel: config.baileysLogLevel,
  prefix: config.prefix,
  getGroupPrefix: db.getGroupPrefix,
  allowSelfCommands: config.allowSelfCommands,
  announceGroupId: config.announceGroupId,
  onMessage: resilience.receive,
  onDisconnect: resilience.disconnected,
  onReconnect: resilience.reconnected,
  onConnectionOpen: router.reprocessPendingAiMentions,
  onSynced: resilience.synced,
  onIdentity: db.linkIdentity,
});

const dailyPhrases = createDailyPhraseScheduler({
  getActiveGroups: connection.getActiveGroups,
  sendText: connection.sendText,
});
dailyPhrases.start();

resilience.watch(connection.checkAlive);

function shutdown(signal) {
  log.info(`${signal} recebido, encerrando...`);
  resilience.stop();
  dailyPhrases.stop();
  gameManager.endAll(); // cancela todos os timers
  connection.stop();
  db.close();
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
