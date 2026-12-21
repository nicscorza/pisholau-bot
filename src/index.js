// Entrypoint: inicializa banco, gerenciador de jogos, router e conexão com o WhatsApp.
import { config } from './config.js';
import { log } from './core/logger.js';
import { createDatabase } from './db/database.js';
import { GameManager } from './core/gameManager.js';
import { createRouter } from './core/router.js';
import { connectToWhatsApp } from './core/connection.js';
import { games } from './games/index.js';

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

log.info(`Pisholau iniciando — jogos: ${games.map((g) => g.name).join(', ')}`);

const connection = await connectToWhatsApp({
  authDir: config.authDir,
  logLevel: config.baileysLogLevel,
  prefix: config.prefix,
  getGroupPrefix: db.getGroupPrefix,
  allowSelfCommands: config.allowSelfCommands,
  announceGroupId: config.announceGroupId,
  onMessage: router.handle,
  onIdentity: db.linkIdentity,
});

function shutdown(signal) {
  log.info(`${signal} recebido, encerrando...`);
  gameManager.endAll(); // cancela todos os timers
  connection.stop();
  db.close();
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
