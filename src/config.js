// Configuração central, lida de variáveis de ambiente (.env).
import 'dotenv/config';

export const config = {
  prefix: process.env.PREFIX || '!',
  dbPath: process.env.DB_PATH || 'data/pisholau.db',
  authDir: process.env.AUTH_DIR || 'auth_info',
  baileysLogLevel: process.env.BAILEYS_LOG_LEVEL || 'silent',
  allowSelfCommands: process.env.ALLOW_SELF_COMMANDS === 'true',
  commandCooldownMs: Number(process.env.COMMAND_COOLDOWN_MS) || 2000,
  announceGroupId: process.env.ANNOUNCE_GROUP_ID?.trim() || '',
};
