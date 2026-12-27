// Configuração central, lida de variáveis de ambiente (.env).
import dotenv from 'dotenv';
dotenv.config();
dotenv.config({ path: '.env.local', override: true });

export const OWNER_JID = process.env.OWNER_JID?.trim() || '102302077702167@lid';
export const OWNER_NAME = process.env.OWNER_NAME?.trim() || 'Nícolas';

export const config = {
  prefix: process.env.PREFIX || '!',
  dbPath: process.env.DB_PATH || 'data/pisholau.db',
  authDir: process.env.AUTH_DIR || 'auth_info',
  ownerJid: OWNER_JID,
  ownerName: OWNER_NAME,
  baileysLogLevel: process.env.BAILEYS_LOG_LEVEL || 'silent',
  allowSelfCommands: process.env.ALLOW_SELF_COMMANDS === 'true',
  commandCooldownMs: Number(process.env.COMMAND_COOLDOWN_MS) || 2000,
  announceGroupId: process.env.ANNOUNCE_GROUP_ID?.trim() || '',
  dailyPhraseTime: process.env.DAILY_PHRASE_TIME?.trim() || '09:00',
  dailyPhraseTimeZone: process.env.DAILY_PHRASE_TIMEZONE?.trim() || 'America/Sao_Paulo',
};
