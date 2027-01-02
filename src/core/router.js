// Router: interpreta comandos e despacha para o jogo certo.
// Não conhece Baileys — recebe um `ctx` já montado pela camada de conexão (ou pelo mock):
//   { transport, groupJid, senderJid, senderName, text, key, isGroup }
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { log, errMsg } from './logger.js';
import {
  formatMention,
  formatRanking,
  formatRecord,
  formatXpRanking,
  getLevelTitle,
  jidToNumber,
  plural,
} from './utils.js';
import { CARD_THEMES, generateLevelUpCard, generateProfileCard } from '../utils/profileCard.js';
import {
  calculateShipPercent,
  generateMarriageCard,
  generateShipCard,
  getShipTier,
} from '../utils/shipCard.js';
import { shopItems } from '../data/shopItems.js';
import {
  CRIME_FAIL_PHRASES,
  CRIME_WIN_PHRASES,
  DEFAULT_JOB_ID,
  JOBS,
  MARKET_INTERVAL_MS,
  MAX_BET,
  WORK_PHRASES,
  jobByIdOrNumber,
  marketAssetByCode,
  randomInt,
} from '../data/economy.js';
import { getXpProgress } from '../utils/xpProgress.js';
import { getOwnerJids, OWNER_JID } from '../config.js';
import { hasVipAccess } from '../db/database.js';
import {
  createSticker,
  createStickerFromImageBuffer,
  createStickerFromVideoBuffer,
  isSupportedStickerFit,
  renameSticker,
} from '../utils/sticker.js';
import {
  fetchWeather,
  flipCoin,
  formatWeatherMessage,
  parseAndDrawLottery,
  parsePollInput,
  rollDice,
} from '../utils/utilities.js';
import {
  cleanupTempDir,
  createDownloadTempDir,
  downloadAudioMp3,
  downloadImageFromUrl,
  downloadVideo,
  extractUrl,
  isPlaylistUrl,
  isYouTubeAntiBotError,
  resolveStickerMediaFromUrl,
} from '../utils/mediaDownloader.js';
import { generateReply } from '../services/ai.js';
import {
  maybeApplyTypo,
  resolveTypoDelayMs,
  resolveTypoCorrectionDelayMs,
  resolveReplyDelayMs,
  resolveSplitDelayMs,
} from '../utils/aiTypo.js';
import { hasProviderCredentials } from '../services/aiProviders.js';
import { createAiUsageAlerts } from '../services/aiUsageAlerts.js';
import {
  canonicalId,
  formatBrl,
  formatDate,
  formatDateTime,
  freeLimitMultiplier,
  getFreeLimits,
  getHourKey,
  getVipFriendLimits,
  getLocalDateKey,
  getVipSettings,
  isFreeAiAllowlistBlocked,
  isGroupSlotMember,
  isVipGroupActive,
  resolveAiAccess,
  resolveUserVip,
  resolveVipGroup,
} from '../services/vip.js';
import { createAutoResponder } from '../services/autoResponses.js';
import {
  MAX_TTS_CHARS,
  normalizeTtsText,
  synthesizeTtsOgg,
} from '../services/tts.js';
import { createCooldownLimiter } from '../utils/cooldown.js';
import {
  convertToOggOpus,
  isOggOpusFile,
  VOICE_MIMETYPE,
} from '../utils/audio.js';
import {
  collectDiagnostics,
  formatBytes,
  formatDiagnosticsMessage,
} from '../services/diagnostics.js';
import {
  claimGreeting,
  claimPrivateIntroduction,
  completeGreeting,
  configureGreetingStore,
  completePrivateIntroduction,
  getRecentChatMessages,
  releaseGreeting,
  releasePrivateIntroduction,
  rememberChatMessage,
} from '../services/aiContext.js';
import { createJsonStore } from '../services/jsonStore.js';
import {
  createFeedbackStore,
  FEEDBACK_LABELS,
  formatFeedbackAnswer,
  formatFeedbackLog,
  MAX_FEEDBACK_LENGTH,
} from '../services/feedbacks.js';

export const AI_RECOVERY_PHRASES = Object.freeze([
  'mal aí, caí rapidinho aqui mas já voltei',
  'opa, a conexão deu uma oscilada aqui, mas já voltei',
  'relaxa, só tirei um cochilo rapidinho e voltei',
  'foi mal, caí por um instante mas já tô de volta',
  'eita, deu uma caída rápida aqui, mas já voltei',
  'calma que eu só dei uma piscada e já voltei',
  'desculpa a queda rápida, mas já tô aqui de novo',
]);

const senderIds = (ctx) => [ctx.senderJid, ...(ctx.senderAltJids ?? [])];
const bioGraphemeSegmenter = new Intl.Segmenter('pt-BR', { granularity: 'grapheme' });
export function mentionsBotName(text) {
  const normalized = String(text ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  return /(?<![a-z0-9_])(?:pisholau|bot)(?![a-z0-9_])/i.test(normalized);
}
const isVip = (ctx, db) => senderIds(ctx).some((id) => hasVipAccess(db, id));

const normalizeNameKey = (value) =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

const SYMBOL_NAME_ALIASES = {
  '.': ['ponto', 'ponto final'],
  ',': ['virgula', 'vírgula'],
  '?': ['interrogacao', 'interrogação', 'ponto de interrogacao', 'ponto de interrogação'],
  '!': ['exclamacao', 'exclamação', 'ponto de exclamacao', 'ponto de exclamação'],
  '~': ['til'],
  '-': ['traco', 'traço', 'hifen', 'hífen', 'menos'],
  '_': ['underline', 'sublinhado', 'tracinho'],
  '@': ['arroba'],
  '#': ['cerquilha', 'jogo da velha', 'hashtag'],
  '*': ['asterisco'],
  '+': ['mais', 'soma'],
  '=': ['igual'],
  '...': ['reticencias', 'reticências'],
};

const cleanReference = (value) => normalizeNameKey(value)
  .replace(/^(?:e\s+)?(?:o|a|os|as|um|uma|esse|essa|este|esta|aquele|aquela)\s+/, '')
  .trim();

const cleanAliasValue = (value) => {
  let alias = String(value ?? '').trim()
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    .replace(/[.,;!?]+$/g, '')
    .trim();
  alias = alias.split(/\s+(?:e|mas|que|porque|quando|depois)\s+/i)[0].trim();
  if (!alias || alias.length > 40 || /^[!\/#]/.test(alias)) return '';
  return alias;
};

/** Reconhece frases curtas do tipo "o ponto se chama Renata" e "meu nome é Ana". */
export function parseAliasStatements(rawText) {
  const text = String(rawText ?? '')
    .trim()
    .replace(/^(?:pisholau|bot)\b[\s,:;-]*/i, '');
  if (!text || text.length > 400) return [];
  const results = [];
  const aliasPattern = `([\\p{L}][^,.;!?\\n]{0,40}?)`;
  const selfPatterns = [
    new RegExp(`\\b(?:meu nome (?:é|e)|eu me chamo|me chama de|pode me chamar de)\\s+${aliasPattern}(?=\\s+(?:e|mas|que|porque)\\b|[,.;!?]|$)`, 'iu'),
    new RegExp(`\\bmeu nome (?:é|e)\\s+${aliasPattern}`, 'iu'),
  ];
  for (const pattern of selfPatterns) {
    const match = text.match(pattern);
    if (match) {
      const alias = cleanAliasValue(match[1]);
      if (alias) {
        results.push({ kind: 'self', alias });
        break;
      }
    }
  }
  const verbs = '(?:se chama|chama-se|é chamad[oa] de|eh chamad[oa] de|pode (?:ser )?chamad[oa] de|pode (?:ser )?chamar de|na verdade (?:é|se chama)|na real (?:é|se chama))';
  const pronounPattern = new RegExp(
    `\\b(?:ele|ela|essa pessoa|esse cara|essa mina|o nome (?:dele|dela)|dele|dela)\\s+${verbs}\\s+${aliasPattern}(?=\\s+(?:e|mas|que|porque)\\b|[,.;!?]|$)`,
    'iu',
  );
  const pronounMatch = text.match(pronounPattern);
  if (pronounMatch) {
    const alias = cleanAliasValue(pronounMatch[2]);
    if (alias) results.push({ kind: 'pronoun', alias });
  }
  const generalPattern = new RegExp(
    `(?:^|[,;]\\s*)([^,;.!?\\n]{1,70}?)\\s+${verbs}\\s+${aliasPattern}(?=\\s+(?:e|mas|que|porque)\\b|[,.;!?]|$)`,
    'iu',
  );
  const generalMatch = text.match(generalPattern);
  if (generalMatch) {
    const alias = cleanAliasValue(generalMatch[2]);
    let reference = String(generalMatch[1] ?? '').trim()
      .replace(/^(?:e|então|entao|olha|tipo|tipo assim)\s+/i, '')
      .trim();
    reference = reference.replace(/^(?:o|a|um|uma|esse|essa|aquele|aquela)\s+/i, '').trim();
    if (alias && reference) results.push({ kind: 'reference', reference, alias });
  }
  return results;
}

export function hasAliasStatement(text) {
  return parseAliasStatements(text).length > 0;
}
const normalizeThemeName = (value) => String(value ?? '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .replace(/[^a-z0-9]/g, '');
const resolveThemeId = (value) => {
  const normalized = normalizeThemeName(value);
  if (normalized === 'default' || normalized === 'padrao') return 'padrao';
  const namedTheme = shopItems.find(({ name, type }) =>
    type === 'theme' && normalizeThemeName(name) === normalized);
  return namedTheme?.id ??
    Object.keys(CARD_THEMES).find((themeId) => normalizeThemeName(themeId) === normalized);
};
const DEFAULT_THEME_ID = 'padrao';
const themePrice = (themeId) =>
  shopItems.find(({ id, type }) => id === themeId && type === 'theme')?.price ?? 1_000;
const hasThemeAccess = (ctx, db, themeId, userId = ctx.senderJid) => {
  if (!Object.hasOwn(CARD_THEMES, themeId)) return false;
  if (themeId === DEFAULT_THEME_ID || db.hasUserItem(ctx.groupJid, userId, themeId)) return true;
  return userId === ctx.senderJid ? isVip(ctx, db) : hasVipAccess(db, userId);
};
const LEGACY_BACKGROUND_NAMES = new Map([
  ['noite-neon', 'Noite Neon'],
  ['oceano', 'Oceano'],
  ['cyber-roxo', 'Cyber Roxo'],
  ['dourado-dark', 'Dourado Dark'],
]);

const ASSETS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../assets');
const DEFAULT_AVATAR = path.join(ASSETS_DIR, 'default-avatar.png');
const BACKGROUNDS_DIR = path.join(ASSETS_DIR, 'backgrounds');
const MAX_BACKGROUND_SIZE = 1800; // o card desenha o fundo em 900x260
const PENDING_AI_MENTIONS_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../data/pending-ai-mentions.json',
);
const PENDING_AI_MENTION_MAX_AGE_MS = 5 * 60 * 1_000;
const MAX_RECOVERED_AI_MENTIONS = 5;
const AI_REPLY_LINE_DELAY_MS = 500;
export const MESSAGE_XP_COOLDOWN_MS = 7_000;
export const MESSAGE_XP_AMOUNT = 1;
export const LEVEL_UP_BASE_COIN_REWARD = 500;
export const LEVEL_UP_COIN_PER_LEVEL = 100;
// Compatibilidade: o valor base da fórmula 500 + (nível * 100).
export const LEVEL_UP_COIN_REWARD = LEVEL_UP_BASE_COIN_REWARD;
export function levelUpCoinsForLevel(level) {
  const reached = Math.max(1, Math.trunc(Number(level) || 1));
  return LEVEL_UP_BASE_COIN_REWARD + reached * LEVEL_UP_COIN_PER_LEVEL;
}
export const AVISO_GROUP_DELAY_MS = 2_500;
export const AVISO_CONFIRM_TIMEOUT_MS = 60_000;
export const FREE_LIMIT_WARNING_COOLDOWN_MS = 15 * 60 * 1000;
export const MARRIAGE_COST = 1_000;
export const DIVORCE_COST = 150;
export const MARRIAGE_TIMEOUT_MS = 60_000;

export function parseAvisoArgs(rawInput, nowMs = Date.now()) {
  let text = String(rawInput ?? '').trim();
  let simulate = false;
  let hereOnly = false;
  let title = 'AVISO';
  let scheduledAt = null;
  let scheduleError = null;

  // --titulo "TEXTO" | --titulo='TEXTO' | --titulo TEXTO
  text = text.replace(
    /(^|\s)--titulo(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))(?=\s|$)/i,
    (_m, leading, dq, sq, bare) => {
      const value = (dq ?? sq ?? bare ?? '').trim();
      if (value) title = value;
      return leading;
    },
  );

  // --simular / --dry / --aqui
  text = text.replace(/(^|\s)--(simular|dry|aqui)(?=\s|$)/gi, (_m, leading, flag) => {
    if (flag.toLowerCase() === 'aqui') hereOnly = true;
    else simulate = true;
    return leading;
  });

  // --em 30m | 2h | 1h30m | 45s
  text = text.replace(/(^|\s)--em(?:=|\s+)(\S+)(?=\s|$)/i, (_m, leading, spec) => {
    const match = String(spec).toLowerCase().match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
    if (!match || (!match[1] && !match[2] && !match[3])) {
      scheduleError = 'Formato inválido para *--em*. Use exemplos como `--em 30m`, `--em 2h` ou `--em 1h30m`.';
      return leading;
    }
    const ms =
      (Number(match[1] || 0) * 3600 +
        Number(match[2] || 0) * 60 +
        Number(match[3] || 0)) * 1000;
    if (ms <= 0 || ms > 7 * 24 * 60 * 60 * 1000) {
      scheduleError = 'O tempo de *--em* deve estar entre 1s e 7 dias.';
      return leading;
    }
    scheduledAt = nowMs + ms;
    return leading;
  });

  // --hora HH:MM (próxima ocorrência no horário local)
  text = text.replace(/(^|\s)--hora(?:=|\s+)(\S+)(?=\s|$)/i, (_m, leading, spec) => {
    const match = String(spec).match(/^(\d{1,2}):(\d{2})$/);
    if (!match) {
      scheduleError = 'Formato inválido para *--hora*. Use `HH:MM`, ex.: `--hora 18:30`.';
      return leading;
    }
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
      scheduleError = 'Horário inválido para *--hora*. Use entre `00:00` e `23:59`.';
      return leading;
    }
    const target = new Date(nowMs);
    target.setHours(hours, minutes, 0, 0);
    if (target.getTime() <= nowMs) {
      target.setDate(target.getDate() + 1);
    }
    scheduledAt = target.getTime();
    return leading;
  });

  return {
    simulate,
    hereOnly,
    title,
    scheduledAt,
    scheduleError,
    // Preserva quebras de linha e parágrafos; só normaliza espaços horizontais
    // deixados pela remoção das flags (nunca usa \s, que também consome \n).
    message: text.replace(/[ \t]{2,}/g, ' ').trim(),
  };
}
export const INTRUDER_REPLY_COOLDOWN_MS = 8_000;
// Broncas de intruso em jogos individuais: texto local, sem chamar IA nem gastar cota.
const INTRUDER_REPLY_TEMPLATES = [
  ({ intruder, player, playerName, game }) =>
    `${intruder} para de jogar no lugar de ${playerName} (${player}), ele tá na vez no ${game}`,
  ({ intruder, player, playerName, game }) =>
    `${intruder} calma lá, quem tá na vez é ${playerName} (${player}). Vai ter que esperar ele terminar o ${game}`,
  ({ intruder, player, playerName, game }) =>
    `${intruder} sem jogar no lugar dos outros! ${playerName} (${player}) tá na vez — espera ele terminar o ${game}`,
  ({ intruder, player, playerName, game }) =>
    `${intruder} deixa o ${playerName} (${player}) jogar em paz, ele tá na vez no ${game}`,
  ({ intruder, player, playerName, game }) =>
    `${intruder} essa partida de ${game} é do ${playerName} (${player}), espera a sua vez`,
];
const MAX_VIP_PHOTO_INPUT_SIZE = 16 * 1024 * 1024;
const XP_OFF_REMINDER_EVERY = 3;
const ANSWERED_AI_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
const RANKING_CATEGORIES = [
  ['forca', 'vitórias'],
  ['termo', 'vitórias'],
  ['milhao', 'vitórias'],
  ['gartic', 'acertos'],
  ['bandeira', 'acertos'],
];

const normalizeForAffinity = (value) =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

/** Perguntas diretas sobre o funcionamento/comandos do bot. */
export function asksHowBotWorks(text) {
  return /\b(como (?:voce |vc |ce |o bot |isso |ele )?funciona|(?:quais|que|cade os?) (?:sao )?(?:os )?(?:seus )?(?:comandos?|jogos)|(?:o que|oq) (?:voce|vc|ce|o bot|ele) (?:faz|sabe fazer)|(?:o que|oq) (?:da pra|posso) (?:jogar|fazer)|como (?:que )?(?:se )?(?:joga|jogo|usa|uso)|lista de comandos)\b/
    .test(normalizeForAffinity(text));
}

/** Pergunta que pede uma pessoa do grupo: 'sorteio' | 'positive' | 'other' | null. */
export function detectPeopleQuestion(text) {
  const t = String(text ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (/\b(?:sorteia|sorteie|sortear|sorteio)\b/.test(t)) return 'sorteio';
  const affinity = detectAffinityQuestion(text);
  const aboutPeople = affinity
    || /\bquem\b.{0,30}\b(?:mais|menos|melhor|pior)\b/.test(t)
    || /\bquem (?:do grupo|daqui|aqui|da galera)\b/.test(t)
    || /\b(?:escolhe|escolha|marca|elogia|elogie|zoa|zoe|desafia|desafie|xinga)\b.{0,20}\b(?:alguem|uma pessoa|um membro|algum membro|um de nos)\b/.test(t);
  if (!aboutPeople) return null;
  if (affinity === 'love') return 'positive';
  const negative = affinity === 'hate' || /\b(?:menos|pior|chato|feio|burro|zoa|zoe|xinga|ruim|corno)\b/.test(t);
  const positive = /\b(?:elogia|elogie|melhor|legal|inteligente|lindo|linda|bonito|bonita|gato|gata|brabo|foda|gente boa|engracado|esperto|craque|humilde)\b/.test(t);
  return positive && !negative ? 'positive' : 'other';
}

/** Detecta perguntas do tipo "quem você mais ama/odeia no grupo?". */
export function detectAffinityQuestion(text) {
  const normalized = normalizeForAffinity(text);
  if (!/\bquem\b/.test(normalized)) return null;
  if (/\b(odeia|odeio|detesta|detesto|desgosta|desgosto|menos gosta|menos curte|mais chato|inimig|zoaria|zoa mais|mais zoa)\b/.test(normalized)) {
    return 'hate';
  }
  if (/\b(ama|amo|gosta mais|mais gosta|curte mais|mais curte|prefere|favorit[oa])\b/.test(normalized)) {
    return 'love';
  }
  return null;
}

/**
 * Aceita link e modo de corte de !fig / !figsom em qualquer ordem:
 * ex.: ['inteiro', 'https://...'] ou ['https://...', 'inteiro'].
 */
export function parseStickerCommandArgs(args = []) {
  let url = null;
  const rest = [];
  for (const rawArg of args) {
    const token = String(rawArg ?? '').trim();
    if (!token) continue;
    const foundUrl = extractUrl(token);
    if (foundUrl && !url) {
      url = foundUrl;
    } else {
      rest.push(token);
    }
  }
  const fit = rest.find((token) => isSupportedStickerFit(token)) ?? rest[0];
  return { url, fit };
}

export function parseShipTextArgs(rawText) {
  const clean = (value) => String(value ?? '')
    .trim()
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const raw = clean(rawText);
  if (!raw) return [];
  const pipeParts = raw.split('|').map(clean).filter(Boolean);
  if (pipeParts.length >= 2) return pipeParts.slice(0, 2);
  const pairMatch = raw.match(/^(.+?)\s+(?:e|&)\s+(.+)$/iu);
  if (pairMatch) {
    const first = clean(pairMatch[1]);
    const second = clean(pairMatch[2]);
    if (first && second) return [first, second];
  }
  return [raw];
}

export function createRouter({
  games,
  gameManager,
  db,
  prefix = '!',
  cooldownMs = 2000,
  heavyCommandCooldownMs,
  aiTriggerCooldownMs,
  triggerBackup = null,
  runDiagnostics = null,
  ttsSynthesize = synthesizeTtsOgg,
  dbPath = null,
  onError = null,
  pendingAiMentionsPath = PENDING_AI_MENTIONS_PATH,
  autoResponsesPath,
  xpCooldownMs = MESSAGE_XP_COOLDOWN_MS,
  logGroupId = null,
  getActiveGroups = null,
  avisoDelayMs = AVISO_GROUP_DELAY_MS,
  avisoConfirmTimeoutMs = AVISO_CONFIRM_TIMEOUT_MS,
  marriageTimeoutMs = MARRIAGE_TIMEOUT_MS,
  vipPhotosDir = null,
  intruderCooldownMs = INTRUDER_REPLY_COOLDOWN_MS,
}) {
  const resolveOptionalCooldown = (value, fallbackWhenEnabled) => {
    if (value !== undefined && value !== null && value !== '') {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? Math.max(0, parsed) : fallbackWhenEnabled;
    }
    return cooldownMs > 0 ? fallbackWhenEnabled : 0;
  };
  const heavyCooldownMs = resolveOptionalCooldown(heavyCommandCooldownMs, 20_000);
  const aiCooldownMs = resolveOptionalCooldown(aiTriggerCooldownMs, 5_000);
  const heavyMediaCommands = new Set([
    'dl', 'baixar', 'mp3', 'tts', 'falar', 'fig', 'figsom', 's', 'sticker', 'renomear', 'rename',
  ]);
  const VIDEO_MIME_BY_EXT = new Map([
    ['.mp4', 'video/mp4'],
    ['.webm', 'video/webm'],
    ['.mov', 'video/quicktime'],
    ['.m4v', 'video/x-m4v'],
    ['.3gp', 'video/3gpp'],
    ['.gif', 'image/gif'],
  ]);
  const inferVideoMime = (filePath) =>
    VIDEO_MIME_BY_EXT.get(path.extname(String(filePath ?? '')).toLowerCase()) || 'video/mp4';
  const reportError = (error, context = {}) => {
    if (typeof onError !== 'function') return;
    try {
      const result = onError({ error, ...context });
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch (notifyError) {
      log.warn(`[erro] falha ao acionar aviso ao dono: ${errMsg(notifyError)}`);
    }
  };
  // Os demais arquivos de estado ficam ao lado da fila da IA (data/).
  const dataDir = path.dirname(pendingAiMentionsPath);
  const vipPhotoDirectory = vipPhotosDir || path.join(dataDir, 'perfil_vip');
  const announceDelayMs = Number.isFinite(Number(avisoDelayMs))
    ? Math.max(0, Number(avisoDelayMs))
    : AVISO_GROUP_DELAY_MS;
  const avisoConfirmLimitMs = Number.isFinite(Number(avisoConfirmTimeoutMs))
    ? Math.max(0, Number(avisoConfirmTimeoutMs))
    : AVISO_CONFIRM_TIMEOUT_MS;
  const marriageLimitMs = Number.isFinite(Number(marriageTimeoutMs))
    ? Math.max(0, Number(marriageTimeoutMs))
    : MARRIAGE_TIMEOUT_MS;
  const intruderCooldownLimitMs = Number.isFinite(Number(intruderCooldownMs))
    ? Math.max(0, Number(intruderCooldownMs))
    : INTRUDER_REPLY_COOLDOWN_MS;
  const intruderCooldown = new Map();
  const pendingProposals = new Map();
  const pendingDuels = new Map();
  const blackjackGames = new Map();
  const pendingAvisoConfirmations = new Map();
  const scheduledAvisoTimers = new Set();
  const coupleXpFraction = new Map();
  configureGreetingStore(path.join(dataDir, 'help-greeted.json'));
  const scheduledAvisosStore = createJsonStore(path.join(dataDir, 'scheduled-avisos.json'), []);
  const feedbacks = createFeedbackStore(path.join(dataDir, 'feedbacks.json'));
  const answeredStore = createJsonStore(path.join(dataDir, 'ai-answered.json'), []);
  const levelUpCounts = new Map();
  const autoResponder = createAutoResponder({ configPath: autoResponsesPath });
  const messageXpCooldownMs = Number.isFinite(Number(xpCooldownMs))
    ? Math.max(0, Number(xpCooldownMs))
    : MESSAGE_XP_COOLDOWN_MS;
  const ownerJids = () => {
    const ids = typeof getOwnerJids === 'function' ? getOwnerJids() : [];
    return ids.length ? ids : (OWNER_JID ? [OWNER_JID] : []);
  };
  const isOwnerId = (id) => {
    if (!id) return false;
    if (typeof db.isOwner === 'function') return db.isOwner(id);
    return ownerJids().some((ownerId) => id === ownerId);
  };
  const isOwner = (ctx) => senderIds(ctx).some((id) => isOwnerId(id));
  const isBotAddressed = (ctx) =>
    Boolean(ctx.isBotMentioned || ctx.isReplyToBot || ctx.isBotNameTriggered);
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

  const aiUsageAlerts = createAiUsageAlerts();
  async function sendLogGroupAlert(transport, message) {
    if (!logGroupId || typeof transport?.sendText !== 'function') {
      log.info(`[IA] alerta sem grupo de logs: ${String(message).replace(/\n/g, ' | ')}`);
      return false;
    }
    try {
      await transport.sendText(logGroupId, message);
      return true;
    } catch (error) {
      log.error(`falha ao enviar alerta de IA ao grupo de logs: ${errMsg(error)}`);
      return false;
    }
  }
  const notifyModelCooldown = (transport, info = {}) => {
    void aiUsageAlerts.notifyRateLimitCooldown({
      ...info,
      sendAlert: (message) => sendLogGroupAlert(transport, message),
    });
  };
  async function sendAiReply(ctx, message, { memberMentions = [], commandHint = null } = {}) {
    const sendStart = Date.now();
    log.info(`[sendAiReply] iniciando envio para ${ctx.groupJid}`);

    // 1. Fazer split da resposta em partes PRIMEIRO
    const lines = message.split('\n').map((line) => line.trim()).filter(Boolean)
      .slice(0, commandHint ? 2 : 3);
    if (commandHint) lines.push(commandHint);

    // 2. Aplicar typo em APENAS UMA parte (se sorteado)
    //    O typo é aplicado no texto completo, mas vamos identificar em qual parte ele caiu
    let typoPartIndex = -1;
    let typoData = null;
    if (lines.length > 0) {
      typoData = maybeApplyTypo(lines.join('\n'), Math.random, { prefix: ctx.prefix });
      if (typoData) {
        // Descobrir em qual linha o typo foi aplicado comparando os textos
        const originalLines = lines;
        const typoLines = typoData.text.split('\n');
        for (let i = 0; i < Math.min(originalLines.length, typoLines.length); i += 1) {
          if (originalLines[i] !== typoLines[i]) {
            typoPartIndex = i;
            break;
          }
        }
        // Se não encontrou diferença por linha, usa a primeira linha como fallback
        if (typoPartIndex < 0) typoPartIndex = 0;
      }
    }

    // 3. Delay inicial antes da primeira mensagem
    const initialDelay = resolveReplyDelayMs(Math.random, process.env);
    log.info(`[sendAiReply] delay inicial: ${initialDelay}ms`);
    await new Promise((resolve) => setTimeout(resolve, initialDelay));

    // 4. Enviar partes em sequência com a ordem correta do typo
    for (let index = 0; index < lines.length; index += 1) {
      // Delay entre splits (não aplica antes da primeira mensagem)
      if (index > 0) {
        const splitDelay = resolveSplitDelayMs(Math.random, process.env);
        log.info(`[sendAiReply] delay split[${index}]: ${splitDelay}ms`);
        await new Promise((resolve) => setTimeout(resolve, splitDelay));
      }

      // Determinar o conteúdo desta parte (com ou sem typo)
      const line = index === typoPartIndex && typoData ? typoData.text.split('\n')[index] : lines[index];

      // Só menciona quem realmente aparece como @número na linha
      const lineMentions = [...new Set(
        memberMentions
          .filter((jid) => jid && new RegExp(`@${jidToNumber(jid)}(?!\\d)`).test(line)),
      )];

      const sendMsgStart = Date.now();
      let sent;
      try {
        sent = await ctx.transport.sendText(
          ctx.groupJid,
          line,
          lineMentions,
          index === 0 ? ctx.msg ?? null : null,
        );
      } catch (error) {
        if (index === 0) throw error;
        log.warn(`[${ctx.groupJid}] resposta da IA enviada só em parte: ${errMsg(error)}`);
        return true;
      }
      if (!sent) return index > 0;

      if (index === 0) {
        const firstMsgTime = Date.now() - sendStart;
        log.info(`[sendAiReply] primeira mensagem enviada em ${firstMsgTime}ms (delay=${initialDelay}ms, envio=${Date.now() - sendMsgStart}ms)`);
        await markAiMessageCompleted(ctx.groupJid, ctx.key);
      }

      // 5. Se esta parte tem typo, enviar correção IMEDIATAMENTE após delay curto
      if (index === typoPartIndex && typoData) {
        const correctionDelay = resolveTypoCorrectionDelayMs(Math.random, process.env);
        log.info(`[sendAiReply] delay correção typo: ${correctionDelay}ms`);
        await new Promise((resolve) => setTimeout(resolve, correctionDelay));
        try {
          const corrected = await ctx.transport.sendText(ctx.groupJid, typoData.correction);
          if (!corrected) {
            log.warn(`[${ctx.groupJid}] não foi possível enviar a correção de digitação da IA.`);
          }
        } catch (error) {
          log.warn(`[${ctx.groupJid}] falha ao enviar a correção de digitação da IA: ${errMsg(error)}`);
        }
      }
    }
    const totalTime = Date.now() - sendStart;
    log.info(`[sendAiReply] envio completo em ${totalTime}ms`);
    return true;
  }

  /** Envia uma resposta automática: texto simples ou mídia (foto, vídeo ou áudio como nota de voz). */
  async function sendAutoReply(ctx, reply) {
    const quoted = ctx.msg ?? null;
    const mentions = [ctx.senderJid];
    if (typeof reply === 'string') {
      return ctx.transport.sendText(ctx.groupJid, reply, mentions, quoted);
    }
    if (!reply || typeof reply !== 'object') return false;
    const caption = typeof reply.caption === 'string' ? reply.caption : '';
    if (reply.type === 'image') {
      if (typeof ctx.transport.sendImage !== 'function') {
        log.warn(`[${ctx.groupJid}] envio de foto indisponível no transporte; auto-resposta ignorada.`);
        return false;
      }
      return ctx.transport.sendImage(ctx.groupJid, reply.filePath, caption, mentions, quoted);
    }
    if (reply.type === 'video') {
      if (typeof ctx.transport.sendVideo !== 'function') {
        log.warn(`[${ctx.groupJid}] envio de vídeo indisponível no transporte; auto-resposta ignorada.`);
        return false;
      }
      return ctx.transport.sendVideo(ctx.groupJid, reply.filePath, caption, {
        mimetype: inferVideoMime(reply.filePath),
        mentions,
        quoted,
      });
    }
    if (reply.type === 'audio') {
      if (typeof ctx.transport.sendAudio !== 'function') {
        log.warn(`[${ctx.groupJid}] envio de áudio indisponível no transporte; auto-resposta ignorada.`);
        return false;
      }
      let tempDir = null;
      try {
        let audioPath = reply.filePath;
        if (!(await isOggOpusFile(audioPath))) {
          tempDir = await createDownloadTempDir('pisholau-resposta-audio-');
          const convertedPath = path.join(tempDir, 'voice.ogg');
          await convertToOggOpus(audioPath, convertedPath);
          audioPath = convertedPath;
        }
        return await ctx.transport.sendAudio(ctx.groupJid, audioPath, {
          mimetype: VOICE_MIMETYPE,
          ptt: true,
          quoted,
        });
      } finally {
        await cleanupTempDir(tempDir);
      }
    }
    log.warn(`[${ctx.groupJid}] tipo de auto-resposta desconhecido: ${reply.type}`);
    return false;
  }

  const messageXpCooldown = new Map();
  const resolveCanonicalId = (id) =>
    (typeof db.resolveUserId === 'function' ? db.resolveUserId(id) : id) ?? id;
  const isBotId = (jid, botIds = new Set()) => Boolean(
    jid && (
      botIds.has(jid)
      || botIds.has(resolveCanonicalId(jid))
      || Boolean(db.isBotJid?.(jid))
    )
  );
  const onlyOfficialBotMarriage = (jid, botIds) => {
    if (!isOwnerId(jid)) return false;
    if (db.getExtraMarriage?.(jid)) return false;
    const marriage = db.getMarriage?.(jid);
    return !marriage || isBotId(marriage.partner_jid, botIds);
  };
  const userHasVipAccess = (ctx, jid) => {
    if (!jid) return false;
    if (resolveCanonicalId(jid) === resolveCanonicalId(ctx.senderJid)) return isVip(ctx, db);
    return hasVipAccess(db, jid);
  };
  const levelUpRewardBetween = (previousXp, newXp) => {
    const previousLevel = getXpProgress(previousXp).level;
    const newLevel = getXpProgress(newXp).level;
    const levelsGained = newLevel - previousLevel;
    if (levelsGained <= 0) return null;
    let coins = 0;
    for (let level = previousLevel + 1; level <= newLevel; level += 1) {
      coins += levelUpCoinsForLevel(level);
    }
    return { levelsGained, coins };
  };
  const grantLevelUpCoins = (groupJid, userId, previousXp, newXp) => {
    const reward = levelUpRewardBetween(previousXp, newXp);
    if (!reward) return null;
    db.addRewards(groupJid, userId, { coins: reward.coins, xp: 0 });
    return reward;
  };
  const heavyCooldown = createCooldownLimiter();
  const aiCooldownLast = new Map();
  const aiCooldownFeedbackCounters = new Map();
  const aiCooldownWarningAt = new Map();
  const freeLimitWarningAt = new Map();

  const aiCooldownScopeKey = (ctx) => (ctx.isGroup
    ? `group:${ctx.groupJid}`
    : `private:${resolveCanonicalId(ctx.senderJid) ?? ctx.senderJid}`);

  async function reactToAiCooldownFeedback(ctx, settings = getVipSettings()) {
    const scopeKey = aiCooldownScopeKey(ctx);
    try {
      if (typeof ctx.transport.react === 'function') {
        await ctx.transport.react(ctx.groupJid, ctx.key, '🤐');
      }
    } catch (error) {
      log.warn(`[${ctx.groupJid}] falha ao reagir ao cooldown da IA: ${errMsg(error)}`);
    }
    const now = Date.now();
    const count = (aiCooldownFeedbackCounters.get(scopeKey) ?? 0) + 1;
    const threshold = Math.max(1, Number(settings.cooldownReactionThreshold) || 5);
    if (count < threshold) {
      aiCooldownFeedbackCounters.set(scopeKey, count);
      return;
    }
    aiCooldownFeedbackCounters.set(scopeKey, 0);
    const lastWarning = aiCooldownWarningAt.get(scopeKey);
    const interval = Math.max(0, Number(settings.cooldownWarningIntervalMs) || 0);
    if (lastWarning !== undefined && now - lastWarning < interval) return;
    aiCooldownWarningAt.set(scopeKey, now);
    await say(ctx, 'Opa, tô com muita demanda agora! Respira um pouquinho e já te respondo 😅');
  }

  function checkAiCooldown(ctx, access, now = Date.now()) {
    if (isOwner(ctx)) return { limited: false, remainingMs: 0 };
    const userId = resolveCanonicalId(ctx.senderJid) ?? ctx.senderJid;
    const checks = [];
    const settings = access.settings ?? getVipSettings();
    if (access.tierAccess === 'vip_grupo' && access.groupVip) {
      const userMs = Math.max(0, Number(access.groupVip.user_cooldown_sec ?? settings.vipGroupDefaultUserCooldownSec)) * 1_000;
      const groupMs = Math.max(0, Number(access.groupVip.group_cooldown_sec ?? settings.vipGroupDefaultGroupCooldownSec)) * 1_000;
      checks.push({ key: `vip-group-user:${ctx.groupJid}:${userId}`, ms: userMs });
      checks.push({ key: `vip-group-chat:${ctx.groupJid}`, ms: groupMs });
    } else if (access.tierAccess === 'vip+') {
      checks.push({
        key: `vip-plus:${ctx.isGroup ? ctx.groupJid : 'pv'}:${userId}`,
        ms: Math.max(0, Number(settings.vipPlusCooldownSec) || 0) * 1_000,
      });
    } else {
      checks.push({
        key: `ai:${ctx.isGroup ? ctx.groupJid : 'pv'}:${userId}`,
        ms: Math.max(0, Number(aiCooldownMs) || 0),
      });
    }
    let limited = false;
    let remainingMs = 0;
    for (const check of checks) {
      if (!(check.ms > 0)) continue;
      const previous = aiCooldownLast.get(check.key);
      if (previous !== undefined && now - previous < check.ms) {
        limited = true;
        remainingMs = Math.max(remainingMs, check.ms - (now - previous));
      }
    }
    if (limited) return { limited: true, remainingMs };
    for (const check of checks) {
      if (check.ms > 0) aiCooldownLast.set(check.key, now);
    }
    if (aiCooldownLast.size > 5_000) {
      for (const [key, timestamp] of aiCooldownLast) {
        if (now - timestamp > 3_600_000) aiCooldownLast.delete(key);
      }
    }
    return { limited: false, remainingMs: 0 };
  }

  async function warnFreeAiAllowlist(ctx, { now }) {
    // Mesmo cooldown de 15 min por grupo do aviso de limite: dentro da janela
    // apenas reage com 🤐, sem reenviar texto.
    const key = ctx.isGroup
      ? `group:${ctx.groupJid}`
      : `user:${resolveCanonicalId(ctx.senderJid) ?? ctx.senderJid}`;
    const lastWarning = freeLimitWarningAt.get(key);
    if (lastWarning !== undefined && now - lastWarning < FREE_LIMIT_WARNING_COOLDOWN_MS) {
      try {
        if (typeof ctx.transport?.react === 'function') {
          await ctx.transport.react(ctx.groupJid, ctx.key, '🤐');
        }
      } catch (error) {
        log.warn(`[${ctx.groupJid}] falha ao reagir ao bloqueio da IA de teste: ${errMsg(error)}`);
      }
      return false;
    }
    freeLimitWarningAt.set(key, now);
    if (freeLimitWarningAt.size > 5_000) {
      for (const [entryKey, timestamp] of freeLimitWarningAt) {
        if (now - timestamp >= FREE_LIMIT_WARNING_COOLDOWN_MS) freeLimitWarningAt.delete(entryKey);
      }
    }
    const helpCommand = `${ctx.prefix ?? prefix}ajuda`;
    await say(
      ctx,
      'Opa! Eu sou o Pisholau 👋 No momento, minha IA gratuita está em fase de testes em apenas alguns grupos. ' +
      `Mas todos os jogos e comandos continuam liberados — manda *${helpCommand}* pra ver tudo que eu faço!`,
    );
    return true;
  }

  async function warnFreeAiLimit(ctx, { scopeType, scopeId, hourLimit, dayLimit, now, vipFriend = false }) {
    // Cooldown fixo de 15 min por grupo (ou por usuário no PV): dentro da janela
    // não reenvia o aviso, apenas reage com 🤐 para sinalizar o bloqueio.
    const key = ctx.isGroup
      ? `group:${ctx.groupJid}`
      : `user:${resolveCanonicalId(ctx.senderJid) ?? ctx.senderJid}`;
    const lastWarning = freeLimitWarningAt.get(key);
    if (lastWarning !== undefined && now - lastWarning < FREE_LIMIT_WARNING_COOLDOWN_MS) {
      try {
        if (typeof ctx.transport?.react === 'function') {
          await ctx.transport.react(ctx.groupJid, ctx.key, '🤐');
        }
      } catch (error) {
        log.warn(`[${ctx.groupJid}] falha ao reagir ao limite de IA: ${errMsg(error)}`);
      }
      return false;
    }
    freeLimitWarningAt.set(key, now);
    if (freeLimitWarningAt.size > 5_000) {
      for (const [entryKey, timestamp] of freeLimitWarningAt) {
        if (now - timestamp >= FREE_LIMIT_WARNING_COOLDOWN_MS) freeLimitWarningAt.delete(entryKey);
      }
    }
    const where = ctx.isGroup ? 'deste grupo' : 'seu atendimento privado';
    const message = vipFriend
      ? `⏳ O limite de IA do VIP amigo foi atingido (${hourLimit}/hora e ${dayLimit}/dia). ` +
        'Aguarde um pouco para continuar.'
      : `⏳ O limite gratuito de IA ${where} foi atingido (${hourLimit}/hora e ${dayLimit}/dia). ` +
        `Use *${ctx.prefix}vip* para liberar mais respostas.`;
    await say(ctx, message);
    return true;
  }

  /**
   * Valida acesso VIP, cooldown e limites gratuitos antes de chamar a IA.
   * A cota só é consumida depois de uma resposta válida da IA (ver recordAiUsageFromGate).
   * Retorna `{ access, now, freeQuota }` quando liberado, ou `null` após reação/aviso.
   */
  async function prepareAiRequest(ctx, { skipCooldown = false } = {}) {
    const now = Date.now();
    let access = resolveAiAccess(db, {
      isGroup: Boolean(ctx.isGroup),
      groupJid: ctx.groupJid,
      userIds: senderIds(ctx),
      nowMs: now,
    });
    if (isOwner(ctx) && access.tierAccess === 'free') {
      access = { ...access, tierAccess: 'vip', ownerOverride: true };
    }
    if (access.tierAccess === 'free' && isFreeAiAllowlistBlocked(access.settings, {
      isGroup: Boolean(ctx.isGroup),
      groupJid: ctx.groupJid,
    })) {
      await warnFreeAiAllowlist(ctx, { now });
      return null;
    }
    if (!skipCooldown) {
      const cooldown = checkAiCooldown(ctx, access, now);
      if (cooldown.limited) {
        await reactToAiCooldownFeedback(ctx, access.settings);
        return null;
      }
    }
    let freeQuota = null;
    const vipFriend = access.tierAccess === 'vip' && !isOwner(ctx) && !access.ownerOverride;
    if (access.tierAccess === 'free' || vipFriend) {
      const settings = access.settings;
      const economy = freeLimitMultiplier(db, access.dateKey, now) < 1;
      const { hourLimit, dayLimit } = vipFriend
        ? getVipFriendLimits(settings, economy)
        : getFreeLimits(Boolean(ctx.isGroup), settings, economy);
      const scopeType = !vipFriend && ctx.isGroup ? 'group' : 'user';
      const scopeId = scopeType === 'group'
        ? ctx.groupJid
        : (resolveCanonicalId(ctx.senderJid) ?? ctx.senderJid);
      const hourKey = getHourKey(now);
      const check = typeof db.checkFreeAiUsage === 'function'
        ? db.checkFreeAiUsage({
            date: access.dateKey,
            hourKey,
            scopeType,
            scopeId,
            hourLimit,
            dayLimit,
          })
        : (() => {
            const usage = typeof db.getFreeAiUsage === 'function'
              ? db.getFreeAiUsage({ date: access.dateKey, hourKey, scopeType, scopeId })
              : { hour: 0, day: 0 };
            return {
              allowed: usage.hour < hourLimit && usage.day < dayLimit,
              ...usage,
            };
          })();
      if (!check.allowed) {
        await warnFreeAiLimit(ctx, { scopeType, scopeId, hourLimit, dayLimit, now, vipFriend });
        return null;
      }
      freeQuota = {
        date: access.dateKey,
        hourKey,
        scopeType,
        scopeId,
      };
    }
    return { access, now, freeQuota };
  }

  const recordAiUsageFromGate = (gateOrAccess, usage, transport = null) => {
    const gate = gateOrAccess?.access ? gateOrAccess : { access: gateOrAccess, freeQuota: null };
    const access = gate.access;
    const nowMs = gate.now ?? Date.now();
    const date = access?.dateKey ?? getLocalDateKey(nowMs);
    const hourKey = getHourKey(nowMs);
    if (gate.freeQuota && typeof db.recordFreeAiUsage === 'function') {
      try {
        db.recordFreeAiUsage(gate.freeQuota);
      } catch (error) {
        log.warn(`[IA] falha ao registrar cota gratuita de IA: ${errMsg(error)}`);
      }
    }
    // Contabiliza o uso por modelo (inclusive grátis) para os alertas no grupo de logs.
    if (usage?.model && typeof db.recordAiModelUsage === 'function') {
      try {
        db.recordAiModelUsage({
          date,
          hourKey,
          model: usage.model,
          provider: usage.provider,
          tokensIn: usage.tokensIn,
          tokensOut: usage.tokensOut,
        });
        void aiUsageAlerts.checkModelUsage({
          db,
          provider: usage.provider,
          model: usage.model,
          at: nowMs,
          sendAlert: (message) => sendLogGroupAlert(transport, message),
        }).catch((error) => {
          log.warn(`[IA] falha ao verificar alerta de uso de ${usage.model}: ${errMsg(error)}`);
        });
      } catch (error) {
        log.warn(`[IA] falha ao registrar uso por modelo de IA: ${errMsg(error)}`);
      }
    }
    if (!access?.scope || typeof db.recordAiUsage !== 'function') return;
    db.recordAiUsage({
      date: access.dateKey,
      scopeType: access.scope.type,
      scopeId: access.scope.id,
      provider: usage.provider,
      tokensIn: usage.tokensIn,
      tokensOut: usage.tokensOut,
      costBrl: usage.costBrl,
    });
  };

  async function enforceHeavyCooldown(ctx, scope, cooldownLimitMs) {
    if (!(cooldownLimitMs > 0)) return false;
    if (isOwner(ctx)) return false; // dono fica isento
    const userId = resolveCanonicalId(ctx.senderJid) ?? ctx.senderJid;
    const key = `${scope}|${userId}`;
    const { limited, remainingMs } = heavyCooldown.hit(key, cooldownLimitMs);
    if (!limited) return false;
    const seconds = Math.max(1, Math.ceil(remainingMs / 1_000));
    const action = scope === 'ai' ? 'falar com a IA' : 'usar esse comando';
    await say(ctx, `⏳ Calma aí! Aguarde *${seconds}s* para ${action} de novo.`);
    return true;
  }
  const vipPhotoPath = (userId) =>
    path.join(vipPhotoDirectory, `custom-${String(userId).replace(/[^a-zA-Z0-9_-]/g, '_')}.png`);
  async function loadVipPhoto(userId, ctx = null) {
    if (!userId) return null;
    const ids = [userId, resolveCanonicalId(userId)];
    if (ctx && resolveCanonicalId(userId) === resolveCanonicalId(ctx.senderJid)) {
      ids.push(ctx.senderJid, ...(ctx.senderAltJids ?? []));
    }
    const candidates = [...new Set(ids.filter((id) => typeof id === 'string' && id.trim()))];
    if (!candidates.some((id) => hasVipAccess(db, id))) return null;
    for (const candidate of candidates) {
      try {
        return await readFile(vipPhotoPath(candidate));
      } catch (error) {
        if (error.code !== 'ENOENT') {
          log.warn(`foto VIP indisponível para ${candidate}: ${errMsg(error)}`);
        }
      }
    }
    return null;
  }
  async function resolveProfileAvatar(ctx, userId, context = 'perfil') {
    const customPhoto = await loadVipPhoto(userId, ctx);
    if (customPhoto) return customPhoto;
    try {
      const pictureUrl = await ctx.transport.getProfilePictureUrl?.(userId);
      if (pictureUrl) return pictureUrl;
    } catch (error) {
      log.warn(`[${ctx.groupJid}] foto de perfil indisponível${context ? ` (${context})` : ''}; usando avatar padrão (${errMsg(error)}).`);
    }
    return DEFAULT_AVATAR;
  }
  const aliasForIds = (ids) => {
    if (typeof db.getUserAlias !== 'function') return null;
    for (const id of ids ?? []) {
      if (!id) continue;
      try {
        const alias = db.getUserAlias(id);
        if (alias && String(alias).trim()) return String(alias).trim();
      } catch {
        /* alias indisponível */
      }
    }
    return null;
  };
  const isUsableName = (value, jid = null, { rejectSymbols = false } = {}) => {
    const name = String(value ?? '').trim();
    if (!name) return false;
    if (/^\d+$/.test(name)) return false;
    if (jid?.endsWith('@lid') && name === jidToNumber(jid)) return false;
    if (rejectSymbols && /^[.\-_~,;:!?@#*+=]+$/.test(name)) return false;
    return true;
  };
  const displayNameFor = (ctx, userId) => {
    const sameAsSender = resolveCanonicalId(userId) === resolveCanonicalId(ctx.senderJid);
    const ids = [
      userId,
      resolveCanonicalId(userId),
      ...(sameAsSender ? senderIds(ctx) : []),
    ];
    const alias = aliasForIds(ids);
    let savedName = null;
    try {
      savedName = db.getProfile(ctx.groupJid, userId)?.user_name ?? null;
    } catch {
      savedName = null;
    }
    const pushName = sameAsSender ? ctx.senderName?.trim() : null;
    return [alias, pushName, savedName].find((value) => isUsableName(value, userId))
      || jidToNumber(userId)
      || 'Jogador';
  };
  const savedNameFor = (ctx, userId) => {
    const alias = aliasForIds([userId, resolveCanonicalId(userId)]);
    if (alias) return alias;
    try {
      const name = String(db.getProfile(ctx.groupJid, userId)?.user_name ?? '').trim();
      if (name) return name;
    } catch {
      /* perfil indisponível: usa fallback abaixo */
    }
    return '';
  };
  const otherPlayerName = (ctx, userId) => {
    if (resolveCanonicalId(userId) === resolveCanonicalId(ctx.senderJid)) {
      return ctx.senderName?.trim() || displayNameFor(ctx, userId);
    }
    return savedNameFor(ctx, userId) || jidToNumber(userId) || 'Jogador';
  };
  const vipPhotoIdsFor = (ctx) => [...new Set([
    ctx.senderJid,
    ...(ctx.senderAltJids ?? []),
    resolveCanonicalId(ctx.senderJid),
  ].filter((id) => typeof id === 'string' && id.trim()))];

  /** Busca nome do grupo e membros (metadados + atividade recente) para contextualizar a IA. */
  async function resolveGroupContext(ctx) {
    if (!ctx.isGroup) return null;
    let metadata = ctx.groupMetadata ?? null;
    if (!metadata && typeof ctx.transport?.getGroupMetadata === 'function') {
      try {
        metadata = await ctx.transport.getGroupMetadata(ctx.groupJid);
      } catch (error) {
        log.warn(`[${ctx.groupJid}] metadados do grupo indisponíveis para a IA: ${errMsg(error)}`);
      }
    }
    const groupName = String(ctx.groupName ?? metadata?.subject ?? '').trim() || null;
    let activityRows = [];
    try {
      activityRows = typeof db.getGroupActivity === 'function'
        ? db.getGroupActivity(ctx.groupJid, 100)
        : [];
    } catch (error) {
      log.warn(`[${ctx.groupJid}] falha ao carregar atividade do grupo: ${errMsg(error)}`);
    }
    const activityByKey = new Map();
    for (const row of activityRows) {
      if (!row?.user_id) continue;
      activityByKey.set(resolveCanonicalId(row.user_id), row);
    }
    const membersByKey = new Map();
    const activityFor = (ids) => {
      for (const id of ids) {
        const row = activityByKey.get(resolveCanonicalId(id));
        if (row) return row;
      }
      return null;
    };
    const addMember = (rawIds, rawName, flags = {}) => {
      const ids = [...new Set((rawIds ?? [])
        .filter((id) => typeof id === 'string' && id.trim())
        .map((id) => id.trim()))];
      if (!ids.length) return null;
      const key = resolveCanonicalId(ids.find((id) => id.endsWith('@s.whatsapp.net')) ?? ids[0]);
      const existing = membersByKey.get(key);
      const activity = flags.activity ?? activityFor(ids);
      const cleanName = String(rawName ?? '').trim();
      let fallbackName = cleanName;
      if (!fallbackName) {
        try {
          fallbackName = db.getProfile(ctx.groupJid, ids[0])?.user_name ?? '';
        } catch {
          fallbackName = '';
        }
      }
      const alias = aliasForIds(ids);
      const baseName = fallbackName || '';
      const name = alias || baseName || jidToNumber(ids[0]) || 'Membro';
      const ownerFlag = Boolean(
        flags.isOwner
        || ids.some(isOwnerId)
        || existing?.isOwner,
      );
      if (existing) {
        existing.ids = [...new Set([...existing.ids, ...ids])];
        existing.isOwner = existing.isOwner || ownerFlag;
        if (!existing.originalName && baseName) existing.originalName = baseName;
        if (alias) existing.alias = alias;
        if (existing.alias) {
          existing.name = existing.alias;
        } else if ((!existing.name || existing.name === jidToNumber(existing.jid)) && name) {
          existing.name = name;
        }
        if (activity) {
          existing.activityScore = Math.max(
            existing.activityScore,
            (Number(activity.messages) || 0) * 100 + (Number(activity.xp) || 0),
          );
          existing.messages = Math.max(existing.messages, Number(activity.messages) || 0);
        }
        return existing;
      }
      const member = {
        jid: ids[0],
        ids,
        name,
        alias: alias || null,
        originalName: baseName || null,
        isOwner: ownerFlag,
        activityScore: activity
          ? (Number(activity.messages) || 0) * 100 + (Number(activity.xp) || 0)
          : 0,
        messages: Number(activity?.messages) || 0,
      };
      membersByKey.set(key, member);
      return member;
    };

    const participants = Array.isArray(ctx.groupMembers)
      ? ctx.groupMembers
      : (Array.isArray(metadata?.participants) ? metadata.participants : []);
    for (const participant of participants) {
      if (typeof participant === 'string') {
        const added = addMember([participant]);
        if (added) added.current = true;
        continue;
      }
      if (!participant || typeof participant !== 'object') continue;
      const added = addMember(
        [
          participant.id,
          participant.jid,
          participant.phoneNumber,
          participant.lid,
          participant.userJid,
          participant.user_id,
        ],
        participant.notify
          ?? participant.name
          ?? participant.vname
          ?? participant.verifiedName
          ?? participant.user_name
          ?? participant.nome,
        { isOwner: Boolean(participant.isOwner) },
      );
      if (added) added.current = true;
    }
    for (const row of activityRows) {
      if (row?.user_id) addMember([row.user_id], row.user_name, { activity: row });
    }
    if (ctx.senderJid) {
      addMember(
        [ctx.senderJid, ...(ctx.senderAltJids ?? [])],
        ctx.senderName?.trim() || null,
        { isOwner: isOwnerId(ctx.senderJid) },
      );
    }
    const botIds = new Set(ctx.transport?.getBotIds?.() ?? []);
    const notBot = [...membersByKey.values()].filter((member) => !member.ids.some((id) => botIds.has(id)));
    // Quem só está no histórico do banco pode já ter saído do grupo.
    const current = notBot.filter((member) => member.current);
    return { groupName, members: current.length ? current : notBot };
  }

  /** Sorteio/escolha é aleatório de verdade; nunca favorece o dono automaticamente. */
  function choosePerson(members, kind) {
    if (!members.length) return null;
    const others = kind === 'other' ? members.filter((member) => !member.isOwner) : members;
    const pool = others.length ? others : members;
    return pool[Math.floor(Math.random() * pool.length)] ?? null;
  }

  const findMemberByJid = (members, jid) => {
    if (!jid) return null;
    const canonical = resolveCanonicalId(jid);
    return (members ?? []).find((member) =>
      [member.jid, ...(member.ids ?? [])].filter(Boolean)
        .some((id) => id === jid || resolveCanonicalId(id) === canonical)) ?? null;
  };

  /** Resolve o nome do dono exclusivamente a partir dos IDs/JIDs dele (nunca por nome fixo). */
  async function resolveOwnerName(ctx, groupContext = null) {
    const members = groupContext?.members ?? [];
    const ownerMember = members.find((member) => member.isOwner || member.ids?.some(isOwnerId)) ?? null;
    const ids = new Set([
      ...ownerJids(),
      ...ownerJids().map((id) => resolveCanonicalId(id)),
      ...(ownerMember?.jid ? [ownerMember.jid] : []),
      ...(ownerMember?.ids ?? []),
    ]);
    if (isOwner(ctx)) {
      for (const id of senderIds(ctx)) {
        ids.add(id);
        ids.add(resolveCanonicalId(id));
      }
    }
    const idList = [...ids].filter(Boolean);
    const alias = aliasForIds(idList);
    if (isUsableName(alias, null, { rejectSymbols: true })) return alias;
    const memberAlias = ownerMember?.alias;
    if (isUsableName(memberAlias, null, { rejectSymbols: true })) return memberAlias;
    if (isOwner(ctx) && isUsableName(ctx.senderName, ctx.senderJid, { rejectSymbols: true })) {
      return String(ctx.senderName).trim();
    }
    const memberName = ownerMember?.name ?? ownerMember?.originalName;
    if (isUsableName(memberName, ownerMember?.jid, { rejectSymbols: true })) return String(memberName).trim();
    for (const lookupName of ['getContactName', 'resolveContactName', 'getKnownName']) {
      const lookup = ctx.transport?.[lookupName];
      if (typeof lookup !== 'function') continue;
      for (const id of idList) {
        try {
          const result = await lookup.call(ctx.transport, id);
          const value = typeof result === 'string'
            ? result
            : (result?.name ?? result?.notify ?? result?.verifiedName ?? result?.alias ?? '');
          if (isUsableName(value, id, { rejectSymbols: true })) return String(value).trim();
        } catch {
          /* contato indisponível */
        }
      }
    }
    for (const id of idList) {
      try {
        const name = db.getProfile(ctx.groupJid, id)?.user_name;
        if (isUsableName(name, id, { rejectSymbols: true })) return String(name).trim();
      } catch {
        /* perfil indisponível */
      }
    }
    return '';
  }

  const memberMatchesReference = (member, reference) => {
    const refRaw = String(reference ?? '').trim().toLowerCase();
    const refNorm = cleanReference(reference) || normalizeNameKey(reference);
    if (!refRaw && !refNorm) return false;
    const names = [
      member.alias,
      member.originalName,
      member.name,
    ].map((value) => String(value ?? '').trim()).filter(Boolean);
    for (const name of names) {
      if (name.toLowerCase() === refRaw) return true;
      const normalized = normalizeNameKey(name);
      if (normalized && refNorm && normalized === refNorm) return true;
      for (const [symbol, aliases] of Object.entries(SYMBOL_NAME_ALIASES)) {
        if (name === symbol && aliases.some((alias) => normalizeNameKey(alias) === refNorm)) {
          return true;
        }
      }
    }
    return false;
  };

  /** Aprende apelidos/nomes reais por JID/LID a partir de frases como "o ponto se chama Renata". */
  async function learnAliasesFromMessage(ctx, text) {
    if (!ctx.isGroup || ctx.fromMe) return false;
    const statements = parseAliasStatements(text);
    if (!statements.length) return false;
    let groupContext = null;
    try {
      groupContext = await resolveGroupContext(ctx);
    } catch {
      groupContext = null;
    }
    const members = groupContext?.members ?? [];
    const botIds = new Set(ctx.transport?.getBotIds?.() ?? []);
    const explicitTargetIds = [...new Set([
      ...(ctx.mentionedJids ?? []),
      ctx.repliedJid,
    ].filter((id) => id && !botIds.has(id)))];
    let learned = false;
    for (const statement of statements) {
      const alias = cleanAliasValue(statement.alias);
      if (!alias) continue;
      let targetIds = [];
      if (statement.kind === 'self') {
        targetIds = senderIds(ctx);
      } else if (statement.kind === 'pronoun') {
        for (const targetId of explicitTargetIds) {
          const member = findMemberByJid(members, targetId);
          targetIds.push(...(member?.ids ?? [targetId]));
        }
      } else if (statement.kind === 'reference') {
        const targetMember = explicitTargetIds
          .map((id) => findMemberByJid(members, id))
          .find(Boolean);
        const normalizedRef = normalizeNameKey(statement.reference);
        const refersToContextPerson = /^(?:ele|ela|dele|dela|pessoa|essa pessoa|esse cara|essa mina|cara|mina)$/
          .test(cleanReference(statement.reference) || normalizedRef);
        if (refersToContextPerson && targetMember) {
          targetIds = targetMember.ids ?? [targetMember.jid];
        } else {
          const matches = members.filter((member) => memberMatchesReference(member, statement.reference));
          const uniqueMatches = new Map();
          for (const member of matches) {
            uniqueMatches.set(resolveCanonicalId(member.jid), member);
          }
          if (uniqueMatches.size === 1) {
            const [match] = uniqueMatches.values();
            targetIds = match.ids ?? [match.jid];
          } else if (uniqueMatches.size > 1) {
            log.info(`[${ctx.groupJid}] apelido "${alias}" não aprendido: referência "${statement.reference}" é ambígua entre ${uniqueMatches.size} membros.`);
          }
        }
      }
      const cleanTargets = [...new Set(targetIds.filter((id) => typeof id === 'string' && id.trim()))];
      if (!cleanTargets.length) continue;
      for (const id of cleanTargets) db.setUserAlias?.(id, alias);
      learned = true;
    }
    return learned;
  }

  async function awardGroupMessageXp(ctx) {
    if (!ctx.isGroup || ctx.fromMe || !ctx.senderJid) return null;
    const now = Date.now();
    const settings = ctx.groupSettings ?? db.getGroupSettings(ctx.groupJid);
    const enabled = Boolean(settings?.xp_enabled ?? 1);
    // Cooldown global por usuário (JID/LID canônico): evita farm em vários grupos ao mesmo tempo.
    const userId = resolveCanonicalId(ctx.senderJid) ?? ctx.senderJid;
    const cooldownKey = userId;
    const coupleBonusKey = `${ctx.groupJid}|${userId}`;
    const lastAt = messageXpCooldown.get(cooldownKey);
    const canEarn = enabled
      && (lastAt === undefined || now - lastAt >= messageXpCooldownMs);
    const name = displayNameFor(ctx, ctx.senderJid);
    let xpToAward = canEarn ? MESSAGE_XP_AMOUNT : 0;
    let coupleBonusApplied = false;
    if (canEarn && typeof db.getMarriage === 'function') {
      const marriage = (typeof db.getDisplayMarriage === 'function'
        ? db.getDisplayMarriage(ctx.senderJid)
        : db.getMarriage(ctx.senderJid));
      if (marriage?.partner_jid) {
        const partnerCanonical = resolveCanonicalId(marriage.partner_jid);
        const botIds = new Set(ctx.transport?.getBotIds?.() ?? []);
        const partnerIsBot = isBotId(marriage.partner_jid, botIds);
        const activity = partnerIsBot
          ? []
          : (typeof db.getGroupActivity === 'function' ? db.getGroupActivity(ctx.groupJid, 100) : []);
        const partnerInGroup = partnerIsBot || activity.some(
          (row) => row?.user_id && resolveCanonicalId(row.user_id) === partnerCanonical,
        );
        if (partnerInGroup) {
          coupleBonusApplied = true;
          const prevFrac = coupleXpFraction.get(coupleBonusKey) ?? 0;
          const nextFrac = prevFrac + MESSAGE_XP_AMOUNT * 0.1;
          const bonusInt = Math.floor(nextFrac + 1e-9);
          coupleXpFraction.set(coupleBonusKey, Math.max(0, nextFrac - bonusInt));
          xpToAward += bonusInt;
        }
      }
    }
    let result;
    try {
      result = db.recordGroupMessage(
        ctx.groupJid,
        ctx.senderJid,
        name,
        xpToAward,
        now,
      );
    } catch (error) {
      log.error(`[${ctx.groupJid}] falha ao registrar XP de mensagem: ${errMsg(error)}`);
      return null;
    }
    if (!canEarn) return null;
    messageXpCooldown.set(cooldownKey, now);
    if (messageXpCooldown.size > 5_000) {
      for (const [key, timestamp] of messageXpCooldown) {
        if (now - timestamp > 60_000) messageXpCooldown.delete(key);
      }
    }
    return { ...result, userId: ctx.senderJid, name, coupleBonusApplied };
  }

  async function sendLevelUpCard(ctx, result) {
    if (!result) return;
    const previousLevel = getXpProgress(result.previousXp).level;
    const newLevel = getXpProgress(result.totalXp).level;
    if (newLevel <= previousLevel) return;
    const reward = grantLevelUpCoins(
      ctx.groupJid,
      result.userId,
      result.previousXp,
      result.totalXp,
    );
    const profile = db.getProfile(ctx.groupJid, result.userId);
    const level = getXpProgress(profile.xp);
    const name = displayNameFor(ctx, result.userId);
    const avatarBufferOrUrl = await resolveProfileAvatar(ctx, result.userId, 'level up');
    let caption = `🎉 @${jidToNumber(result.userId)} subiu para o *nível ${level.level}*!`;
    if (reward?.coins) {
      caption += `\n🪙 *+${reward.coins} moedas* de recompensa por subir de nível!`;
    }
    const levelUps = (levelUpCounts.get(ctx.groupJid) ?? 0) + 1;
    levelUpCounts.set(ctx.groupJid, levelUps);
    if (levelUps % XP_OFF_REMINDER_EVERY === 0) {
      caption += `\n\n💡 Admins podem desativar o XP com *${ctx.prefix}xp off*`;
    }
    try {
      const card = await generateLevelUpCard({
        name,
        avatarBufferOrUrl,
        level: level.level,
        xp: profile.xp,
        xpPercent: level.percent,
        xpToNextLevel: level.goal - level.xp,
        backgroundId: profile.equipped_bg,
        frameId: profile.equipped_frame,
        themeId: hasThemeAccess(ctx, db, profile.equipped_theme, result.userId)
          ? profile.equipped_theme
          : DEFAULT_THEME_ID,
      });
      if (typeof ctx.transport.sendImage === 'function') {
        await ctx.transport.sendImage(ctx.groupJid, card, caption, [result.userId]);
      } else {
        await ctx.transport.sendText(ctx.groupJid, caption, [result.userId]);
      }
    } catch (error) {
      log.warn(`[${ctx.groupJid}] falha ao gerar card de level up; enviando texto (${errMsg(error)}).`);
      try {
        await say(ctx, caption);
      } catch {
        // sem transporte disponível
      }
    }
  }
  let pendingAiMentions = null;
  let pendingAiMentionsLoad = null;
  let pendingAiMentionsWrite = Promise.resolve();
  let reprocessingAiMentions = null;
  const MAX_COMPLETED_AI_MESSAGES = 5_000;
  const completedAiMessages = new Map(
    answeredStore.data.filter((entry) =>
      Array.isArray(entry) && Date.now() - entry[1] < ANSWERED_AI_MAX_AGE_MS),
  );
  const processingAiMessages = new Set();
  let lastRecoveryPhraseIndex = -1;
  const aiMessageKey = (groupJid, key) =>
    key?.id ? `${groupJid}|${key.id}` : null;
  const isAiCompleted = (groupJid, key) => completedAiMessages.has(aiMessageKey(groupJid, key));
  const isStale = (sentAt) => Boolean(sentAt) && Date.now() - sentAt > PENDING_AI_MENTION_MAX_AGE_MS;
  async function removePendingAiMention(match) {
    await loadPendingAiMentions();
    const remaining = pendingAiMentions.filter((item) => !match(item));
    if (remaining.length === pendingAiMentions.length) return;
    pendingAiMentions = remaining;
    await persistPendingAiMentions();
  }
  async function markAiMessageCompleted(groupJid, key) {
    const id = aiMessageKey(groupJid, key);
    if (!id || completedAiMessages.has(id)) return;
    completedAiMessages.set(id, Date.now());
    if (completedAiMessages.size > MAX_COMPLETED_AI_MESSAGES) {
      completedAiMessages.delete(completedAiMessages.keys().next().value);
    }
    answeredStore.set([...completedAiMessages]);
    answeredStore.save();
    try {
      await removePendingAiMention((item) => aiMessageKey(item.jid, item.messageKey) === id);
    } catch (error) {
      log.warn(`[${groupJid}] falha ao limpar a fila da IA: ${errMsg(error)}`);
    }
  }
  const pickRecoveryPhrase = () => {
    if (AI_RECOVERY_PHRASES.length === 1) return AI_RECOVERY_PHRASES[0];
    let index = Math.floor(Math.random() * AI_RECOVERY_PHRASES.length);
    if (index === lastRecoveryPhraseIndex) {
      index = (index + 1 + Math.floor(Math.random() * (AI_RECOVERY_PHRASES.length - 1)))
        % AI_RECOVERY_PHRASES.length;
    }
    lastRecoveryPhraseIndex = index;
    return AI_RECOVERY_PHRASES[index];
  };
  async function loadPendingAiMentions() {
    if (pendingAiMentions) return pendingAiMentions;
    pendingAiMentionsLoad ??= (async () => {
      try {
        const saved = JSON.parse(await readFile(pendingAiMentionsPath, 'utf8'));
        if (!Array.isArray(saved)) throw new TypeError('a fila persistida não é uma lista');
        pendingAiMentions = saved.filter((item) =>
          item &&
          typeof item.jid === 'string' &&
          typeof item.sender === 'string' &&
          typeof item.text === 'string' &&
          Number.isFinite(item.timestamp),
        );
        if (pendingAiMentions.length !== saved.length) {
          log.warn('[IA] a fila persistida continha menções inválidas, que foram descartadas.');
        }
      } catch (error) {
        if (error.code === 'ENOENT') {
          pendingAiMentions = [];
        } else {
          log.warn(`[IA] não foi possível ler a fila de menções pendentes (${errMsg(error)}).`);
          throw error;
        }
      }
      return pendingAiMentions;
    })();
    return pendingAiMentionsLoad;
  }
  async function persistPendingAiMentions() {
    const snapshot = JSON.stringify(pendingAiMentions);
    const temporaryPath = `${pendingAiMentionsPath}.tmp`;
    const write = pendingAiMentionsWrite.catch(() => {}).then(async () => {
      await mkdir(path.dirname(pendingAiMentionsPath), { recursive: true });
      await writeFile(temporaryPath, snapshot);
      await rename(temporaryPath, pendingAiMentionsPath);
    });
    pendingAiMentionsWrite = write;
    await write;
  }
  async function enqueueAiMention(ctx, text) {
    if (ctx.fromMe || (ctx.isGroup && !isBotAddressed(ctx))) return;
    const messageKey = aiMessageKey(ctx.groupJid, ctx.key);
    if (messageKey && completedAiMessages.has(messageKey)) return;
    await loadPendingAiMentions();
    const queue = pendingAiMentions;
    const id = ctx.key?.id;
    if (id && queue.some((item) =>
      item.jid === ctx.groupJid && item.messageKey?.id === id)) return;
    queue.push({
      jid: ctx.groupJid,
      messageKey: ctx.key ?? null,
      sender: ctx.senderJid,
      text,
      timestamp: Date.now(),
      sentAt: ctx.sentAt ?? null,
      addressed: true,
    });
    await persistPendingAiMentions();
  }
  async function reactToFailedAiMessage(ctx) {
    if (!ctx.key) {
      log.warn(`[${ctx.groupJid}] não foi possível reagir à mensagem sem chave.`);
      return;
    }
    const reacted = await ctx.transport.react(ctx.groupJid, ctx.key, '🤐');
    if (!reacted) log.warn(`[${ctx.groupJid}] não foi possível enviar a reação de falha da IA.`);
  }
  async function groupDisplayName(ctx, groupId) {
    if (!groupId) return 'Grupo desconhecido';
    try {
      if (typeof ctx.transport?.getGroupMetadata === 'function') {
        const metadata = await ctx.transport.getGroupMetadata(groupId);
        const subject = String(metadata?.subject ?? '').trim();
        if (subject) return subject;
      }
    } catch (error) {
      log.warn(`[${groupId}] metadados do grupo indisponíveis: ${errMsg(error)}`);
    }
    return groupId;
  }

  function formatCoinsRanking(rows, title) {
    if (!rows.length) return `${title}\nAinda sem registros de moedas.`;
    const medals = ['🥇', '🥈', '🥉'];
    const lines = rows.map((row, index) => {
      const prefix = medals[index] ?? `${index + 1}.`;
      const name = row.user_name || jidToNumber(row.user_id) || 'Jogador';
      return `${prefix} ${name} — *${row.coins} ${row.coins === 1 ? 'moeda' : 'moedas'}*`;
    });
    return `${title}\n${lines.join('\n')}`;
  }

  const GROUP_RANKING_GAME_FALLBACKS = {
    gartic: { type: 'gartic', name: 'Gartic', rankingLabels: ['acerto', 'acertos'] },
    bandeira: { type: 'bandeira', name: 'Adivinhe a Bandeira', rankingLabels: ['acerto', 'acertos'] },
    bandeiras: { type: 'bandeira', name: 'Adivinhe a Bandeira', rankingLabels: ['acerto', 'acertos'] },
    forca: { type: 'forca', name: 'Forca', rankingLabels: ['vitória', 'vitórias'] },
    termo: { type: 'termo', name: 'Termo', rankingLabels: ['vitória', 'vitórias'] },
    milhao: { type: 'milhao', name: 'Show do Milhão', rankingLabels: ['vitória', 'vitórias'] },
    showdomilhao: { type: 'milhao', name: 'Show do Milhão', rankingLabels: ['vitória', 'vitórias'] },
  };

  async function buildGroupRankingMessage(ctx, requestedGame = '') {
    if (typeof db.getGroupRanking !== 'function') {
      return '⚠️ O ranking entre grupos ainda não está disponível neste banco.';
    }
    const resolveGame = (query) => {
      const key = normalizeGameKey(query);
      if (key === 'bandeiras') return byType.get('bandeira') ?? GROUP_RANKING_GAME_FALLBACKS.bandeira;
      return gameKeys.get(key) ?? GROUP_RANKING_GAME_FALLBACKS[key] ?? null;
    };
    const renderGameBlock = async (game) => {
      const rows = db.getGroupRanking(game.type, 10) ?? [];
      const title = `🏆 *Ranking de grupos — ${game.name}*`;
      if (!rows.length) return `${title}\nAinda sem registros.`;
      const labeledRows = [];
      for (const row of rows) {
        const label = await groupDisplayName(ctx, row.group_id);
        labeledRows.push({ user_name: label, wins: Number(row.wins) || 0 });
      }
      return formatRanking(labeledRows, title, game.rankingLabels);
    };

    if (requestedGame) {
      const game = resolveGame(requestedGame);
      if (!game) {
        const fallbackGames = Object.values(GROUP_RANKING_GAME_FALLBACKS)
          .filter((g, index, list) => list.findIndex((item) => item.type === g.type) === index);
        const options = (games.length ? games : fallbackGames)
          .map((g) => `• ${g.type} — ${g.name}`)
          .join('\n');
        return `🤔 Não reconheço esse jogo. Opções válidas:\n${options}`;
      }
      return renderGameBlock(game);
    }

    const categories = [];
    const seenTypes = new Set();
    const fallbackGames = Object.values(GROUP_RANKING_GAME_FALLBACKS)
      .filter((g, index, list) => list.findIndex((item) => item.type === g.type) === index);
    const gameList = [
      ...games,
      ...RANKING_CATEGORIES
        .map(([type]) => byType.get(type) ?? fallbackGames.find((g) => g.type === type))
        .filter(Boolean),
    ];
    for (const game of gameList) {
      if (!game?.type || seenTypes.has(game.type)) continue;
      seenTypes.add(game.type);
      const rows = db.getGroupRanking(game.type, 10) ?? [];
      if (rows.length) categories.push(await renderGameBlock(game));
    }
    if (!categories.length) {
      return '🏆 *Ranking de grupos*\n\nAinda não há registros de vitórias entre grupos.';
    }
    return `🏆 *Ranking de grupos por jogo*\n\n${categories.join('\n\n')}`;
  }

  async function buildRankingMessage(ctx, requestedGame, scope) {
    const normalized = normalizeGameKey(requestedGame);
    const isGeneral = scope === 'general';
    if (normalized === 'xp') {
      const rows = isGeneral
        ? db.getXpRankingGlobal(10)
        : db.getXpRanking(ctx.groupJid, 10);
      return formatXpRanking(
        rows,
        isGeneral ? '🏆 *Ranking geral de XP (todos os grupos)*' : '🏆 *Ranking de XP do grupo*',
      );
    }
    if (['ricos', 'rico', 'moedas', 'moeda', 'coins', 'dinheiro', 'money'].includes(normalized)) {
      const rows = isGeneral
        ? db.getCoinsRankingGlobal(10)
        : db.getCoinsRanking(ctx.groupJid, 10);
      return formatCoinsRanking(
        rows,
        isGeneral ? '🤑 *Ranking geral de mais ricos (todos os grupos)*' : '🤑 *Ranking de mais ricos do grupo*',
      );
    }
    if (!requestedGame) {
      if (isGeneral) {
        const aggregate = formatRanking(
          db.getGlobalRanking(null, 10),
          '🏆 *Ranking geral de vitórias (todos os grupos)*',
          ['vitória', 'vitórias'],
        );
        const categories = RANKING_CATEGORIES
          .filter(([type]) => byType.has(type))
          .map(([type, unit]) => {
            const game = byType.get(type);
            const rows = db.getGlobalRanking(type, 10);
            const title = `🎮 *${game.name}* — ${unit}`;
            return rows.length
              ? formatRanking(rows, title, game.rankingLabels)
              : `${title}\nAinda sem registros.`;
          });
        return `${aggregate}\n\n🏆 *Por categoria*\n\n${categories.join('\n\n')}`;
      }
      const sections = games
        .map((game) => {
          const rows = db.getRanking(ctx.groupJid, game.type, 10);
          return rows.length
            ? formatRanking(rows, `🏆 *${game.name}*`, game.rankingLabels)
            : null;
        })
        .filter(Boolean);
      return sections.length ? sections.join('\n\n') : '🏆 Ainda não há registros de vitórias nos jogos.';
    }
    const game = gameKeys.get(normalized);
    if (!game) {
      const options = games.map((g) => `• ${g.type} — ${g.name}`).join('\n');
      return `🤔 Não reconheço esse jogo. Opções válidas:\n${options}`;
    }
    const rows = isGeneral
      ? db.getGlobalRanking(game.type, 10)
      : db.getRanking(ctx.groupJid, game.type, 10);
    let message = formatRanking(
      rows,
      isGeneral
        ? `🏆 *Ranking geral de ${game.name} (todos os grupos)*`
        : `🏆 *Ranking de ${game.name}*`,
      game.rankingLabels,
    );
    if (game.type === 'gartic') {
      message += `\n\n${await formatGarticRecordHighlight(ctx)}`;
    }
    return message;
  }

  async function formatGarticRecordHighlight(ctx) {
    const best = db.getBestRecordGroup?.('gartic');
    if (!best || !(Number(best.best_rounds) > 0)) {
      return '🎖️ *Maior recorde do Gartic entre grupos:* ainda sem recorde.';
    }
    const currentRecord = db.getRecord(ctx.groupJid, 'gartic');
    const groupLabel = await groupDisplayName(ctx, best.group_id);
    const suffix = best.group_id === ctx.groupJid ? ' (este grupo)' : '';
    const rounds = `${best.best_rounds} ${best.best_rounds === 1 ? 'rodada' : 'rodadas'}`;
    let line = `🎖️ *Maior recorde do Gartic entre grupos:* ${groupLabel}${suffix} — ${rounds}`;
    if (Number(currentRecord.best_rounds) > 0) {
      line += `\n🎯 Recorde deste grupo: ${currentRecord.best_rounds} ${currentRecord.best_rounds === 1 ? 'rodada' : 'rodadas'}`;
    }
    return line;
  }

  /** Gerado a partir do próprio !ajuda, para nunca divergir dos comandos reais. */
  function botKnowledge(activePrefix, forOwner = false) {
    const starts = games
      .map((game) => `${game.name}: ${game.startCommands.map((c) => activePrefix + c).join(' ou ')}`)
      .join('\n');
    // Marcador no lugar do prefixo: "*" ou "_" sumiriam junto com o markdown.
    const help = helpText('\u0002', Boolean(forOwner))
      .replace(/[*_`]/g, '')
      .replace(/\p{Extended_Pictographic}\uFE0F?/gu, '')
      .replace(/^[ \t]+|[ \t]+$/gm, '')
      .replace(/\n{2,}/g, '\n')
      .replace(/<([^<>\n]+)>/g, '[$1]')
      .replaceAll('\u0002', activePrefix);
    const escapedPrefix = String(activePrefix).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const commandSet = new Set(
      [...help.matchAll(new RegExp(`${escapedPrefix}([a-z0-9+]+)`, 'gi'))]
        .map((match) => `${activePrefix}${match[1]}`),
    );
    for (const game of games) {
      for (const command of game.startCommands ?? []) commandSet.add(`${activePrefix}${command}`);
      for (const command of game.commands ?? []) commandSet.add(`${activePrefix}${command}`);
    }
    const catalog = [...commandSet].filter((command) => command.length > activePrefix.length).join(', ');
    return `comandos reais que existem (e somente estes; nunca combine nem invente outros):\n${catalog}\n\n` +
      `para começar cada jogo:\n${starts}\n${help}`;
  }
  /** Comando exato quando a pessoa diz que quer jogar algo. */
  function playCommandFor(text, activePrefix) {
    const normalized = normalizeForAffinity(text);
    if (/\bnao (?:quero|vou|bora)\b/.test(normalized)) return null;
    const wanted = normalized.match(/\b(?:quero|queria|bora|vamos|vamo|partiu|simbora)\b(?: \S+){0,2}? (?:jogar |jogo de |um |uma )*(.+)/);
    if (!wanted) return null;
    const target = normalizeGameKey(wanted[1]);
    const match = [...gameKeys].find(([key]) => target.startsWith(key));
    return match ? `${activePrefix}${match[1].startCommands[0]}` : null;
  }

  async function handleAiFailure(ctx, text, queueOnFailure) {
    if (queueOnFailure) {
      try {
        await enqueueAiMention(ctx, text);
      } catch (error) {
        log.error(`[${ctx.groupJid}] falha ao salvar menção pendente da IA: ${errMsg(error)}`);
      }
    }
    await reactToFailedAiMessage(ctx);
  }
  async function respondToBotInteraction(
    ctx,
    history,
    { queueOnFailure = true, skipCooldown = false, recovering = false, prepared = null } = {},
  ) {
    const flowStart = Date.now();
    log.info(`[IA:flow] iniciando processamento para ${ctx.groupJid}`);
    const messageKey = aiMessageKey(ctx.groupJid, ctx.key);
    if (messageKey && (completedAiMessages.has(messageKey) || processingAiMessages.has(messageKey))) {
      return false;
    }
    if (isStale(ctx.sentAt)) return false;
    if (ctx.isGroup) {
      const gs = db.getGroupSettings(ctx.groupJid);
      if (!gs.bot_enabled || !gs.ai_enabled) return false;
    }
    const prepareStart = Date.now();
    const gate = prepared ?? await prepareAiRequest(ctx, { skipCooldown });
    if (!gate) return false;
    log.info(`[IA:flow] prepareAiRequest levou ${Date.now() - prepareStart}ms`);
    if (messageKey) processingAiMessages.add(messageKey);
    const greetingKey = ctx.isGroup ? `group:${ctx.groupJid}` : null;
    const firstTime = greetingKey ? claimGreeting(greetingKey) : false;
    const releaseGreetingOnFailure = () => {
      if (firstTime) releaseGreeting(greetingKey);
    };
    let cooledDown = false;
    try {
      const text = ctx.text;
      if (ctx.transport.isConnected?.() === false) {
        releaseGreetingOnFailure();
        await handleAiFailure(ctx, text, queueOnFailure);
        return false;
      }
      let groupContext = null;
      if (ctx.isGroup) {
        try {
          groupContext = await resolveGroupContext(ctx);
        } catch (error) {
          log.warn(`[${ctx.groupJid}] falha ao montar contexto do grupo para a IA: ${errMsg(error)}`);
        }
      }
      const members = groupContext?.members ?? [];
      const botIds = new Set(ctx.transport.getBotIds?.() ?? []);
      // Se a pessoa já marcou ou citou/responder a alguém, não sorteamos outra pessoa por cima.
      const mentionedTargets = (ctx.mentionedJids ?? []).filter((jid) => jid && !botIds.has(jid));
      const repliedTarget = ctx.repliedJid && !botIds.has(ctx.repliedJid) ? ctx.repliedJid : null;
      const explicitTarget = mentionedTargets[0] ?? repliedTarget ?? null;
      const explicitMember = explicitTarget ? findMemberByJid(members, explicitTarget) : null;
      const hasQuotedOrNamedPerson = Boolean(
        explicitTarget || ctx.repliedJid || ctx.quotedText || mentionedTargets.length,
      );
      const kind = detectPeopleQuestion(ctx.text);
      let chosenMember = null;
      if (kind && explicitMember) {
        // A pergunta é sobre pessoas e a mensagem já aponta alguém: usa essa pessoa, não sorteia outra.
        chosenMember = explicitMember;
      } else if (kind === 'sorteio') {
        chosenMember = choosePerson(members, kind);
      } else if (kind && !hasQuotedOrNamedPerson) {
        chosenMember = choosePerson(members, kind);
      }
      const ownerName = await resolveOwnerName(ctx, groupContext);
      const ownerJid = ownerJids()[0] ?? '';
      const mentionNames = mentionedTargets.map((jid) => {
        const member = findMemberByJid(members, jid);
        return member?.alias || member?.name || savedNameFor(ctx, jid) || displayNameFor(ctx, jid);
      }).filter(Boolean);
      const quotedMember = ctx.repliedJid ? findMemberByJid(members, ctx.repliedJid) : null;
      const quotedSender = ctx.isReplyToBot
        ? 'pisholau'
        : (quotedMember?.alias || quotedMember?.name
          || (ctx.repliedJid
            ? (savedNameFor(ctx, ctx.repliedJid) || displayNameFor(ctx, ctx.repliedJid))
            : 'outra pessoa'));
      let contextInstruction = explicitMember
        ? ` a mensagem atual está respondendo/citando ${explicitMember.name} (id: ${explicitMember.jid}); ` +
          'se for marcar alguém, marque somente essa pessoa se fizer sentido no contexto, nunca outra aleatória.'
        : (ctx.quotedText
          ? ' há uma mensagem citada no contexto; respeite o assunto e as pessoas citadas e não marque ninguém aleatório.'
          : '');
      if (ctx.quotedText && ctx.isReplyToBot) {
        contextInstruction +=
          ' a mensagem atual responde a você, mas isso não significa que o assunto seja sobre você: ' +
          'se a pessoa falar de terceiros ou usar "ele"/"ela"/"esse cara", descubra o alvo real e não vista a carapuça.';
      }
      const generateStart = Date.now();
      const reply = await generateReply({
        text,
        quotedText: ctx.quotedText ?? '',
        quotedSender,
        mentions: mentionNames,
        userId: ctx.senderJid,
        chatId: ctx.groupJid,
        sender: displayNameFor(ctx, ctx.senderJid),
        prefix: ctx.prefix,
        botKnowledge: botKnowledge(ctx.prefix, isOwner(ctx)),
        onCooldown: () => { cooledDown = true; },
        history,
        skipCooldown: true,
        isOwner: isOwner(ctx),
        ownerName,
        ownerJid,
        knownNames: members
          .filter((member) => member.alias)
          .map((member) => ({ jid: member.jid, ids: member.ids, alias: member.alias })),
        groupName: groupContext?.groupName ?? ctx.groupName ?? null,
        groupMembers: members,
        chosenMember,
        extraInstruction: contextInstruction,
        preferDeepSeek: Boolean(gate.access?.canUseDeepSeek),
        maxGroqModels: gate.access?.scope ? Number.POSITIVE_INFINITY : 3,
        fallbackFromDeepSeek: Boolean(gate.access?.scope && !gate.access?.canUseDeepSeek),
        onUsage: (usage) => recordAiUsageFromGate(gate, usage, ctx.transport),
        onModelCooldown: (info) => notifyModelCooldown(ctx.transport, info),
      });
      if (reply) {
        log.info(`[IA:flow] generateReply levou ${Date.now() - generateStart}ms`);
      }
      if (!reply) {
        releaseGreetingOnFailure();
        // Ignorada de propósito pelo cooldown: não é pendência para recuperar depois.
        // Falha só do modelo, com a conexão de pé, não é "queda": reage e não enfileira.
        const dropped = ctx.transport.isConnected?.() === false;
        if (!cooledDown) await handleAiFailure(ctx, text, queueOnFailure && dropped);
        return false;
      }
      let answer = reply;
      if (chosenMember) {
        const tag = `@${jidToNumber(chosenMember.jid)}`;
        // A escolha é do código: troca outro membro marcado pela IA e nunca deixa a frase sem ninguém.
        for (const member of members) {
          const other = `@${jidToNumber(member.jid)}`;
          if (other !== tag) answer = answer.replace(new RegExp(`${other}(?!\\d)`, 'g'), tag);
        }
        if (!answer.includes(tag)) answer = `${answer} ${tag}`;
      }
      const helpCommand = `${ctx.prefix}ajuda`;
      let message = (firstTime || asksHowBotWorks(ctx.text)) && !answer.includes(helpCommand)
        ? `${answer} — manda ${helpCommand} pra ver os comandos e jogos`
        : answer;
      const playCommand = playCommandFor(ctx.text, ctx.prefix);
      if (recovering) message = `${pickRecoveryPhrase()}\n\n${message}`;
      const sent = await sendAiReply(ctx, message, {
        memberMentions: members.flatMap((member) => member.ids?.length ? member.ids : [member.jid]),
        commandHint: playCommand && !answer.includes(playCommand) ? `manda ${playCommand} pra começar` : null,
      });
      if (!sent) {
        releaseGreetingOnFailure();
        await handleAiFailure(ctx, text, queueOnFailure);
        return false;
      }
      if (firstTime) completeGreeting(greetingKey);
      await markAiMessageCompleted(ctx.groupJid, ctx.key);
      log.info(`[IA:flow] tempo total: ${Date.now() - flowStart}ms (prepareAiRequest + generateReply + sendAiReply)`);
      return true;
    } catch (error) {
      releaseGreetingOnFailure();
      throw error;
    } finally {
      if (messageKey) processingAiMessages.delete(messageKey);
    }
  }
  async function reprocessPendingAiMentions(transport) {
    if (reprocessingAiMentions) return reprocessingAiMentions;
    reprocessingAiMentions = (async () => {
      const queue = await loadPendingAiMentions();
      const now = Date.now();
      const recent = queue
        .filter((item) => {
          const age = now - (item.sentAt ?? item.timestamp);
          return item.addressed === true
            && age >= -60_000 && age <= PENDING_AI_MENTION_MAX_AGE_MS
            && !isAiCompleted(item.jid, item.messageKey);
        })
        .sort((a, b) => b.timestamp - a.timestamp)
        // Só a mais recente de cada grupo, para não responder várias de uma vez.
        .filter((item, index, list) => list.findIndex((other) => other.jid === item.jid) === index)
        .slice(0, MAX_RECOVERED_AI_MENTIONS);

      // Descarta velhas/já respondidas; cada item restante só sai depois da tentativa.
      pendingAiMentions = [...recent];
      await persistPendingAiMentions();

      const recoveryNotifiedGroups = new Set();
      for (const item of recent) {
        const gs = db.getGroupSettings(item.jid);
        if (isAiCompleted(item.jid, item.messageKey)
          || (item.isBotMentioned === false && !item.isReplyToBot)
          || !gs.bot_enabled || !gs.ai_enabled) {
          await removePendingAiMention((other) => other === item);
          continue;
        }
        const ctx = {
          transport,
          groupJid: item.jid,
          senderJid: item.sender,
          senderName: jidToNumber(item.sender),
          text: item.text,
          key: item.messageKey,
          isGroup: true,
          isBotMentioned: item.isBotMentioned !== false,
          isReplyToBot: Boolean(item.isReplyToBot),
          prefix: db.getGroupPrefix(item.jid) ?? prefix,
        };
        const recovering = !recoveryNotifiedGroups.has(item.jid);
        try {
          const sent = await respondToBotInteraction(
            ctx,
            getRecentChatMessages(item.jid),
            { queueOnFailure: false, skipCooldown: true, recovering },
          );
          if (sent && recovering) recoveryNotifiedGroups.add(item.jid);
        } catch (error) {
          log.error(`[${item.jid}] falha ao recuperar menção pendente: ${errMsg(error)}`);
        }
        await removePendingAiMention((other) => other === item);
      }
    })().finally(() => {
      reprocessingAiMentions = null;
    });
    return reprocessingAiMentions;
  }
  async function respondToPrivateMessage(ctx, history, isFirstInteraction, prepared = null) {
    const messageKey = aiMessageKey(ctx.groupJid, ctx.key);
    if (messageKey && (completedAiMessages.has(messageKey) || processingAiMessages.has(messageKey))) {
      return;
    }
    if (isStale(ctx.sentAt)) return;
    const gate = prepared ?? await prepareAiRequest(ctx);
    if (!gate) return;
    if (messageKey) processingAiMessages.add(messageKey);
    let cooledDown = false;
    try {
      const ownerName = await resolveOwnerName(ctx);
      const botIds = new Set(ctx.transport.getBotIds?.() ?? []);
      const mentionNames = (ctx.mentionedJids ?? [])
        .filter((jid) => jid && !botIds.has(jid))
        .map((jid) => savedNameFor(ctx, jid) || displayNameFor(ctx, jid))
        .filter(Boolean);
      const quotedSender = ctx.isReplyToBot
        ? 'pisholau'
        : (ctx.repliedJid
          ? (savedNameFor(ctx, ctx.repliedJid) || displayNameFor(ctx, ctx.repliedJid))
          : 'outra pessoa');
      const reply = await generateReply({
        text: ctx.text,
        quotedText: ctx.quotedText ?? '',
        quotedSender,
        mentions: mentionNames,
        userId: ctx.senderJid,
        chatId: ctx.groupJid,
        sender: displayNameFor(ctx, ctx.senderJid),
        prefix: ctx.prefix,
        botKnowledge: botKnowledge(ctx.prefix, isOwner(ctx)),
        onCooldown: () => { cooledDown = true; },
        history,
        skipCooldown: true,
        isOwner: isOwner(ctx),
        ownerName,
        ownerJid: ownerJids()[0] ?? '',
        preferDeepSeek: Boolean(gate.access?.canUseDeepSeek),
        maxGroqModels: gate.access?.scope ? Number.POSITIVE_INFINITY : 3,
        fallbackFromDeepSeek: Boolean(gate.access?.scope && !gate.access?.canUseDeepSeek),
        onUsage: (usage) => recordAiUsageFromGate(gate, usage, ctx.transport),
        onModelCooldown: (info) => notifyModelCooldown(ctx.transport, info),
      });
      if (!reply) {
        if (isFirstInteraction) releasePrivateIntroduction(ctx.senderJid);
        if (!cooledDown) await reactToFailedAiMessage(ctx);
        return;
      }
      const helpCommand = `${ctx.prefix}ajuda`;
      let message = reply;
      if (isFirstInteraction) {
        message = `oi, sou o pisholau, um bot de minigames no whatsapp — ` +
          `manda ${helpCommand} pra ver os comandos e jogos\n\n${reply}`;
      } else if (asksHowBotWorks(ctx.text) && !reply.includes(helpCommand)) {
        message = `${reply} — manda ${helpCommand} pra ver os comandos e jogos`;
      }
      const playCommand = playCommandFor(ctx.text, ctx.prefix);

      const sent = await sendAiReply(ctx, message, {
        commandHint: playCommand && !reply.includes(playCommand) ? `manda ${playCommand} pra começar` : null,
      });
      if (sent) await markAiMessageCompleted(ctx.groupJid, ctx.key);
      if (isFirstInteraction) {
        if (sent) completePrivateIntroduction(ctx.senderJid);
        else releasePrivateIntroduction(ctx.senderJid);
      }
    } catch (error) {
      if (isFirstInteraction) releasePrivateIntroduction(ctx.senderJid);
      throw error;
    } finally {
      if (messageKey) processingAiMessages.delete(messageKey);
    }
  }
  function stickerMemberName(ctx) {
    const savedName = ctx.db.getProfile(ctx.groupJid, ctx.senderJid).user_name?.trim();
    const pushName = ctx.senderName?.trim();
    const isRawLidName = (value) => ctx.senderJid.endsWith('@lid') && value === jidToNumber(ctx.senderJid);
    return [savedName, pushName].find((value) => value && !isRawLidName(value)) || 'Jogador';
  }
  const isAdmin = async (ctx) => (ctx.isAdmin ? ctx.isAdmin() : false);
  const canModerate = async (ctx) => isOwner(ctx) || await isAdmin(ctx);
  async function requireModerationPermission(ctx) {
    if (!ctx.isGroup) {
      await say(ctx, '🔒 Este comando só pode ser usado em um grupo.');
      return false;
    }
    if (!(await canModerate(ctx))) {
      await say(ctx, '🔒 Apenas administradores do grupo ou o dono do bot podem usar este comando.');
      return false;
    }
    return true;
  }
  async function requireBotAdmin(ctx) {
    if (typeof ctx.transport.isBotAdmin !== 'function') {
      await say(ctx, '⚠️ Não consegui verificar se o bot é administrador do grupo.');
      return false;
    }
    try {
      if (await ctx.transport.isBotAdmin(ctx.groupJid)) return true;
    } catch (error) {
      log.error(`[${ctx.groupJid}] falha ao verificar se o bot é admin: ${errMsg(error)}`);
      await say(ctx, '⚠️ Não consegui verificar se o bot é administrador do grupo.');
      return false;
    }
    await say(ctx, '🔒 O bot precisa ser administrador do grupo para executar essa ação.');
    return false;
  }
  const moderationTarget = (ctx) => ctx.mentionedJids?.[0] ?? ctx.repliedJid ?? null;
  const mentionText = (jid) => `@${jidToNumber(jid)}`;
  async function performGroupAction(ctx, action, run) {
    try {
      await run();
      return true;
    } catch (error) {
      log.error(`[${ctx.groupJid}] falha ao ${action}: ${errMsg(error)}`);
      await say(ctx, `⚠️ Não consegui ${action}. Verifique as permissões do grupo e tente novamente.`);
      return false;
    }
  }
  const getCoopMode = (settings) =>
    !settings.coop_enabled ? 'off' : settings.coop_admin_only ? 'admin' : 'on';
  const gameControlGuide = (activePrefix) =>
    `⚙️ *Controle (admins):*\n` +
    `• ${activePrefix}jogos on/off — todos os jogos\n` +
    `• ${activePrefix}coop on/admin/off — Forca, Gartic e Bandeiras\n` +
    `• ${activePrefix}individuais on/off — Termo e Show do Milhão\n\n` +
    `Legenda: ✅ liberado · 👑 só admins · 🚫 desativado`;
  const gameStartBlockedMessage = (ctx, mode) => {
    const settings = ctx.groupSettings;
    const coopMode = getCoopMode(settings);
    const individualsEnabled = Boolean(settings.allow_individual);
    let message;
    if (coopMode === 'off' && !individualsEnabled) {
      message = '🚫 Todos os jogos estão desativados neste grupo.';
    } else if (mode === 'solo') {
      message = '🚫 Os jogos individuais estão desativados neste grupo.';
    } else if (coopMode === 'off') {
      message = '🚫 Os jogos cooperativos estão desativados neste grupo.';
    } else {
      message = '👑 Os jogos cooperativos estão liberados apenas para admins neste grupo.';
    }
    return `${message}\n\n${gameControlGuide(ctx.prefix)}`;
  };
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
    `• ${prefix}jogos on/off — libera ou desativa todos os jogos\n` +
    `• ${prefix}individuais on/off — permite ou bloqueia novos jogos individuais (Termo e Show do Milhão)\n` +
    `• ${prefix}coop on/admin/off — libera, restringe a admins ou desativa Forca, Gartic e Bandeiras\n` +
    `• ${prefix}xp on/off — ativa ou desativa o XP por mensagem no grupo\n` +
    `• ${prefix}ia on/off — ativa ou desativa as respostas da IA no grupo`;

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
  async function introduce(ctx) {
    const now = Date.now();
    if (now - (lastMentionAt.get(ctx.groupJid) ?? 0) < mentionCooldownMs) return;
    lastMentionAt.set(ctx.groupJid, now);
    const greetingKey = ctx.isGroup ? `group:${ctx.groupJid}` : null;
    const firstTime = greetingKey ? claimGreeting(greetingKey) : false;
    try {
      await say(
        ctx,
        firstTime
          ? `oi, sou o pisholau, o bot de minigames do grupo\n` +
            `manda ${ctx.prefix}ajuda pra ver os comandos e jogos`
          : 'fala, tô aqui',
      );
      if (firstTime) completeGreeting(greetingKey);
      await markAiMessageCompleted(ctx.groupJid, ctx.key);
    } catch (error) {
      if (firstTime) releaseGreeting(greetingKey);
      throw error;
    }
  }

  function helpSectionsFor(p, forOwner) {
    const sections = [
      {
        key: 'jogos',
        categoryCommand: `${p}jogos`,
        categoryDescription: 'jogos, ajudas e rankings',
        emoji: '🎮',
        title: 'Jogos',
        detailTitle: 'Jogos do Pisholau',
        groups: [
          {
            title: 'Cooperativos',
            items: [
              [`${p}gartic`, 'acertem os desenhos em grupo'],
              [`${p}forca`, 'descubram a palavra juntos'],
              [`${p}bandeira`, 'acertem as bandeiras'],
            ],
          },
          {
            title: 'Individuais',
            items: [
              [`${p}termo`, 'palavra de 5 letras em 6 tentativas'],
              [`${p}showdomilhao`, '16 perguntas valendo até R$ 1 milhão fictício'],
            ],
          },
          {
            title: 'Durante a partida',
            items: [
              [`${p}dica`, 'pede uma dica'],
              [`${p}pular`, 'pula a rodada'],
              [`${p}parar`, 'encerra a partida'],
              [`${p}cartas`, 'ajuda do Show do Milhão'],
              [`${p}placas`, 'ajuda do Show do Milhão'],
              [`${p}universitarios`, 'ajuda do Show do Milhão'],
              [`${p}reportar`, 'reporta um desenho do Gartic'],
            ],
          },
          {
            title: 'Rankings e recordes',
            items: [
              [`${p}recorde`, 'mostra os recordes do grupo'],
              [`${p}ranking`, 'rankings do grupo, globais ou entre grupos'],
              [`${p}ranking grupos`, 'ranking entre grupos por jogo (ex.: ranking grupos gartic)'],
              [`${p}podio`, 'sorteia 3 membros distintos no pódio (1º, 2º e 3º)'],
            ],
          },
        ],
        notes: [
          'Gartic/Bandeira pagam 🪙 15 moedas por acerto; Forca/Termo pagam 75–100 por vitória; Show do Milhão paga 20–300 conforme o progresso.',
          'Os valores em R$ são fictícios e não entram no saldo real do bot.',
        ],
      },
      {
        key: 'figurinhas',
        categoryCommand: `${p}figurinhas`,
        categoryDescription: 'figurinhas e modos de corte',
        emoji: '🖼️',
        title: 'Figurinhas',
        detailTitle: 'Figurinhas',
        groups: [
          {
            items: [
              [`${p}fig`, 'cria figurinha de imagem, vídeo, GIF ou link'],
              [`${p}figsom`, 'cria figurinha de vídeo com som'],
              [`${p}renomear`, 'muda pacote e autor da figurinha'],
            ],
          },
        ],
        notes: [
          'Modos de corte: cortar, inteiro ou esticar.',
        ],
      },
      {
        key: 'economia',
        categoryCommand: `${p}economia`,
        categoryDescription: 'moedas, loja, fichas e temas',
        emoji: '💰',
        title: 'Economia',
        detailTitle: 'Economia & Loja',
        groups: [
          {
            title: 'Ganhos e progressão',
            items: [
              [`${p}economia`, 'guia rápido da economia completo'],
              [`${p}daily`, '150–250 moedas + bônus de sequência (+25/dia, até 500)'],
              [`${p}empregos`, 'lista os empregos e requisitos'],
              [`${p}emprego`, 'escolhe o emprego por nome ou número'],
              [`${p}trabalhar`, 'rende o salário do emprego a cada 30min'],
              [`${p}crime`, '55% de lucro ou 45% de multa a cada 1h'],
              [`${p}saldo`, 'carteira, banco, emprego, bolsa e cooldowns'],
              [`${p}moedas`, 'consulta seu saldo'],
              [`${p}ranking`, 'usuários com mais moedas'],
            ],
          },
          {
            title: 'Banco e transferências',
            items: [
              [`${p}depositar`, 'guarda moedas no banco (100% seguro contra roubo)'],
              [`${p}sacar`, 'retira moedas do banco para a carteira'],
              [`${p}pix`, 'transfere moedas da carteira para outra pessoa'],
              [`${p}pagar`, 'transfere moedas para alguém'],
              [`${p}roubar`, 'tenta roubar 20% da carteira (1h por vítima)'],
              [`${p}ricos`, 'ranking por carteira + banco + Mini-Bolsa'],
            ],
          },
          {
            title: 'Apostas (máx. 5.000 moedas)',
            items: [
              [`${p}cara`, 'moeda 50/50 apostando um valor'],
              [`${p}coroa`, 'moeda 50/50 apostando um valor'],
              [`${p}slot`, '3 iguais = 5x / 2 iguais = 2x'],
              [`${p}x1`, 'duelo valendo moedas; aceite com !aceitar'],
              [`${p}blackjack`, '21 contra a banca: vitória 2x, natural 2,5x, empate devolve'],
              [`${p}pedir`, 'compra carta no blackjack ativo'],
              [`${p}parar`, 'encerra sua mão de blackjack'],
            ],
          },
          {
            title: 'Mini-Bolsa',
            items: [
              [`${p}bolsa`, 'cotações, notícias e tempo para atualizar'],
              [`${p}comprar`, 'compra cotas de TES, LAN, FUT ou PSC'],
              [`${p}vender`, 'vende cotas ao preço atual'],
            ],
          },
          {
            title: 'Loja e temas',
            items: [
              [`${p}loja`, 'lista os itens à venda'],
              [`${p}comprar`, 'compra um tema ou ficha'],
              [`${p}ver`, 'pré-visualiza um tema'],
              [`${p}inventario`, 'mostra suas fichas de dica e pulo'],
            ],
          },
        ],
        notes: [
          `Cada nível cruzado rende 🪙 500 + (nível × 100) moedas de bônus.`,
          'Temas custam de 1.000 a 2.500 moedas; fichas de dica custam 30 e de pulo 40.',
          'Gartic/Bandeira pagam 15 moedas por acerto; Forca/Termo 75–100; Show do Milhão 20–300.',
        ],
      },
      {
        key: 'social',
        categoryCommand: `${p}social`,
        categoryDescription: 'perfil, casamento, ship e temas',
        emoji: '👤',
        title: 'Social & Perfil',
        detailTitle: 'Social & Perfil',
        groups: [
          {
            title: 'Perfil',
            items: [
              [`${p}perfil`, 'mostra seu card e estatísticas'],
              [`${p}bio`, 'define ou apaga sua bio'],
              [`${p}temas`, 'lista os temas de perfil'],
              [`${p}tema`, 'equipa um tema'],
              [`${p}equipar`, 'reequipa um background'],
            ],
          },
          {
            title: 'Social',
            items: [
              [`${p}casar`, `pede em casamento (${MARRIAGE_COST} moedas cada; VIP grátis)`],
              [`${p}aceitar`, 'aceita um pedido de casamento'],
              [`${p}divorcio`, 'desfaz o casamento (grátis para VIP)'],
              [`${p}ship`, 'testa a compatibilidade do casal'],
            ],
          },
          {
            title: 'VIP',
            items: [
              [`${p}vip`, 'benefícios e planos'],
              [`${p}vip status`, 'status, plano e cota'],
              [`${p}foto`, 'foto de perfil personalizada (VIP)'],
              [`${p}bg`, 'background personalizado (VIP)'],
              [`${p}listavip`, 'lista de usuários VIP'],
              [`${p}listavipplus`, 'lista de usuários VIP+'],
              [`${p}listavipgrupo`, 'lista de VIP Grupos'],
              [`${p}gastos`, 'gastos de IA do dia'],
            ],
          },
        ],
        notes: [
          `Casamento custa 🪙 ${MARRIAGE_COST} moedas de cada um; VIP tem casamento e divórcio grátis.`,
          'Temas de perfil custam de 1.000 a 2.500 moedas (VIP tem todos liberados).',
        ],
      },
      {
        key: 'downloads',
        categoryCommand: `${p}downloads`,
        categoryDescription: 'vídeos, figurinhas e músicas em MP3',
        emoji: '📥',
        title: 'Downloads',
        detailTitle: 'Downloads',
        groups: [
          {
            title: 'Vídeos e figurinhas',
            items: [
              [`${p}baixar`, 'baixa vídeo ou figurinha por link'],
            ],
          },
          {
            title: 'Músicas',
            items: [
              [`${p}mp3`, 'baixa uma música individual em MP3'],
            ],
          },
        ],
      },
      {
        key: 'utilitarios',
        categoryCommand: `${p}utilitarios`,
        categoryDescription: 'clima, voz, sorteios e diversão',
        emoji: '🧰',
        title: 'Utilitários',
        detailTitle: 'Utilitários',
        groups: [
          {
            items: [
              [`${p}clima`, 'temperatura e previsão atual'],
              [`${p}tts`, 'converte texto em áudio/voz'],
              [`${p}sorteio`, 'sorteia um membro ou número'],
              [`${p}sorteioitem`, 'sorteia uma opção da lista'],
              [`${p}enquete`, 'cria uma enquete nativa'],
              [`${p}moeda`, 'cara ou coroa'],
              [`${p}dado`, 'rola um dado'],
            ],
          },
        ],
      },
      {
        key: 'admin',
        categoryCommand: `${p}admin`,
        categoryDescription: 'moderação e configurações do grupo',
        emoji: '🛡️',
        title: 'Admin',
        detailTitle: 'Admin & Moderação',
        groups: [
          {
            title: 'Moderação',
            items: [
              [`${p}advertir`, 'adiciona uma advertência'],
              [`${p}limparadv`, 'zera as advertências'],
              [`${p}ban`, 'remove alguém do grupo'],
              [`${p}fechar`, 'restringe mensagens a admins'],
              [`${p}abrir`, 'libera as mensagens do grupo'],
              [`${p}adm`, 'promove alguém a admin'],
              [`${p}rebaixar`, 'rebaixa um admin'],
              [`${p}apagar`, 'apaga a mensagem respondida'],
              [`${p}todos`, 'menciona todos os membros'],
              [`${p}regras`, 'mostra as regras do grupo'],
              [`${p}setregras`, 'define as regras do grupo'],
              [`${p}config`, 'mostra as configurações do grupo'],
              [`${p}prefixo`, 'altera o prefixo do bot no grupo'],
            ],
          },
          {
            title: 'Configurações do grupo',
            items: [
              [`${p}jogos`, 'liga ou desliga todos os jogos'],
              [`${p}individuais`, 'liga ou desliga os jogos individuais'],
              [`${p}coop`, 'libera, restringe a admins ou desativa os cooperativos'],
              [`${p}xp`, 'liga ou desliga o XP por mensagem'],
              [`${p}ia`, 'liga ou desliga as respostas da IA'],
            ],
          },
        ],
      },
      {
        key: 'sistema',
        categoryCommand: `${p}sistema`,
        categoryDescription: 'ajuda, ping, ID e suporte',
        emoji: 'ℹ️',
        title: 'Sistema',
        detailTitle: 'Sistema & Suporte',
        groups: [
          {
            items: [
              [`${p}ajuda`, 'mostra o menu principal'],
              [`${p}ping`, 'verifica a latência e o tempo online'],
              [`${p}id`, 'mostra os IDs do chat e do usuário'],
              [`${p}bug`, 'relata um problema ao criador'],
              [`${p}sugestao`, 'sugere uma melhoria'],
            ],
          },
        ],
      },
    ];

    if (forOwner) {
      sections.push({
        key: 'dono',
        categoryCommand: `${p}ajuda dono`,
        categoryDescription: 'comandos do dono do bot',
        emoji: '👑',
        title: 'Dono do Bot',
        detailTitle: 'Comandos do Dono',
        headingSuffix: ` (${p}ajuda dono)`,
        groups: [
          {
            title: 'Bot',
            items: [
              [`${p}bot`, 'liga ou desliga o bot neste grupo'],
            ],
          },
          {
            title: 'VIP',
            items: [
              [`${p}darvip`, 'concede VIP amigo (vitalício por padrão) ou vaga em VIP Grupo'],
              [`${p}remvip`, 'remove VIP'],
              [`${p}darvipplus`, 'concede VIP+'],
              [`${p}vipgrupo`, 'ativa um VIP Grupo'],
              [`${p}listavip`, 'lista de usuários VIP'],
              [`${p}listavipplus`, 'lista de usuários VIP+'],
              [`${p}listavipgrupo`, 'lista de VIP Grupos'],
              [`${p}removervip`, 'remove VIP pela lista'],
              [`${p}removervipplus`, 'remove VIP+ pela lista'],
              [`${p}removervipgrupo`, 'remove VIP Grupo ou slot'],
              [`${p}vip cooldown`, 'ajusta os cooldowns de um VIP Grupo'],
              [`${p}gastos`, 'gastos de IA de hoje por VIP Grupo e VIP+'],
            ],
          },
          {
            title: 'Gestão',
            items: [
              [`${p}dar`, 'adiciona moedas e XP'],
              [`${p}tirar`, 'remove moedas e XP'],
              [`${p}aviso`, 'envia um anúncio aos grupos ativos'],
              [`${p}responder`, 'responde a um bug ou sugestão'],
              [`${p}backup`, 'envia um backup do banco no privado'],
              [`${p}status`, 'uptime, RAM, disco, banco e ferramentas'],
            ],
          },
        ],
      });
    }
    return sections;
  }

  function renderHelpSection(section, p, { detail = false } = {}) {
    const headingTitle = detail ? section.detailTitle : section.title;
    const headingSuffix = !detail ? (section.headingSuffix ?? '') : '';
    const groups = section.groups.map((group) => {
      const title = group.title ? `*${group.title}:*\n` : '';
      const items = group.items.map(([command, description]) => `• ${command} — ${description}`).join('\n');
      return `${title}${items}`;
    }).join('\n\n');
    const notes = section.notes?.length ? `\n\n${section.notes.join('\n')}` : '';
    const footer = detail ? `\n\n↩️ Menu principal: *${p}ajuda*` : '';
    return `${section.emoji} *${headingTitle}*${headingSuffix}\n\n${groups}${notes}${footer}`;
  }

  function helpCategoryText(p, category, forOwner) {
    const key = String(category ?? '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .trim();
    const aliases = {
      jogos: 'jogos',
      jogo: 'jogos',
      games: 'jogos',
      figurinhas: 'figurinhas',
      figurinha: 'figurinhas',
      stickers: 'figurinhas',
      fig: 'figurinhas',
      economia: 'economia',
      loja: 'economia',
      moedas: 'economia',
      perfil: 'social',
      social: 'social',
      casamento: 'social',
      downloads: 'downloads',
      download: 'downloads',
      dl: 'downloads',
      mp3: 'downloads',
      utilitarios: 'utilitarios',
      utils: 'utilitarios',
      util: 'utilitarios',
      admin: 'admin',
      moderacao: 'admin',
      moderador: 'admin',
      sistema: 'sistema',
      bot: 'sistema',
      dono: 'dono',
      owner: 'dono',
    };
    const sectionKey = aliases[key];
    if (!sectionKey) return null;
    if (sectionKey === 'dono' && !forOwner) return null;
    const section = helpSectionsFor(p, forOwner).find((item) => item.key === sectionKey);
    return section ? renderHelpSection(section, p, { detail: true }) : null;
  }

  function helpText(p, forOwner) {
    const sections = helpSectionsFor(p, forOwner);
    const publicSections = sections.filter((section) => section.key !== 'dono');
    const ownerSection = sections.find((section) => section.key === 'dono');
    const categories = sections
      .map((section) => `• ${section.categoryCommand} — ${section.categoryDescription}`)
      .join('\n');
    const body = publicSections
      .map((section) => renderHelpSection(section, p))
      .join('\n\n━━━━━━━━━━━━━━━━━━━━\n\n');
    const owner = ownerSection
      ? `\n\n━━━━━━━━━━━━━━━━━━━━\n\n${renderHelpSection(ownerSection, p)}`
      : '';
    return (
      `📖 *Menu do Pisholau*\n\n` +
      `🤖 *Conversar com a IA*\n` +
      `Fale *"bot"*, *"pisholau"*, marque o bot ou responda uma mensagem dele.\n\n` +
      `🧭 *Categorias*\n` +
      `${categories}\n\n` +
      `⚙️ *Configurações rápidas do grupo*\n` +
      `• ${p}xp — liga ou desliga o XP\n` +
      `• ${p}jogos — liga ou desliga todos os jogos\n` +
      `• ${p}ia — liga ou desliga a IA\n` +
      `• ${p}individuais — liga ou desliga os jogos individuais\n` +
      `• ${p}coop — libera, restringe ou desativa os cooperativos\n\n` +
      `━━━━━━━━━━━━━━━━━━━━\n\n` +
      `${body}${owner}\n\n` +
      `💡 _Use *${p}ajuda* com o nome de uma categoria para ver os detalhes._`
    );
  }

  async function sendFeedback(ctx, type, rawText) {
    const text = String(rawText ?? '').trim();
    const command = `${ctx.prefix}${type}`;
    if (!text) return say(ctx, `✍️ Escreva junto do comando: *${command} <descrição>*`);
    if (text.length > MAX_FEEDBACK_LENGTH) {
      return say(ctx, `⚠️ Texto muito longo. Use até ${MAX_FEEDBACK_LENGTH} caracteres.`);
    }
    const unavailable = '⚠️ Não consegui enviar agora. Tente de novo mais tarde.';
    if (!logGroupId) return say(ctx, unavailable);
    const userJid = senderIds(ctx).find((id) => id?.endsWith('@s.whatsapp.net')) ?? ctx.senderJid;
    const feedback = {
      type,
      userJid,
      name: displayNameFor(ctx, ctx.senderJid),
      number: jidToNumber(userJid),
      groupName: ctx.isGroup ? await groupDisplayName(ctx, ctx.groupJid) : 'Privado',
      chatJid: ctx.groupJid,
      messageId: ctx.key?.id ?? null,
      text,
      at: Date.now(),
    };
    let key = null;
    try {
      key = await ctx.transport.sendTextAndGetKey(logGroupId, formatFeedbackLog(feedback), [userJid]);
    } catch (error) {
      log.error(`falha ao enviar ${type} ao grupo de logs: ${errMsg(error)}`);
    }
    if (!key?.id) return say(ctx, unavailable);
    feedbacks.add(key.id, feedback);
    return say(
      ctx,
      `✅ *${FEEDBACK_LABELS[type]} enviado${type === 'sugestao' ? 'a' : ''}!*\n` +
        `Sua mensagem chegou ao criador do bot. Obrigado por ajudar a melhorar o Pisholau 💚\n` +
        `Se precisar, ele responde no seu privado.`,
    );
  }

  function mediaDownloadErrorMessage(error, { maxMb = 50 } = {}) {
    if (error?.code === 'YOUTUBE_ANTIBOT' || isYouTubeAntiBotError(error)) {
      return '🤖 O YouTube pediu verificação anti-bot ("Sign in to confirm you\'re not a bot") e bloqueou o download. Tente novamente mais tarde.';
    }
    if (error?.code === 'ETIMEDOUT') {
      return '⏱️ O download excedeu o tempo limite. Tente novamente ou use um vídeo mais curto.';
    }
    if (error?.code === 'VIDEO_TOO_LARGE' || /excede o limite/i.test(String(error?.message ?? ''))) {
      return `📦 O vídeo ultrapassa o limite de ${maxMb} MB. Tente um vídeo menor.`;
    }
    return null;
  }

  async function handleStickerFromUrl(ctx, url, { fit, withSound = false } = {}) {
    const prefix = ctx.prefix ?? '!';
    if (!isSupportedStickerFit(fit)) {
      await say(
        ctx,
        `❓ Modo de corte não reconhecido (*${fit}*). Use: \`cortar\` (padrão), \`inteiro\` ou \`esticar\`.`,
      );
      return;
    }

    let media;
    try {
      media = await resolveStickerMediaFromUrl(url);
    } catch (error) {
      log.error(`[${ctx.groupJid}] falha ao analisar link para figurinha: ${errMsg(error)}`);
      await say(ctx, '😕 Não consegui analisar esse link para criar a figurinha. Verifique se ele é público e válido.');
      return;
    }

    if (!media || media.kind === 'none') {
      await say(
        ctx,
        media?.reason === 'no_media'
          ? '😕 Esse tweet/post não tem imagem nem vídeo para virar figurinha (só texto).'
          : '😕 Não encontrei imagem nem vídeo nesse link para criar a figurinha.',
      );
      return;
    }

    if (media.kind === 'image') {
      if (withSound) {
        await say(
          ctx,
          `🎞️ *${prefix}figsom* funciona apenas com vídeo (com som). Para imagens, use *${prefix}fig${fit ? ` ${fit}` : ''} <link>*.`,
        );
        return;
      }
      await say(ctx, '⏳ Baixando imagem...');
      try {
        const { buffer } = await downloadImageFromUrl(media.imageUrl ?? url);
        await createStickerFromImageBuffer(ctx, buffer, {
          memberName: stickerMemberName(ctx),
          fit,
        });
      } catch (error) {
        log.error(`[${ctx.groupJid}] falha ao baixar imagem para figurinha: ${errMsg(error)}`);
        await say(
          ctx,
          `😕 Não consegui baixar essa imagem para criar a figurinha.\nVerifique se o link é público e tem até 16 MB.`,
        );
      }
      return;
    }

    const videoUrl = media.videoUrl ?? url;
    await say(ctx, '⏳ Baixando vídeo para criar sua figurinha...');
    let tempDir;
    try {
      tempDir = await createDownloadTempDir('pisholau-fig-dl-');
      const { buffer } = await downloadVideo(videoUrl, tempDir, { forSticker: true });
      await createStickerFromVideoBuffer(ctx, buffer, {
        memberName: stickerMemberName(ctx),
        fit,
        withSound,
      });
    } catch (error) {
      log.error(`[${ctx.groupJid}] falha ao baixar vídeo para figurinha: ${errMsg(error)}`);
      const specific = mediaDownloadErrorMessage(error);
      await say(
        ctx,
        specific
          ?? `😕 Não consegui baixar esse vídeo para criar a figurinha.\nVerifique se o link é público e tem tamanho/duração compatível.`,
      );
    } finally {
      await cleanupTempDir(tempDir);
    }
  }

  // ---- Ajudantes do sistema VIP ----
  const vipJidPattern = /@(s\.whatsapp\.net|lid|g\.us)$/i;
  const vipLooksLikeJid = (value) => vipJidPattern.test(String(value ?? '').trim().replace(/^@/, ''));
  const vipParseJidToken = (value) => {
    const raw = String(value ?? '').trim().replace(/^@/, '');
    if (!raw) return null;
    if (vipJidPattern.test(raw)) return raw;
    if (/^\d{8,}$/.test(raw)) return `${raw}@s.whatsapp.net`;
    return null;
  };
  const vipSameId = (a, b) => Boolean(
    a && b && resolveCanonicalId(a) === resolveCanonicalId(b),
  );
  const vipMention = (jid) => `@${jidToNumber(jid)}`;
  const vipIsGroupOwner = (ctx, group) => Boolean(
    group && senderIds(ctx).some((id) => vipSameId(id, group.owner_jid)),
  );
  const vipParsePositiveInt = (value, fallback) => {
    if (value === undefined || value === null || value === '') return fallback;
    if (!/^\d+$/.test(String(value))) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
  };
  const vipParseNonNegativeInt = (value, fallback) => {
    if (value === undefined || value === null || value === '') return fallback;
    if (!/^\d+$/.test(String(value))) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : null;
  };
  const vipParseBudget = (value, fallback) => {
    if (value === undefined || value === null || value === '') return fallback;
    const normalized = String(value).trim().replace(',', '.');
    if (!/^\d+(?:\.\d+)?$/.test(normalized)) return null;
    const parsed = Number(normalized);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  };
  const vipResolveTargetUser = (ctx, args = [], startIndex = 0) => {
    if (ctx.mentionedJids?.length) {
      const jid = ctx.mentionedJids[0];
      const token = String(args[startIndex] ?? '');
      const consume = token.startsWith('@') || Boolean(vipParseJidToken(token));
      return { jid, nextIndex: consume ? startIndex + 1 : startIndex };
    }
    if (ctx.repliedJid) return { jid: ctx.repliedJid, nextIndex: startIndex };
    const parsed = vipParseJidToken(args[startIndex]);
    if (parsed) return { jid: parsed, nextIndex: startIndex + 1 };
    return null;
  };
  const vipResolveGroupRef = (raw) => {
    const token = String(raw ?? '').trim();
    if (!token) return null;
    const groups = db.listVipGroups();
    if (/^\d+$/.test(token)) return groups[Number(token) - 1] ?? null;
    return groups.find((group) => group.group_jid === token
      || vipSameId(group.group_jid, token)) ?? db.getVipGroup(token) ?? null;
  };
  const vipGroupDisplayName = async (ctx, groupJid) => {
    if (ctx.groupJid === groupJid && ctx.groupName) return String(ctx.groupName).trim() || null;
    if (typeof ctx.transport?.getGroupMetadata === 'function') {
      try {
        const meta = await ctx.transport.getGroupMetadata(groupJid);
        if (meta?.subject) return String(meta.subject).trim() || null;
      } catch {
        /* metadados indisponíveis */
      }
    }
    return null;
  };
  const vipExpiryLabel = (expiresAt) => (expiresAt
    ? `${formatDateTime(expiresAt)}`
    : 'sem expiração');
  const vipUserLine = (user, index, tier) => {
    const parts = [
      `${index + 1}. ${vipMention(user.user_jid)} (\`${user.user_jid}\`)`,
      tier === 'vip+' ? `cota ${formatBrl(user.daily_budget_brl)}/dia` : 'VIP amigo',
      `validade: ${vipExpiryLabel(user.expires_at)}`,
    ];
    if (user.active === false) parts.push('⚠️ expirado');
    return parts.join(' · ');
  };
  const vipGroupLine = (group, index) => {
    const slots = Array.isArray(group.slots) ? group.slots : [];
    const lines = [
      `${index + 1}. *${group.group_name || 'Grupo VIP'}*`,
      `   JID: \`${group.group_jid}\``,
      `   Dono: ${vipMention(group.owner_jid)} (\`${group.owner_jid}\`)`,
      `   Status: ${group.active ? 'ativo ✅' : 'inativo/vencido 🔒'} · Expira: ${vipExpiryLabel(group.expires_at)}`,
      `   Cooldowns: ${group.user_cooldown_sec}s/usuário + ${group.group_cooldown_sec}s/grupo`,
      `   Cota diária: ${formatBrl(group.daily_budget_brl)} · Slots: ${slots.length}/${group.max_slots}`,
    ];
    if (slots.length) {
      for (const [slotIndex, slot] of slots.entries()) {
        lines.push(
          `   ${slotIndex + 1}. ${vipMention(slot.user_jid)} (\`${slot.user_jid}\`)` +
            (slot.is_owner || vipSameId(slot.user_jid, group.owner_jid) ? ' — dono' : ''),
        );
      }
    } else {
      lines.push('   (sem slots)');
    }
    return lines.join('\n');
  };
  const vipListsMentions = (users = []) => [...new Set(users.map((user) => user.user_jid).filter(Boolean))];

  async function vipSend(ctx, text, mentions = []) {
    if (mentions.length) {
      await ctx.transport.sendText(ctx.groupJid, text, mentions);
    } else {
      await say(ctx, text);
    }
  }

  async function vipListUsers(ctx, tier) {
    const users = db.listVipUsers(tier);
    if (!users.length) {
      await say(ctx, tier === 'vip+'
        ? '📋 Nenhum usuário VIP+ cadastrado.'
        : '📋 Nenhum usuário VIP amigo cadastrado.');
      return;
    }
    const title = tier === 'vip+' ? '💎 *Lista VIP+*' : '💎 *Lista VIP*';
    const lines = users.map((user, index) => vipUserLine(user, index, tier));
    await vipSend(ctx, `${title}\n\n${lines.join('\n')}`, vipListsMentions(users));
  }

  async function vipListGroups(ctx) {
    const groups = db.listVipGroups();
    if (!groups.length) {
      await say(ctx, '📋 Nenhum VIP Grupo cadastrado.');
      return;
    }
    const mentions = [];
    for (const group of groups) {
      if (group.owner_jid) mentions.push(group.owner_jid);
      for (const slot of group.slots ?? []) if (slot.user_jid) mentions.push(slot.user_jid);
    }
    const text = `💎 *Lista de VIP Grupos*\n\n${groups
      .map((group, index) => vipGroupLine(group, index))
      .join('\n\n')}`;
    await vipSend(ctx, text, [...new Set(mentions)]);
  }

  function vipGastosData(nowMs = Date.now()) {
    const dateKey = getLocalDateKey(nowMs);
    const rows = db.getAiUsage(dateKey);
    const usageByScope = new Map();
    for (const row of rows) {
      const key = `${row.scope_type}:${row.scope_id}`;
      if (!usageByScope.has(key)) usageByScope.set(key, { cost: 0, providers: new Set() });
      const entry = usageByScope.get(key);
      entry.cost += Number(row.cost_brl) || 0;
      entry.providers.add(String(row.provider || '').toLowerCase());
    }
    const statusFor = (spent, budget, providers) => {
      const fallback = providers.has('groq');
      const capped = spent >= budget - 1e-9;
      if (capped && (budget > 0 || fallback)) return '⚠️ cota atingida — Fallback Groq';
      if (fallback) return '⚠️ em Fallback Groq';
      if (providers.has('deepseek')) return 'DeepSeek';
      return budget > 0 ? 'DeepSeek disponível' : 'Groq';
    };
    const lines = [`💸 *Gastos de IA hoje (${formatDate(nowMs)})*`];
    const mentions = [];
    const groups = db.listVipGroups();
    lines.push('\n🏠 *VIP Grupos:*');
    if (!groups.length) lines.push('• Nenhum VIP Grupo cadastrado.');
    for (const group of groups) {
      const entry = usageByScope.get(`group:${group.group_jid}`);
      const spent = entry?.cost ?? db.getAiUsageCost(dateKey, 'group', group.group_jid);
      const budget = Math.max(0, Number(group.daily_budget_brl) || 0);
      const status = statusFor(spent, budget, entry?.providers ?? new Set());
      const activeLabel = group.active ? '' : ' (inativo)';
      lines.push(
        `• *${group.group_name || group.group_jid}*${activeLabel} — ` +
          `${formatBrl(spent)} / ${formatBrl(budget)} · ${status}`,
      );
    }
    const vipPlusUsers = db.listVipUsers('vip+');
    lines.push('\n⭐ *VIP+:*');
    if (!vipPlusUsers.length) lines.push('• Nenhum usuário VIP+ cadastrado.');
    for (const user of vipPlusUsers) {
      const entry = usageByScope.get(`user:${user.user_jid}`);
      const spent = entry?.cost ?? db.getAiUsageCost(dateKey, 'user', user.user_jid);
      const budget = Math.max(0, Number(user.daily_budget_brl) || 0);
      const status = statusFor(spent, budget, entry?.providers ?? new Set());
      const activeLabel = user.active ? '' : ' (expirado)';
      lines.push(
        `• ${vipMention(user.user_jid)}${activeLabel} — ` +
          `${formatBrl(spent)} / ${formatBrl(budget)} · ${status}`,
      );
      mentions.push(user.user_jid);
    }
    return { text: lines.join('\n'), mentions: [...new Set(mentions)] };
  }

  async function vipStatusText(ctx) {
    const settings = getVipSettings();
    const now = Date.now();
    const dateKey = getLocalDateKey(now);
    const ids = senderIds(ctx);
    const userVip = resolveUserVip(db, ids, now);
    const groupVip = ctx.isGroup ? resolveVipGroup(db, ctx.groupJid, now) : null;
    const groupMember = Boolean(groupVip?.active && isGroupSlotMember(db, groupVip, ids, now));
    const owner = isOwner(ctx);
    let plan = 'Gratuito';
    let expiry = null;
    let active = Boolean(groupMember || (userVip?.active) || owner);
    let budget = 0;
    let spent = 0;
    let provider = 'Groq';
    let slotsLine = null;

    if (groupMember) {
      plan = 'VIP Grupo';
      expiry = groupVip.expires_at;
      budget = Math.max(0, Number(groupVip.daily_budget_brl ?? settings.vipGroupDailyBudgetBrl));
      spent = db.getAiUsageCost(dateKey, 'group', groupVip.group_jid);
      provider = hasProviderCredentials('deepseek') && spent < budget - 1e-9
        ? 'DeepSeek'
        : 'Fallback Groq';
      slotsLine = `Slots do grupo: ${groupVip.slots?.length ?? 0}/${groupVip.max_slots}`;
    } else if (userVip?.active && userVip.tier === 'vip+') {
      plan = 'VIP+';
      expiry = userVip.row.expires_at;
      budget = Math.max(
        0,
        Number(userVip.row.daily_budget_brl ?? settings.vipPlusDailyBudgetBrl),
      );
      spent = db.getAiUsageCost(
        dateKey,
        'user',
        resolveCanonicalId(ctx.senderJid) ?? ctx.senderJid,
      );
      provider = hasProviderCredentials('deepseek') && spent < budget - 1e-9
        ? 'DeepSeek'
        : 'Fallback Groq';
    } else if (userVip && userVip.active && userVip.tier === 'vip') {
      plan = 'VIP';
      expiry = userVip.row.expires_at;
      provider = 'Groq (3 modelos grátis)';
      active = true;
    } else if (userVip && !userVip.active) {
      plan = userVip.tier === 'vip+' ? 'VIP+ (expirado)' : 'VIP (expirado)';
      expiry = userVip.row.expires_at;
      active = false;
    } else if (owner) {
      plan = 'Dono do bot';
      provider = 'Groq (3 modelos grátis)';
      active = true;
    }
    if (!slotsLine && groupVip?.active) {
      slotsLine = `Slots do grupo: ${groupVip.slots?.length ?? 0}/${groupVip.max_slots}`;
    }
    const spending = (plan.startsWith('VIP+') || plan === 'VIP Grupo')
      ? `${formatBrl(spent)} / ${formatBrl(budget)}`
      : formatBrl(spent);
    return (
      `📊 *Status VIP*\n` +
      `Plano: *${plan}*\n` +
      `Seu VIP: *${active ? 'ativo ✅' : 'inativo 🔒'}*\n` +
      `Validade: ${vipExpiryLabel(expiry)}\n` +
      (slotsLine ? `${slotsLine}\n` : '') +
      `Provedor atual: *${provider}*\n` +
      `Gasto hoje: ${spending}`
    );
  }

  async function vipAdjustCooldown(ctx, args = []) {
    const settings = getVipSettings();
    let group = null;
    let userCooldown = null;
    let groupCooldown = null;
    if (args.length >= 3) {
      group = vipResolveGroupRef(args[0]);
      userCooldown = vipParseNonNegativeInt(args[1], null);
      groupCooldown = vipParseNonNegativeInt(args[2], null);
    } else if (args.length === 2) {
      if (!ctx.isGroup) {
        await say(ctx, `⚠️ Fora de grupo informe o VIP Grupo: *${ctx.prefix}vip cooldown <numero|group_jid> <user_sec> <group_sec>*.`);
        return;
      }
      group = db.getVipGroup(ctx.groupJid);
      userCooldown = vipParseNonNegativeInt(args[0], null);
      groupCooldown = vipParseNonNegativeInt(args[1], null);
    } else {
      await say(
        ctx,
        `⚠️ Uso: *${ctx.prefix}vip cooldown <user_sec> <group_sec>* ` +
          `ou *${ctx.prefix}vip cooldown <numero|group_jid> <user_sec> <group_sec>*.`,
      );
      return;
    }
    if (!group) {
      await say(ctx, '⚠️ VIP Grupo não encontrado.');
      return;
    }
    if (!isOwner(ctx) && !vipIsGroupOwner(ctx, group)) {
      await say(ctx, '🔒 Apenas o dono do bot ou o responsável desse VIP Grupo pode ajustar o cooldown.');
      return;
    }
    if (userCooldown === null || groupCooldown === null) {
      await say(ctx, '⚠️ Os cooldowns devem ser números inteiros maiores ou iguais a zero.');
      return;
    }
    db.updateVipGroupCooldowns(group.group_jid, userCooldown, groupCooldown);
    await say(
      ctx,
      `✅ Cooldown do *${group.group_name || group.group_jid}* atualizado: ` +
        `*${userCooldown}s* por usuário + *${groupCooldown}s* por grupo.`,
    );
  }

  // ---- Helpers da nova economia ----
  const parsePositiveIntToken = (raw) => {
    const token = String(raw ?? '').trim().toLowerCase();
    if (!/^\d+$/.test(token)) return null;
    const value = Number(token);
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  };
  const findAmountToken = (args = []) => {
    for (let i = args.length - 1; i >= 0; i -= 1) {
      const token = String(args[i] ?? '').trim().toLowerCase();
      if (token === 'tudo' || /^\d+$/.test(token)) return token;
    }
    return null;
  };
  const formatRemainingMs = (ms) => {
    const totalSeconds = Math.max(1, Math.ceil(ms / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return [
      hours && `${hours}h`,
      minutes && `${minutes}min`,
      !hours && !minutes && seconds && `${seconds}s`,
    ].filter(Boolean).join(' ') || '1s';
  };
  const remainingCooldownFromIso = (lastAt, cooldownMs, nowMs = Date.now()) => {
    if (!lastAt) return 0;
    const parsed = Date.parse(lastAt);
    if (!Number.isFinite(parsed)) return 0;
    const elapsed = nowMs - parsed;
    return elapsed >= cooldownMs ? 0 : cooldownMs - Math.max(0, elapsed);
  };
  const parseBet = (raw) => {
    const amount = parsePositiveIntToken(raw);
    if (!amount) return { ok: false, message: `⚠️ Informe um valor inteiro positivo. Limite máximo: *${MAX_BET} moedas*.` };
    if (amount > MAX_BET) {
      return { ok: false, message: `⚠️ A aposta máxima é de *${MAX_BET} moedas* por segurança.` };
    }
    return { ok: true, amount };
  };
  const pickRandom = (list) => list[Math.floor(Math.random() * list.length)] ?? list[0];
  const CARD_RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
  const CARD_SUITS = ['♠', '♥', '♦', '♣'];
  const createBlackjackDeck = () => {
    const deck = [];
    for (const suit of CARD_SUITS) {
      for (const rank of CARD_RANKS) deck.push({ rank, suit });
    }
    for (let i = deck.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [deck[i], deck[j]] = [deck[j], deck[i]];
    }
    return deck;
  };
  const cardLabel = (card) => `${card.rank}${card.suit}`;
  const handTotal = (cards) => {
    let total = 0;
    let aces = 0;
    for (const card of cards) {
      if (card.rank === 'A') {
        total += 11;
        aces += 1;
      } else if (['J', 'Q', 'K', '10'].includes(card.rank)) {
        total += 10;
      } else {
        total += Number(card.rank);
      }
    }
    while (total > 21 && aces > 0) {
      total -= 10;
      aces -= 1;
    }
    return total;
  };
  const isNaturalBlackjack = (cards) => cards.length === 2 && handTotal(cards) === 21;
  const formatBlackjackCards = (cards, hideSecond = false) =>
    cards.map((card, index) => (hideSecond && index === 1 ? '🂠' : cardLabel(card))).join(' · ');
  const blackjackKey = (ctx) => resolveCanonicalId(ctx.senderJid) ?? ctx.senderJid;
  const blackjackPayout = (bet, result) => {
    if (result === 'blackjack') return Math.round(bet * 2.5);
    if (result === 'win') return bet * 2;
    if (result === 'tie') return bet;
    return 0;
  };
  const describeBlackjackResult = (result) => {
    if (result === 'blackjack') return '🃏 *BLACKJACK NATURAL!*';
    if (result === 'win') return '✅ *Você venceu!*';
    if (result === 'tie') return '🤝 *Empate!* Sua aposta voltou.';
    return '❌ *Você perdeu!*';
  };
  const settleBlackjack = async (ctx, game, result, extra = '') => {
    blackjackGames.delete(game.key);
    const payout = blackjackPayout(game.bet, result);
    if (payout > 0) db.creditCoins(ctx.groupJid, game.userId, payout);
    const balance = db.getProfile(ctx.groupJid, game.userId).coins;
    const profitLine = result === 'tie'
      ? `🪙 Aposta devolvida: *${payout} moedas*`
      : payout > 0
        ? `🪙 Recebeu *${payout} moedas* (aposta de ${game.bet})`
        : `💸 Perdeu a aposta de *${game.bet} moedas*`;
    await say(
      ctx,
      `${describeBlackjackResult(result)}\n\n` +
        `🃏 Sua mão: ${formatBlackjackCards(game.player)} (${handTotal(game.player)})\n` +
        `🏦 Banca: ${formatBlackjackCards(game.dealer)} (${handTotal(game.dealer)})` +
        `${extra ? `\n${extra}` : ''}\n` +
        `${profitLine}\n👛 Carteira: *${balance} moedas*`,
    );
  };
  const finishBlackjackForPlayer = async (ctx, game) => {
    const playerTotal = handTotal(game.player);
    if (playerTotal > 21) {
      await settleBlackjack(ctx, game, 'lose', '💥 Sua mão estourou!');
      return;
    }
    if (isNaturalBlackjack(game.dealer) && !isNaturalBlackjack(game.player)) {
      await settleBlackjack(ctx, game, 'lose', '🃏 A banca tirou blackjack natural!');
      return;
    }
    while (handTotal(game.dealer) < 17) {
      game.dealer.push(game.deck.pop());
    }
    const finalDealer = handTotal(game.dealer);
    if (finalDealer > 21 || playerTotal > finalDealer) {
      await settleBlackjack(ctx, game, 'win');
    } else if (playerTotal === finalDealer) {
      await settleBlackjack(ctx, game, 'tie');
    } else {
      await settleBlackjack(ctx, game, 'lose');
    }
  };
  const playCoinflipCommand = async (ctx, args = [], chosen = 'cara') => {
    const bet = parseBet(findAmountToken(args));
    if (!bet.ok) {
      await say(ctx, bet.message);
      return;
    }
    const flipped = Math.random() < 0.5 ? 'cara' : 'coroa';
    const won = flipped === chosen;
    const result = db.resolveBet(ctx.groupJid, ctx.senderJid, bet.amount, won ? bet.amount * 2 : 0);
    if (!result.ok) {
      const balance = result.balance ?? db.getProfile(ctx.groupJid, ctx.senderJid).coins;
      await say(ctx, `🪙 Você não tem moedas suficientes para apostar *${bet.amount}*. Seu saldo: *${balance}*.`);
      return;
    }
    await say(
      ctx,
      `🪙 *Cara ou coroa*\n` +
        `Você apostou *${bet.amount} moedas* em *${chosen}*.\n` +
        `Deu *${flipped}*! ${won ? `🎉 Você ganhou *${bet.amount * 2} moedas*!` : '💸 Você perdeu a aposta.'}\n` +
        `👛 Carteira: *${result.balance} moedas*`,
    );
  };
  const acceptPendingDuel = async (ctx, duel) => {
    clearTimeout(duel.timer);
    pendingDuels.delete(duel.key);
    const winnerId = Math.random() < 0.5 ? duel.challengerJid : duel.targetJid;
    const result = db.resolveDuel(
      ctx.groupJid,
      duel.challengerJid,
      duel.targetJid,
      duel.amount,
      winnerId,
    );
    if (!result.ok) {
      if (result.reason === 'insufficient_funds') {
        await ctx.transport.sendText(
          ctx.groupJid,
          `💸 X1 cancelado: um dos participantes não tem *${duel.amount} moedas* na carteira.`,
          [duel.challengerJid, duel.targetJid],
        );
        return;
      }
      await say(ctx, '⚠️ Não foi possível realizar o x1 agora.');
      return;
    }
    const loserId = winnerId === duel.challengerJid ? duel.targetJid : duel.challengerJid;
    const narration = pickRandom([
      'A moeda girou, girou e caiu do lado do vencedor!',
      'O Pisholau soprou a moeda e deu vitória para quem tinha fé.',
      'Foi no cara ou coroa e o destino não perdoou o perdedor.',
    ]);
    await ctx.transport.sendText(
      ctx.groupJid,
      `⚔️ *X1 RESOLVIDO!*\n\n` +
        `${narration}\n` +
        `🏆 @${jidToNumber(winnerId)} venceu @${jidToNumber(loserId)} e levou *${result.prize} moedas* (aposta de ${duel.amount} de cada um).`,
      [winnerId, loserId],
    );
  };

  // ---- Comandos globais ----
  const REWARD_COIN_KEYWORDS = new Set(['moeda', 'moedas', 'coin', 'coins', 'dinheiro']);
  const parseRewardCommand = (rawArgs = []) => {
    const tokens = rawArgs
      .map((value) => String(value ?? '').trim())
      .filter((value) => value && !value.startsWith('@'));
    const result = { coins: 0, xp: 0, hasCoins: false, hasXp: false };
    const positional = [];
    const isUnsignedInt = (value) => /^\d+$/.test(value);
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index];
      const normalized = token
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase();
      if (REWARD_COIN_KEYWORDS.has(normalized)) {
        const next = tokens[index + 1];
        if (next === undefined || !isUnsignedInt(next)) return { ok: false, error: 'usage' };
        result.coins += Number(next);
        result.hasCoins = true;
        index++;
        continue;
      }
      if (normalized === 'xp') {
        const next = tokens[index + 1];
        if (next === undefined || !isUnsignedInt(next)) return { ok: false, error: 'usage' };
        result.xp += Number(next);
        result.hasXp = true;
        index++;
        continue;
      }
      if (isUnsignedInt(token)) {
        positional.push(Number(token));
        continue;
      }
      return { ok: false, error: 'usage' };
    }
    if (positional.length) {
      if (result.hasCoins || result.hasXp || positional.length > 2) return { ok: false, error: 'usage' };
      result.coins = positional[0];
      result.xp = positional[1] ?? 0;
      result.hasCoins = true;
      if (positional.length > 1) result.hasXp = true;
    }
    if (!result.hasCoins && !result.hasXp) return { ok: false, error: 'usage' };
    if (![result.coins, result.xp].every(Number.isSafeInteger)) return { ok: false, error: 'invalid' };
    return { ok: true, coins: result.coins, xp: result.xp };
  };

  const globalCommands = {
    async fig(ctx, args = []) {
      const { url, fit } = parseStickerCommandArgs(args);
      if (url) {
        await handleStickerFromUrl(ctx, url, { fit, withSound: false });
        return;
      }
      await createSticker(ctx, { memberName: stickerMemberName(ctx), fit });
    },
    async renomear(ctx, args = []) {
      await renameSticker(ctx, args.join(' '), stickerMemberName(ctx));
    },
    async figsom(ctx, args = []) {
      const { url, fit } = parseStickerCommandArgs(args);
      if (url) {
        await handleStickerFromUrl(ctx, url, { fit, withSound: true });
        return;
      }
      await createSticker(ctx, { videoOnly: true, memberName: stickerMemberName(ctx), fit });
    },
    async dl(ctx, args = []) {
      const url = extractUrl(args.join(' '));
      if (!url) {
        await say(
          ctx,
          `📥 Use:\n` +
          `• *${ctx.prefix}baixar <link>* — baixa o vídeo\n` +
          `• *${ctx.prefix}baixar <link> fig [modo]* — vira figurinha sem som (até 10s)\n` +
          `• *${ctx.prefix}baixar <link> figsom [modo]* — vira figurinha com som (até 10s)`,
        );
        return;
      }
      const nonUrlArgs = args.filter((arg) => !extractUrl(arg));
      const modeArg = nonUrlArgs.find((arg) => {
        const lower = String(arg ?? '').toLowerCase();
        return lower === 'fig' || lower === 'figsom';
      })?.toLowerCase();
      if (modeArg === 'fig' || modeArg === 'figsom') {
        const fitArg = nonUrlArgs.find((arg) => String(arg ?? '').toLowerCase() !== modeArg);
        await handleStickerFromUrl(ctx, url, { fit: fitArg, withSound: modeArg === 'figsom' });
        return;
      }
      await say(ctx, '⏳ Baixando vídeo, aguarde um instante...');
      let tempDir;
      try {
        tempDir = await createDownloadTempDir('pisholau-video-');
        const { buffer, fileName } = await downloadVideo(url, tempDir);
        if (typeof ctx.transport.sendVideo !== 'function') {
          await say(ctx, '⚠️ Envio de vídeo indisponível neste transporte.');
          return;
        }
        const sent = await ctx.transport.sendVideo(ctx.groupJid, buffer, '', { fileName });
        if (!sent) await say(ctx, '😕 Não consegui enviar o vídeo. Tente novamente.');
      } catch (error) {
        log.error(`[${ctx.groupJid}] falha no !baixar: ${errMsg(error)}`);
        const specific = mediaDownloadErrorMessage(error, { maxMb: 50 });
        await say(
          ctx,
          specific
            ?? '😕 Não consegui baixar esse vídeo. Verifique se o link é válido, público e não ultrapassa 50 MB.',
        );
      } finally {
        await cleanupTempDir(tempDir);
      }
    },
    async mp3(ctx, args = [], rawText) {
      const query = String(rawText ?? args.join(' ')).trim();
      if (!query) {
        await say(
          ctx,
          `🎵 Use:\n` +
          `• *${ctx.prefix}mp3 <link ou nome da música>* — baixa e envia uma música individual como áudio MP3`,
        );
        return;
      }
      const url = extractUrl(query);
      if (url && isPlaylistUrl(url)) {
        await say(
          ctx,
          `🎵 O *${ctx.prefix}mp3* baixa uma música por vez.\n` +
          `Envie o nome ou o link da faixa que você quer baixar.`,
        );
        return;
      }
      let tempDir;
      try {
        tempDir = await createDownloadTempDir('pisholau-mp3-');
        await say(ctx, '⏳ Baixando e convertendo para MP3...');
        const { buffer, title } = await downloadAudioMp3(url || query, tempDir);
        if (typeof ctx.transport.sendAudio !== 'function') {
          await say(ctx, '⚠️ Envio de áudio indisponível neste transporte.');
          return;
        }
        const sent = await ctx.transport.sendAudio(ctx.groupJid, buffer, {
          mimetype: 'audio/mpeg',
          ptt: false,
        });
        if (!sent) await say(ctx, `😕 Não consegui enviar *${title}*.`);
      } catch (error) {
        const antiBotBlocked = error?.code === 'YOUTUBE_ANTIBOT'
          || isYouTubeAntiBotError(error);
        const stderrNote = error?.stderr ? ` | stderr: ${String(error.stderr).slice(-1000)}` : '';
        const antiBotNote = antiBotBlocked ? ' | YouTube pediu verificação anti-bot' : '';
        log.error(`[${ctx.groupJid}] falha no !mp3: ${errMsg(error)}${stderrNote}${antiBotNote}`);
        let userMsg = '😕 Não consegui baixar esse áudio. Tente outro link ou termo de busca.';
        if (antiBotBlocked) {
          userMsg =
            '🤖 O YouTube pediu verificação anti-bot ("Sign in to confirm you\'re not a bot") e bloqueou o download.\n' +
            'Tente novamente mais tarde.';
        } else if (error?.code === 'ETIMEDOUT') {
          userMsg = '⏱️ O download excedeu o tempo limite. Tente novamente.';
        } else if (error?.code === 'SPOTIFY_TRACK_NOT_FOUND') {
          userMsg = '😕 Não encontrei essa faixa no Spotify. Verifique se o link é de uma música pública.';
        }
        await say(ctx, userMsg);
      } finally {
        await cleanupTempDir(tempDir);
      }
    },
    async tts(ctx, args = [], rawText) {
      const argText = String(rawText ?? args.join(' ')).trim();
      const quotedText = typeof ctx.quotedText === 'string' ? ctx.quotedText.trim() : '';
      const text = normalizeTtsText(argText || quotedText);
      if (!text) {
        await say(
          ctx,
          `🔊 Use: *${ctx.prefix}tts <texto>* ou *${ctx.prefix}falar <texto>*\n` +
            `Também funciona respondendo a uma mensagem de texto com *${ctx.prefix}tts*.\n` +
            `Limite: *${MAX_TTS_CHARS} caracteres*.`,
        );
        return;
      }
      if (text.length > MAX_TTS_CHARS) {
        await say(
          ctx,
          `⚠️ Texto muito longo para o TTS (*${text.length}/${MAX_TTS_CHARS}* caracteres). ` +
            `Envie um texto de até *${MAX_TTS_CHARS} caracteres*.`,
        );
        return;
      }
      if (typeof ctx.transport.sendAudio !== 'function') {
        await say(ctx, '⚠️ Envio de áudio indisponível neste transporte.');
        return;
      }
      let tempDir;
      try {
        tempDir = await createDownloadTempDir('pisholau-tts-');
        const result = await ttsSynthesize(text, { outputDir: tempDir });
        const audio = result?.buffer ?? result?.filePath;
        if (!audio || (Buffer.isBuffer(audio) && !audio.length)) {
          throw new Error('áudio TTS vazio');
        }
        const sent = await ctx.transport.sendAudio(ctx.groupJid, audio, {
          mimetype: result?.mimetype || VOICE_MIMETYPE,
          ptt: true,
          quoted: ctx.msg ?? null,
        });
        if (!sent) await say(ctx, '😕 Não consegui enviar o áudio.');
      } catch (error) {
        log.error(`[${ctx.groupJid}] falha no !tts: ${errMsg(error)}`);
        await say(ctx, '😕 Não consegui gerar o áudio agora. Tente novamente em instantes.');
      } finally {
        await cleanupTempDir(tempDir);
      }
    },
    async clima(ctx, args = [], rawText) {
      const city = String(rawText ?? args.join(' ')).trim();
      if (!city) {
        await say(ctx, `🌤️ Use: *${ctx.prefix}clima <cidade>* (ex.: \`${ctx.prefix}clima São Paulo\`).`);
        return;
      }
      try {
        const result = await fetchWeather(city);
        if (!result.ok) {
          if (result.error === 'empty_city') {
            await say(ctx, `🌤️ Informe o nome da cidade. Ex.: \`${ctx.prefix}clima São Paulo\`.`);
            return;
          }
          await say(ctx, `🤔 Não encontrei a cidade *${city}*. Confira o nome ou tente incluir o estado (ex.: \`${ctx.prefix}clima São Carlos, SP\`).`);
          return;
        }
        await say(ctx, formatWeatherMessage(result));
      } catch (error) {
        const cause = error?.cause;
        const causeDetails = Array.isArray(cause?.errors)
          ? cause.errors.map((e) => `${e?.code ?? 'ERR'}:${e?.address ?? e?.message ?? e}`).join(', ')
          : (cause?.code || cause?.message || '');
        log.error(
          `[${ctx.groupJid}] falha no !clima para "${city}": ${errMsg(error)}`
          + (causeDetails ? ` (cause: ${causeDetails})` : ''),
        );
        console.error('[!clima] erro detalhado:', error);
        await say(ctx, '😕 Não consegui consultar o clima agora. Tente novamente em instantes.');
      }
    },
    async sorteio(ctx, args = [], rawText) {
      const input = String(rawText ?? args.join(' ')).trim();
      const sub = String(args[0] ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase();
      const rest = input.slice(String(args[0] ?? '').length).trim();

      if (sub === 'numero' || sub === 'num' || sub === 'n') {
        const draw = parseAndDrawLottery(rest);
        if (!draw.ok || draw.kind !== 'number') {
          await say(
            ctx,
            `🎲 Use:\n` +
            `• *${ctx.prefix}sorteio numero <min> <max>* (ex.: \`${ctx.prefix}sorteio numero 1 100\`)\n` +
            `• *${ctx.prefix}sorteio numero <max>* (ex.: \`${ctx.prefix}sorteio numero 50\`)`,
          );
          return;
        }
        await say(ctx, `🎲 Número sorteado (entre *${draw.min}* e *${draw.max}*): *${draw.result}*`);
        return;
      }

      if (sub === 'item' || sub === 'itens' || sub === 'opcao' || sub === 'opcoes') {
        return globalCommands.sorteioitem(ctx, args.slice(1), rest);
      }

      if (['podio', 'podium', 'pódio'].includes(sub)) {
        return globalCommands.podio(ctx, args.slice(1), rest);
      }

      if (!ctx.isGroup) {
        await say(
          ctx,
          `🎲 O sorteio de membros só funciona em grupos!\n` +
          `• *${ctx.prefix}sorteioitem <op1, op2, ...>* — sorteia uma opção\n` +
          `• *${ctx.prefix}sorteio numero <min> <max>* — sorteia um número`,
        );
        return;
      }

      const reason = input.replace(/\s+/g, ' ').trim();
      const groupCtx = await resolveGroupContext(ctx);
      const members = groupCtx?.members ?? [];
      const chosen = choosePerson(members, 'sorteio');
      if (!chosen) {
        await say(ctx, '⚠️ Não encontrei membros disponíveis para sortear.');
        return;
      }
      const mentionJid = chosen.ids?.find((id) => id.endsWith('@s.whatsapp.net')) ?? chosen.jid;
      const message = reason
        ? `🎲 *Sorteio: ${reason}*\nA pessoa sorteada foi ${mentionText(mentionJid)}!`
        : `🎲 A pessoa sorteada foi ${mentionText(mentionJid)}!`;
      await ctx.transport.sendText(ctx.groupJid, message, [mentionJid]);
    },
    async podio(ctx, args = [], rawText) {
      if (!ctx.isGroup) {
        await say(ctx, `🏆 O pódio só funciona em grupos! Use *${ctx.prefix}podio* dentro de um grupo.`);
        return;
      }
      const groupCtx = await resolveGroupContext(ctx);
      const members = groupCtx?.members ?? [];
      const botIds = new Set(ctx.transport?.getBotIds?.() ?? []);
      const unique = new Map();
      for (const member of members) {
        if (!member?.jid) continue;
        const ids = [member.jid, ...(member.ids ?? [])].filter(Boolean);
        if (ids.some((id) => isBotId(id, botIds))) continue;
        const key = resolveCanonicalId(member.jid);
        if (!unique.has(key)) unique.set(key, member);
      }
      const pool = [...unique.values()];
      if (pool.length < 3) {
        await say(ctx, '⚠️ Preciso de pelo menos 3 membros no grupo para sortear o pódio.');
        return;
      }
      for (let i = pool.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [pool[i], pool[j]] = [pool[j], pool[i]];
      }
      const chosen = pool.slice(0, 3);
      const mentionJid = (member) =>
        member.ids?.find((id) => String(id).endsWith('@s.whatsapp.net')) ?? member.jid;
      const reason = String(rawText ?? args.join(' ')).trim().replace(/\s+/g, ' ');
      const medals = ['🥇', '🥈', '🥉'];
      const ordinals = ['1º', '2º', '3º'];
      const lines = chosen.map((member, index) =>
        `${medals[index]} ${ordinals[index]} lugar — ${mentionText(mentionJid(member))}`);
      const message =
        `🏆 *Pódio sorteado${reason ? `: ${reason}` : ''}!*\n\n${lines.join('\n')}`;
      await ctx.transport.sendText(ctx.groupJid, message, chosen.map(mentionJid));
    },
    async sorteioitem(ctx, args = [], rawText) {
      const input = String(rawText ?? args.join(' ')).trim();
      const draw = parseAndDrawLottery(input);
      if (!draw.ok || draw.kind !== 'item') {
        await say(
          ctx,
          `🎲 Use:\n` +
          `• *${ctx.prefix}sorteioitem pizza, lanche, sushi*\n` +
          `• *${ctx.prefix}sorteioitem azul verde vermelho*`,
        );
        return;
      }
      await say(ctx, `🎲 Entre _${draw.options.join(', ')}_\nResultado: *${draw.result}*!`);
    },
    async enquete(ctx, args = [], rawText) {
      const parsed = parsePollInput(rawText ?? args.join(' '));
      if (!parsed.ok) {
        const msg = parsed.error === 'too_many_options'
          ? '⚠️ A enquete aceita no máximo *12 opções*.'
          : `📊 Use: *${ctx.prefix}enquete Pergunta | Opção 1 | Opção 2 ...*`;
        await say(ctx, msg);
        return;
      }
      if (typeof ctx.transport.sendPoll !== 'function') {
        await say(ctx, '⚠️ Enquetes nativas não estão disponíveis neste transporte.');
        return;
      }
      const sent = await ctx.transport.sendPoll(ctx.groupJid, parsed);
      if (!sent) await say(ctx, '😕 Não consegui criar a enquete. Tente novamente.');
    },
    async moeda(ctx) {
      const side = flipCoin();
      await say(ctx, `🪙 Resultado: *${side}*!`);
    },
    async dado(ctx, args = []) {
      const rolled = rollDice(args[0]);
      if (!rolled.ok) {
        await say(ctx, `🎲 Use: *${ctx.prefix}dado [lados]* (entre 2 e 1000).`);
        return;
      }
      await say(ctx, `🎲 Dado de *${rolled.sides}* lados: *${rolled.result}*!`);
    },
    async jogos(ctx, args = []) {
      const value = args[0]?.toLowerCase();
      if (value !== undefined) {
        if (!ctx.isGroup) return say(ctx, '🔒 Esta configuração só pode ser alterada em um grupo.');
        if (!(await isAdmin(ctx))) return say(ctx, '🔒 Apenas administradores do grupo podem alterar as configurações.');
        if (!['on', 'off'].includes(value)) {
          return say(ctx, `Use *${ctx.prefix}jogos on* ou *${ctx.prefix}jogos off*.`);
        }
        const enabled = value === 'on' ? 1 : 0;
        db.setGroupSettings(
          ctx.groupJid,
          { allow_individual: enabled, coop_admin_only: 0, coop_enabled: enabled },
          ctx.prefix,
        );
        return say(
          ctx,
          value === 'on'
            ? '✅ Todos os jogos liberados neste grupo.'
            : '🚫 Todos os jogos desativados neste grupo.',
        );
      }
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
      const raw = args.map((arg) => arg.trim()).filter(Boolean);
      const normalizedTokens = raw.map((arg) => normalizeForAffinity(arg));
      const groupsIndex = normalizedTokens.findIndex((token) =>
        ['grupos', 'groups', 'group'].includes(token));
      if (groupsIndex >= 0) {
        const requestedGame = raw.filter((_, index) => index !== groupsIndex).join(' ').trim();
        const message = await buildGroupRankingMessage(ctx, requestedGame);
        await say(ctx, message);
        return;
      }
      let scope = 'group';
      const lastNormalized = raw.length ? normalizeForAffinity(raw.at(-1)) : '';
      if (['geral', 'global', 'todos', 'all'].includes(lastNormalized)) {
        scope = 'general';
        raw.pop();
      } else if (['grupo', 'local'].includes(lastNormalized)) {
        raw.pop();
      }
      const requestedGame = raw.join(' ').trim();
      const message = await buildRankingMessage(ctx, requestedGame, scope);
      await say(ctx, message);
    },
    async xp(ctx, args = []) {
      const value = args[0]?.toLowerCase();
      if (value === undefined) {
        const settings = ctx.groupSettings ?? db.getGroupSettings(ctx.groupJid);
        const status = ctx.isGroup
          ? `XP por mensagem neste grupo: *${settings?.xp_enabled ? 'ativado' : 'desativado'}*`
          : 'XP por mensagem é contado apenas em grupos.';
        return say(
          ctx,
          `✨ *Sistema de XP por mensagem*\n${status}\n` +
            `Cada mensagem válida rende 1 XP a cada 7s; subir de nível dá 🪙 500 + (nível × 100) moedas de bônus por nível cruzado.\n` +
            `Use *${ctx.prefix}xp on* ou *${ctx.prefix}xp off* para configurar (admins).\n` +
            `Rankings: *${ctx.prefix}ranking xp* (grupo) e *${ctx.prefix}ranking xp geral*.`,
        );
      }
      if (!ctx.isGroup) return say(ctx, '🔒 Esta configuração só pode ser alterada em um grupo.');
      if (!(await isAdmin(ctx))) return say(ctx, '🔒 Apenas administradores do grupo podem alterar as configurações.');
      if (!['on', 'off'].includes(value)) {
        return say(ctx, `Use *${ctx.prefix}xp on* ou *${ctx.prefix}xp off*.`);
      }
      db.setGroupSettings(ctx.groupJid, { xp_enabled: value === 'on' ? 1 : 0 }, ctx.prefix);
      await say(
        ctx,
        value === 'on'
          ? '✅ XP por mensagem ativado neste grupo (1 XP por mensagem a cada 7s).'
          : '🚫 XP por mensagem desativado neste grupo.',
      );
    },
    async perfil(ctx) {
      const userId = ctx.mentionedJids?.[0] ?? ctx.senderJid;
      const profile = db.getProfile(ctx.groupJid, userId);
      const savedName = profile.user_name?.trim();
      const senderName = userId === ctx.senderJid ? ctx.senderName?.trim() : null;
      const isRawLidName = (value) => userId.endsWith('@lid') && value === jidToNumber(userId);
      const name = [savedName, senderName].find((value) => value && !isRawLidName(value)) || 'Jogador';
      const level = getXpProgress(profile.xp);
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
        `${level.bar} ${level.percent}% • ${level.label} XP`,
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
      const partnerJid = profile.married_to ?? null;
      const partnerProfile = partnerJid ? db.getProfile(ctx.groupJid, partnerJid) : null;
      const partnerRawName = partnerJid
        ? (partnerProfile?.user_name?.trim() || displayNameFor(ctx, partnerJid))
        : null;
      const partnerName = partnerJid && partnerRawName && !(partnerJid.endsWith('@lid') && partnerRawName === jidToNumber(partnerJid))
        ? partnerRawName
        : (partnerJid ? 'Parceiro(a)' : null);
      if (partnerJid) {
        details.push('', `💍 Casado(a) com @${jidToNumber(partnerJid)}`);
      }
      const message = formatMention(userId, details.join('\n'), '👤 Perfil');
      if (partnerJid && !message.mentions.includes(partnerJid)) {
        message.mentions.push(partnerJid);
      }
      const avatarBufferOrUrl = await resolveProfileAvatar(ctx, userId, 'perfil');
      try {
        const card = await generateProfileCard({
          name,
          avatarBufferOrUrl,
          level: level.level,
          title: getLevelTitle(level.level),
          xp: profile.xp,
          xpPercent: level.percent,
          coins: profile.coins,
          wins: profile.totalWins,
          bio: profile.bio,
          backgroundId: profile.equipped_bg,
          frameId: profile.equipped_frame,
          themeId: hasThemeAccess(ctx, db, profile.equipped_theme, userId)
            ? profile.equipped_theme
            : DEFAULT_THEME_ID,
          isMarried: Boolean(partnerJid),
          partnerName,
        });
        await ctx.transport.sendImage(ctx.groupJid, card, message.text, message.mentions);
      } catch (error) {
        log.warn(`[${ctx.groupJid}] falha ao gerar card do perfil; usando avatar padrão (${errMsg(error)}).`);
        await ctx.transport.sendImage(ctx.groupJid, DEFAULT_AVATAR, message.text, message.mentions);
      }
    },
    async casar(ctx) {
      const targetJid = ctx.mentionedJids?.[0] ?? ctx.repliedJid ?? null;
      if (!targetJid) {
        await say(ctx, `💍 Use: *${ctx.prefix}casar @pessoa* (ou responda à mensagem dela). Custo: *${MARRIAGE_COST} moedas* de cada um — grátis se um dos dois tiver VIP 💎.`);
        return;
      }
      const botIds = new Set(ctx.transport?.getBotIds?.() ?? []);
      if (botIds.has(targetJid)) {
        const ownerName = await resolveOwnerName(ctx);
        await say(
          ctx,
          `😂 Ei, calma lá! Eu já sou casado e 100% fiel ao meu dono${ownerName ? ` *${ownerName}*` : ''}! 💍`,
        );
        return;
      }
      const proposerCanonical = resolveCanonicalId(ctx.senderJid);
      const targetCanonical = resolveCanonicalId(targetJid);
      if (proposerCanonical === targetCanonical) {
        await say(ctx, '😅 Você não pode se casar consigo mesmo!');
        return;
      }
      const existingProposer = db.getMarriage?.(ctx.senderJid);
      const proposerExtra = db.getExtraMarriage?.(ctx.senderJid);
      if (existingProposer && !onlyOfficialBotMarriage(ctx.senderJid, botIds)) {
        const partner = proposerExtra?.partner_jid ?? existingProposer.partner_jid;
        await ctx.transport.sendText(
          ctx.groupJid,
          `💍 Você já é casado(a) com @${jidToNumber(partner)}! Use *${ctx.prefix}divorcio* antes de pedir outra pessoa em casamento.`,
          [partner],
        );
        return;
      }
      const existingTarget = db.getMarriage?.(targetJid);
      const targetExtra = db.getExtraMarriage?.(targetJid);
      if (existingTarget && !onlyOfficialBotMarriage(targetJid, botIds)) {
        const partner = targetExtra?.partner_jid ?? existingTarget.partner_jid;
        await ctx.transport.sendText(
          ctx.groupJid,
          `💔 @${jidToNumber(targetJid)} já é casado(a) com @${jidToNumber(partner)}!`,
          [targetJid, partner],
        );
        return;
      }
      const freeMarriage = userHasVipAccess(ctx, ctx.senderJid)
        || userHasVipAccess(ctx, targetJid);
      if (!freeMarriage) {
        const proposerCoins = db.getProfile(ctx.groupJid, ctx.senderJid).coins ?? 0;
        const targetCoins = db.getProfile(ctx.groupJid, targetJid).coins ?? 0;
        const missing = [];
        if (proposerCoins < MARRIAGE_COST) {
          missing.push(`@${jidToNumber(ctx.senderJid)} tem *${proposerCoins}* moedas`);
        }
        if (targetCoins < MARRIAGE_COST) {
          missing.push(`@${jidToNumber(targetJid)} tem *${targetCoins}* moedas`);
        }
        if (missing.length) {
          await ctx.transport.sendText(
            ctx.groupJid,
            `💸 Para casar sem VIP, cada um precisa de *${MARRIAGE_COST} moedas*!\n` +
            `Saldo insuficiente: ${missing.join(' e ')}.\n` +
            `💎 Com VIP, o casamento sai grátis para os dois, independentemente do saldo.`,
            [ctx.senderJid, targetJid],
          );
          return;
        }
      }

      const proposalKey = `${ctx.groupJid}|${targetCanonical}`;
      const previous = pendingProposals.get(proposalKey);
      if (previous) {
        clearTimeout(previous.timer);
        if (previous.messageId) pendingProposals.delete(`msg:${previous.messageId}`);
      }

      const costLine = freeMarriage
        ? `💎 *Casamento VIP:* grátis para os dois (nenhuma moeda será descontada).\n`
        : `Custo: *${MARRIAGE_COST} moedas* de cada um.\n`;
      const proposalText =
        `💍 *PEDIDO DE CASAMENTO!* 💍\n\n` +
        `@${jidToNumber(ctx.senderJid)} está pedindo @${jidToNumber(targetJid)} em casamento!\n` +
        costLine +
        `Bônus: *+10% de XP* quando interagirem no mesmo grupo!\n\n` +
        `@${jidToNumber(targetJid)}, responda com *${ctx.prefix}aceitar @${jidToNumber(ctx.senderJid)}* ` +
        `ou reaja com 👍 / 💍 / ❤️ nesta mensagem.\n` +
        `⏱️ Tempo limite: *60 segundos*.`;
      let messageKey = null;
      if (typeof ctx.transport.sendTextAndGetKey === 'function') {
        const res = await ctx.transport.sendTextAndGetKey(ctx.groupJid, proposalText, [ctx.senderJid, targetJid]);
        if (res && typeof res === 'object') messageKey = res;
      } else {
        await ctx.transport.sendText(ctx.groupJid, proposalText, [ctx.senderJid, targetJid]);
      }

      const proposal = {
        groupJid: ctx.groupJid,
        proposerJid: ctx.senderJid,
        proposerCanonical,
        targetJid,
        targetCanonical,
        messageId: messageKey?.id ?? null,
        proposalKey,
        transport: ctx.transport,
        freeMarriage,
        timer: null,
      };
      proposal.timer = setTimeout(() => {
        if (pendingProposals.get(proposalKey) !== proposal) return;
        pendingProposals.delete(proposalKey);
        if (proposal.messageId) pendingProposals.delete(`msg:${proposal.messageId}`);
        Promise.resolve(proposal.transport.sendText(
          proposal.groupJid,
          `⏱️ O pedido de casamento de @${jidToNumber(proposal.proposerJid)} para @${jidToNumber(proposal.targetJid)} expirou sem resposta.`,
          [proposal.proposerJid, proposal.targetJid],
        )).catch((error) => log.error(`falha ao avisar expiração de casamento: ${errMsg(error)}`));
      }, marriageLimitMs);
      proposal.timer.unref?.();

      pendingProposals.set(proposalKey, proposal);
      if (proposal.messageId) pendingProposals.set(`msg:${proposal.messageId}`, proposal);
    },
    async aceitar(ctx) {
      const targetCanonical = resolveCanonicalId(ctx.senderJid);
      const duel = pendingDuels.get(`${ctx.groupJid}|${targetCanonical}`);
      if (duel) {
        const mentioned = ctx.mentionedJids?.[0] ?? null;
        if (mentioned && resolveCanonicalId(mentioned) !== resolveCanonicalId(duel.challengerJid)) {
          await say(ctx, `⚔️ Seu desafio x1 pendente atual é de @${jidToNumber(duel.challengerJid)}.`);
          return;
        }
        await acceptPendingDuel(ctx, duel);
        return;
      }
      const proposal = pendingProposals.get(`${ctx.groupJid}|${targetCanonical}`);
      if (!proposal) {
        await say(ctx, '💍 Não há nenhum pedido de casamento pendente para você neste grupo.');
        return;
      }
      const mentioned = ctx.mentionedJids?.[0] ?? null;
      if (mentioned && resolveCanonicalId(mentioned) !== proposal.proposerCanonical) {
        await say(ctx, `💍 Seu pedido pendente atual é de @${jidToNumber(proposal.proposerJid)}.`);
        return;
      }
      await finalizeMarriageProposal(ctx, proposal);
    },
    async divorcio(ctx) {
      const freeDivorce = userHasVipAccess(ctx, ctx.senderJid);
      const result = db.divorceUser(ctx.senderJid, freeDivorce ? 0 : DIVORCE_COST);
      if (!result.ok) {
        if (result.reason === 'not_married') {
          await say(ctx, '🤔 Você não está casado(a) no momento.');
          return;
        }
        if (result.reason === 'cannot_divorce_bot') {
          await say(ctx, '💍 Nem pense nisso! Nosso casamento com o dono é eterno e inquebrável! ❤️');
          return;
        }
        if (result.reason === 'insufficient_funds') {
          await say(
            ctx,
            `💸 O divórcio custa *${DIVORCE_COST} moedas* para quem não é VIP. Você tem apenas *${result.balance}*.\n` +
            `💎 Usuários VIP se divorciam de graça.`,
          );
          return;
        }
        await say(ctx, '⚠️ Não foi possível concluir o divórcio agora.');
        return;
      }
      const divorceFee = result.cost > 0
        ? `*${result.cost} moedas*`
        : 'grátis (benefício VIP 💎)';
      await ctx.transport.sendText(
        ctx.groupJid,
        `💔 *DIVÓRCIO REALIZADO!*\n\n` +
        `@${jidToNumber(ctx.senderJid)} se divorciou de @${jidToNumber(result.partner_jid)}.\n` +
        `Taxa paga: ${divorceFee}. Ambos agora estão solteiros globalmente.`,
        [ctx.senderJid, result.partner_jid],
      );
    },
    async ship(ctx, args = [], rawText) {
      const inputText = String(rawText ?? args.join(' ')).trim();
      const uniqueJids = (ids = []) => {
        const seen = new Set();
        const out = [];
        for (const jid of ids) {
          if (!jid) continue;
          const canonical = resolveCanonicalId(jid);
          if (seen.has(canonical)) continue;
          seen.add(canonical);
          out.push(jid);
        }
        return out;
      };
      const jidParty = (jid) => ({
        kind: 'jid',
        jid,
        canonical: resolveCanonicalId(jid),
      });
      const cleanName = (value) => String(value ?? '')
        .trim()
        .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      const resolveTextParty = async (rawName) => {
        const name = cleanName(rawName);
        if (!name) return null;
        try {
          const groupContext = await resolveGroupContext(ctx);
          const members = groupContext?.members ?? [];
          const matches = members.filter((member) => memberMatchesReference(member, name));
          const unique = new Map();
          for (const member of matches) {
            unique.set(resolveCanonicalId(member.jid), member);
          }
          if (unique.size === 1) {
            const [member] = unique.values();
            return {
              kind: 'jid',
              jid: member.jid,
              canonical: resolveCanonicalId(member.jid),
              rawName: name,
            };
          }
        } catch {
          // sem metadados do grupo: cai no nome informado como texto
        }
        const key = normalizeNameKey(name) || name.toLowerCase();
        return {
          kind: 'text',
          jid: `ship:text:${key}`,
          canonical: `ship:text:${key}`,
          rawName: name,
        };
      };

      const mentioned = uniqueJids(ctx.mentionedJids ?? []);
      let partyA = null;
      let partyB = null;
      if (mentioned.length >= 2) {
        partyA = jidParty(mentioned[0]);
        partyB = jidParty(mentioned[1]);
      } else if (mentioned.length === 1) {
        partyA = jidParty(ctx.senderJid);
        partyB = jidParty(mentioned[0]);
      } else if (inputText) {
        const parts = parseShipTextArgs(inputText);
        if (parts.length >= 2) {
          const [first, second] = await Promise.all([
            resolveTextParty(parts[0]),
            resolveTextParty(parts[1]),
          ]);
          if (first && second) {
            partyA = first;
            partyB = second;
          }
        } else if (parts[0]) {
          partyA = jidParty(ctx.senderJid);
          partyB = await resolveTextParty(parts[0]);
        }
      } else if (ctx.repliedJid) {
        partyA = jidParty(ctx.senderJid);
        partyB = jidParty(ctx.repliedJid);
      }
      if (!partyA || !partyB) {
        await say(
          ctx,
          `💘 Use: *${ctx.prefix}ship @pessoa*, *${ctx.prefix}ship @pessoa1 @pessoa2* ` +
          `ou *${ctx.prefix}ship Nome1 e Nome2* (também funciona *${ctx.prefix}ship Nome* para shippar você com alguém).`,
        );
        return;
      }
      if (partyA.canonical === partyB.canonical) {
        await say(
          ctx,
          `💘 Não dá para shippar a mesma pessoa duas vezes! ` +
          `Marque outra pessoa ou use *${ctx.prefix}ship Nome1 e Nome2*.`,
        );
        return;
      }

      const canonicalA = partyA.canonical;
      const canonicalB = partyB.canonical;
      const botIds = new Set(ctx.transport?.getBotIds?.() ?? []);
      const isBot = (jid) => Boolean(jid) && (
        botIds.has(jid)
        || botIds.has(resolveCanonicalId(jid))
        || Boolean(db.isBotJid?.(jid))
      );
      const isOwnerAndBot = partyA.kind === 'jid' && partyB.kind === 'jid' && (
        (isOwnerId(partyA.jid) && isBot(partyB.jid))
        || (isOwnerId(partyB.jid) && isBot(partyA.jid))
      );
      const married = (partyA.kind === 'jid' && partyB.kind === 'jid' && (
        Boolean(db.areMarried?.(partyA.jid, partyB.jid))
        || (isBot(partyA.jid) && isOwnerId(partyB.jid))
      )) || isOwnerAndBot;
      const percent = calculateShipPercent(canonicalA, canonicalB, { married });
      const tier = getShipTier(percent);

      const profileA = partyA.kind === 'jid' ? db.getProfile(ctx.groupJid, partyA.jid) : null;
      const profileB = partyB.kind === 'jid' ? db.getProfile(ctx.groupJid, partyB.jid) : null;
      const resolveLabel = (party, prof) => {
        if (party.rawName) return party.rawName;
        const jid = party.jid;
        const sameAsSender = resolveCanonicalId(jid) === resolveCanonicalId(ctx.senderJid);
        const candidate = prof?.user_name?.trim()
          || (sameAsSender ? ctx.senderName?.trim() : null)
          || displayNameFor(ctx, jid);
        if (candidate && !(jid.endsWith('@lid') && candidate === jidToNumber(jid))) return candidate;
        return `@${jidToNumber(jid)}`;
      };
      let nameA = resolveLabel(partyA, profileA);
      let nameB = resolveLabel(partyB, profileB);
      // Pessoas diferentes podem ter o mesmo nome de exibição: evita repetir o nome no card.
      if (normalizeNameKey(nameA) === normalizeNameKey(nameB)) {
        if (partyB.kind === 'jid') {
          nameB = `${nameB} (@${jidToNumber(partyB.jid)})`;
        } else if (partyA.kind === 'jid') {
          nameA = `${nameA} (@${jidToNumber(partyA.jid)})`;
        } else {
          nameB = `${nameB} (2)`;
        }
      }
      const mentionJids = uniqueJids([
        partyA.kind === 'jid' ? partyA.jid : null,
        partyB.kind === 'jid' ? partyB.jid : null,
      ].filter(Boolean));
      const mentionLine = mentionJids.map((jid) => `@${jidToNumber(jid)}`).join(' + ');
      const caption =
        `💘 *SHIP!* 💘\n\n` +
        `${nameA} + ${nameB}\n` +
        `${mentionLine ? `${mentionLine} = ` : ''}*${percent}%*\n` +
        `Classificação: *${tier.label}*` +
        (married ? '\n💍 _Casal oficial — amor eterno 100%!_' : '');

      try {
        const [avatarA, avatarB] = await Promise.all([
          partyA.kind === 'jid'
            ? resolveProfileAvatar(ctx, partyA.jid, 'ship')
            : Promise.resolve(DEFAULT_AVATAR),
          partyB.kind === 'jid'
            ? resolveProfileAvatar(ctx, partyB.jid, 'ship')
            : Promise.resolve(DEFAULT_AVATAR),
        ]);
        const card = await generateShipCard({
          nameA,
          nameB,
          avatarA,
          avatarB,
          percent,
          married,
        });
        await ctx.transport.sendImage(ctx.groupJid, card, caption, mentionJids);
      } catch (error) {
        log.warn(`[${ctx.groupJid}] falha ao gerar card de ship; enviando texto (${errMsg(error)}).`);
        await ctx.transport.sendText(ctx.groupJid, caption, mentionJids);
      }
    },
    async bio(ctx, args = [], rawText) {
      const currentBio = db.getBio(ctx.groupJid, ctx.senderJid);
      const text = (rawText ?? args.join(' ')).trim();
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
      const characters = Array.from(
        bioGraphemeSegmenter.segment(text),
        ({ segment }) => segment,
      );
      const value = characters.slice(0, 60).join('');
      db.setBio(ctx.groupJid, ctx.senderJid, value);
      await say(
        ctx,
        characters.length > 60
          ? '✅ Bio salva com o limite de 60 caracteres.'
          : '✅ Bio salva e aparecerá no seu card de perfil.',
      );
    },
    async vip(ctx, args = []) {
      const sub = String(args[0] ?? '').trim().toLowerCase();
      if (sub === 'status') {
        await say(ctx, await vipStatusText(ctx));
        return;
      }
      if (sub === 'lista') {
        await vipListUsers(ctx, 'vip');
        return;
      }
      if (sub === 'grupos') {
        await vipListGroups(ctx);
        return;
      }
      if (sub === 'gastos') {
        const data = vipGastosData();
        await vipSend(ctx, data.text, data.mentions);
        return;
      }
      if (sub === 'cooldown') {
        await vipAdjustCooldown(ctx, args.slice(1));
        return;
      }
      const ids = senderIds(ctx);
      const userVip = resolveUserVip(db, ids);
      const groupVip = ctx.isGroup ? resolveVipGroup(db, ctx.groupJid) : null;
      const groupMember = Boolean(groupVip?.active && isGroupSlotMember(db, groupVip, ids));
      const active = Boolean(isVip(ctx, db) || groupMember);
      let planLine;
      if (groupMember) planLine = 'Plano atual: *VIP Grupo*';
      else if (userVip?.active) planLine = `Plano atual: *${userVip.tier === 'vip+' ? 'VIP+' : 'VIP'}*`;
      else if (isOwner(ctx)) planLine = 'Plano atual: *Dono do bot*';
      else planLine = 'Plano atual: *Gratuito*';
      await say(
        ctx,
        `💎 *VIP do Pisholau*\n` +
          `Planos:\n` +
          `• *VIP* (amigo/cortesia): benefícios de perfil e temas, IA nos 3 modelos Groq gratuitos;\n` +
          `• *VIP+*: cota diária individual de DeepSeek (padrão R$ 0,05/dia) e fallback Groq com 4 modelos (3 grátis + 1 pago);\n` +
          `• *VIP Grupo*: cota compartilhada de DeepSeek (padrão R$ 0,25/dia), até 5 slots e fallback Groq com 4 modelos (3 grátis + 1 pago).\n\n` +
          `Concessão:\n` +
          `• O dono do bot concede VIP amigo com *${ctx.prefix}darvip*;\n` +
          `• O responsável de um VIP Grupo adiciona pessoas aos slots com *${ctx.prefix}darvip*.\n\n` +
          `Benefícios atuais:\n` +
          `• Casar com *${ctx.prefix}casar* de graça com qualquer pessoa, sem exigir saldo de nenhum dos dois;\n` +
          `• Divorciar com *${ctx.prefix}divorcio* de graça (a taxa de ${DIVORCE_COST} moedas só vale para quem não é VIP);\n` +
          `• Resgatar/equipar grátis qualquer tema da loja;\n` +
          `• Foto de perfil personalizada com *${ctx.prefix}foto* e background personalizado com *${ctx.prefix}bg*.\n\n` +
          `${planLine}\n` +
          `Seu VIP: *${active ? 'ativo ✅' : 'inativo 🔒'}*`,
      );
    },
    async foto(ctx) {
      if (!isVip(ctx, db)) {
        await say(ctx, '🔒 Este comando é exclusivo para usuários VIP.');
        return;
      }
      if (typeof ctx.transport.downloadImage !== 'function') {
        await say(ctx, '⚠️ O download de imagens não está disponível neste transporte.');
        return;
      }
      let imageBuffer;
      try {
        imageBuffer = await ctx.transport.downloadImage(ctx.msg);
      } catch (error) {
        log.error(`[${ctx.groupJid}] falha ao baixar foto VIP: ${errMsg(error)}`);
        await say(ctx, '⚠️ Não consegui baixar essa imagem. Tente enviá-la novamente ou responda à imagem com o comando.');
        return;
      }
      if (!imageBuffer) {
        await say(ctx, `📸 Envie uma imagem com *${ctx.prefix}foto* ou responda a uma imagem com esse comando.`);
        return;
      }
      const rawPhoto = Buffer.isBuffer(imageBuffer)
        ? imageBuffer
        : imageBuffer instanceof Uint8Array ? Buffer.from(imageBuffer) : null;
      if (!rawPhoto?.length) {
        await say(ctx, '⚠️ Não consegui ler essa imagem. Envie uma imagem válida e tente novamente.');
        return;
      }
      if (rawPhoto.length > MAX_VIP_PHOTO_INPUT_SIZE) {
        await say(ctx, '⚠️ Essa imagem é grande demais. Envie uma imagem de até 16 MB.');
        return;
      }
      try {
        const image = await loadImage(rawPhoto);
        if (!Number.isFinite(image.width) || !Number.isFinite(image.height)
          || image.width <= 0 || image.height <= 0) {
          throw new Error('dimensões inválidas da imagem');
        }
        const maxSide = 512;
        const scale = Math.min(1, maxSide / Math.max(image.width, image.height));
        const width = Math.max(1, Math.round(image.width * scale));
        const height = Math.max(1, Math.round(image.height * scale));
        const canvas = createCanvas(width, height);
        canvas.getContext('2d').drawImage(image, 0, 0, width, height);
        const png = canvas.toBuffer('image/png');
        await mkdir(vipPhotoDirectory, { recursive: true });
        for (const userId of vipPhotoIdsFor(ctx)) {
          await writeFile(vipPhotoPath(userId), png);
        }
        await say(ctx, '✅ Sua foto de perfil personalizada foi salva e já aparece nos cards do bot.');
      } catch (error) {
        log.error(`[${ctx.groupJid}] falha ao salvar foto VIP: ${errMsg(error)}`);
        await say(ctx, '⚠️ Não consegui processar essa imagem. Envie uma imagem válida e tente novamente.');
      }
    },
    async bg(ctx) {
      if (!isVip(ctx, db)) {
        await say(ctx, '🔒 Este comando é exclusivo para usuários VIP.');
        return;
      }
      if (typeof ctx.transport.downloadImage !== 'function') {
        await say(ctx, '⚠️ O download de imagens não está disponível neste transporte.');
        return;
      }

      let imageBuffer;
      try {
        imageBuffer = await ctx.transport.downloadImage(ctx.msg);
      } catch (error) {
        log.error(`[${ctx.groupJid}] falha ao baixar imagem do background VIP: ${errMsg(error)}`);
        await say(ctx, '⚠️ Não consegui baixar essa imagem. Tente enviá-la novamente ou responda à imagem com o comando.');
        return;
      }
      if (!imageBuffer) {
        await say(ctx, `🖼️ Envie uma imagem com *${ctx.prefix}bg* ou responda a uma imagem com esse comando.`);
        return;
      }

      try {
        const image = await loadImage(imageBuffer);
        const scale = Math.min(1, MAX_BACKGROUND_SIZE / image.width);
        const width = Math.max(1, Math.round(image.width * scale));
        const scaledHeight = Math.max(1, Math.round(image.height * scale));
        // Imagens muito altas: corta pelo centro (o card já recorta pelo centro).
        const height = Math.min(scaledHeight, MAX_BACKGROUND_SIZE);
        const canvas = createCanvas(width, height);
        canvas.getContext('2d').drawImage(image, 0, Math.round((height - scaledHeight) / 2), width, scaledHeight);
        const png = canvas.toBuffer('image/png');
        const backgroundId = `custom-${ctx.senderJid.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
        await mkdir(BACKGROUNDS_DIR, { recursive: true });
        await writeFile(path.join(BACKGROUNDS_DIR, `${backgroundId}.png`), png);
        db.setEquippedBg(ctx.groupJid, ctx.senderJid, backgroundId);
        await say(ctx, '✅ Seu background personalizado foi salvo e equipado no perfil.');
      } catch (error) {
        log.error(`[${ctx.groupJid}] falha ao salvar background VIP: ${errMsg(error)}`);
        await say(ctx, '⚠️ Não consegui processar essa imagem. Envie uma imagem válida e tente novamente.');
      }
    },
    async darvip(ctx, args = []) {
      const target = vipResolveTargetUser(ctx, args, 0);
      const groupVip = ctx.isGroup ? db.getVipGroup(ctx.groupJid) : null;
      const activeGroup = groupVip && isVipGroupActive(groupVip);
      if (activeGroup) {
        const botOwner = isOwner(ctx);
        const groupOwner = vipIsGroupOwner(ctx, groupVip);
        if (!botOwner && !groupOwner) {
          await say(ctx, '🔒 Apenas o dono do grupo VIP ou o dono do bot pode adicionar slots.');
          return;
        }
        if (!target) {
          await say(ctx, `⚠️ Mencione alguém ou responda a mensagem: *${ctx.prefix}darvip @pessoa*.`);
          return;
        }
        const result = db.addVipSlot(ctx.groupJid, target.jid, {
          grantedBy: ctx.senderJid,
          ignoreLimit: botOwner,
        });
        if (result.reason === 'already_slot') {
          await ctx.transport.sendText(
            ctx.groupJid,
            `ℹ️ ${vipMention(target.jid)} já está nos slots do VIP Grupo (${result.slotCount}/${result.maxSlots}).`,
            [target.jid],
          );
          return;
        }
        if (result.reason === 'limit_reached') {
          await say(ctx, `⚠️ Limite de slots do VIP Grupo atingido (${result.slotCount}/${result.maxSlots}).`);
          return;
        }
        if (result.reason === 'group_expired' || result.reason === 'group_inactive') {
          await say(ctx, '⚠️ Este VIP Grupo está inativo ou vencido.');
          return;
        }
        if (!result.ok) {
          await say(ctx, '⚠️ Não foi possível adicionar ao VIP Grupo.');
          return;
        }
        await ctx.transport.sendText(
          ctx.groupJid,
          `💎 VIP Grupo ativado para ${vipMention(target.jid)} (${result.slotCount}/${result.maxSlots} slots).`,
          [target.jid],
        );
        return;
      }
      if (!isOwner(ctx)) {
        await say(ctx, '🔒 Apenas o dono do bot pode conceder VIP.');
        return;
      }
      if (!target) {
        await say(ctx, `⚠️ Mencione alguém ou informe JID/LID: *${ctx.prefix}darvip @pessoa [dias|diasd]*.`);
        return;
      }
      const rawDuration = args[target.nextIndex];
      let days = null;
      if (rawDuration !== undefined && rawDuration !== null && String(rawDuration).trim() !== '') {
        const durationToken = String(rawDuration).trim();
        const match = durationToken.match(/^(\d+)d?$/i);
        const parsed = match ? Number(match[1]) : NaN;
        if (!Number.isSafeInteger(parsed) || parsed <= 0) {
          await say(ctx, '⚠️ A duração deve ser um número inteiro de dias maior que zero (ex.: 30 ou 30d). Omita para VIP vitalício.');
          return;
        }
        days = parsed;
      }
      db.addVip(target.jid, {
        tier: 'vip',
        ...(days !== null ? { days } : {}),
        dailyBudgetBrl: 0,
        grantedBy: ctx.senderJid,
      });
      await ctx.transport.sendText(
        ctx.groupJid,
        days !== null
          ? `💎 VIP ativado para ${vipMention(target.jid)} por ${days} dias (VIP amigo).`
          : `💎 VIP vitalício ativado para ${vipMention(target.jid)} (VIP amigo, sem expiração).`,
        [target.jid],
      );
    },
    async remvip(ctx, args = []) {
      if (!isOwner(ctx)) {
        await say(ctx, '🔒 Apenas o dono do bot pode remover VIP.');
        return;
      }
      const target = vipResolveTargetUser(ctx, args, 0);
      if (!target) {
        await say(ctx, `⚠️ Mencione alguém: *${ctx.prefix}remvip @pessoa*.`);
        return;
      }
      if (db.removeVip(target.jid)) {
        await ctx.transport.sendText(
          ctx.groupJid,
          `✅ VIP removido de @${jidToNumber(target.jid)}.`,
          [target.jid],
        );
      } else {
        await say(ctx, 'ℹ️ Esse usuário não tinha VIP ativo.');
      }
    },
    async vipgrupo(ctx, args = []) {
      if (!isOwner(ctx)) {
        await say(ctx, '🔒 Apenas o dono do bot pode configurar VIP Grupo.');
        return;
      }
      const settings = getVipSettings();
      const target = vipResolveTargetUser(ctx, args, 0);
      if (!target) {
        await say(
          ctx,
          `⚠️ Uso: *${ctx.prefix}vipgrupo <@responsavel|jid> [group_jid] [dias=30] [max_slots=5]*.`,
        );
        return;
      }
      let next = target.nextIndex;
      let groupJid = null;
      const groupToken = String(args[next] ?? '').trim().replace(/^@/, '');
      if (groupToken && /@g\.us$/i.test(groupToken)) {
        groupJid = groupToken;
        next++;
      } else if (ctx.isGroup) {
        groupJid = ctx.groupJid;
      }
      if (!groupJid || !/@g\.us$/i.test(groupJid)) {
        await say(
          ctx,
          `⚠️ Informe o JID do grupo: *${ctx.prefix}vipgrupo <@responsavel|jid> <group_jid> [dias] [max_slots]*.`,
        );
        return;
      }
      const days = vipParsePositiveInt(args[next], settings.vipGroupDefaultDays);
      if (days === null) {
        await say(ctx, '⚠️ Os dias devem ser um número inteiro maior que zero.');
        return;
      }
      const maxSlots = vipParsePositiveInt(args[next + 1], settings.vipGroupDefaultMaxSlots);
      if (maxSlots === null) {
        await say(ctx, '⚠️ O máximo de slots deve ser um número inteiro maior que zero.');
        return;
      }
      const existing = db.getVipGroup(groupJid);
      const groupName = await vipGroupDisplayName(ctx, groupJid) ?? existing?.group_name ?? null;
      const group = db.upsertVipGroup({
        groupJid,
        groupName,
        ownerJid: target.jid,
        days,
        maxSlots,
        grantedBy: ctx.senderJid,
      });
      await ctx.transport.sendText(
        ctx.groupJid,
        `✅ *VIP Grupo ${existing ? 'atualizado' : 'ativado'}!*\n` +
          `Grupo: \`${group.group_jid}\`${group.group_name ? ` (${group.group_name})` : ''}\n` +
          `Responsável: ${vipMention(group.owner_jid)}\n` +
          `Validade: ${days} dias (até ${vipExpiryLabel(group.expires_at)})\n` +
          `Slots: até ${group.max_slots} (dono ocupa o slot 1)\n` +
          `Cota: ${formatBrl(group.daily_budget_brl)}/dia · Cooldowns: ${group.user_cooldown_sec}s/usuário + ${group.group_cooldown_sec}s/grupo`,
        [target.jid],
      );
    },
    async darvipplus(ctx, args = []) {
      if (!isOwner(ctx)) {
        await say(ctx, '🔒 Apenas o dono do bot pode conceder VIP+.');
        return;
      }
      const settings = getVipSettings();
      const target = vipResolveTargetUser(ctx, args, 0);
      if (!target) {
        await say(ctx, `⚠️ Uso: *${ctx.prefix}darvipplus <@usuario|jid> [dias=30] [cota_dia=0.05]*.`);
        return;
      }
      const days = vipParsePositiveInt(args[target.nextIndex], settings.vipFriendDefaultDays);
      if (days === null) {
        await say(ctx, '⚠️ Os dias devem ser um número inteiro maior que zero.');
        return;
      }
      const budget = vipParseBudget(args[target.nextIndex + 1], settings.vipPlusDailyBudgetBrl);
      if (budget === null) {
        await say(ctx, '⚠️ A cota diária deve ser um número válido (ex.: 0.05).');
        return;
      }
      db.addVip(target.jid, {
        tier: 'vip+',
        days,
        dailyBudgetBrl: budget,
        grantedBy: ctx.senderJid,
      });
      await ctx.transport.sendText(
        ctx.groupJid,
        `💎 VIP+ ativado para ${vipMention(target.jid)} por ${days} dias — ` +
          `cota diária de ${formatBrl(budget)}.`,
        [target.jid],
      );
    },
    async listavip(ctx) {
      await vipListUsers(ctx, 'vip');
    },
    async listavipplus(ctx) {
      await vipListUsers(ctx, 'vip+');
    },
    async listavipgrupo(ctx) {
      await vipListGroups(ctx);
    },
    async removervip(ctx, args = []) {
      if (!isOwner(ctx)) {
        await say(ctx, '🔒 Apenas o dono do bot pode remover VIP.');
        return;
      }
      const token = String(args[0] ?? '').trim();
      if (!token) {
        await say(ctx, `⚠️ Uso: *${ctx.prefix}removervip <numero|jid>*.`);
        return;
      }
      let targetJid = null;
      if (/^\d+$/.test(token)) {
        targetJid = db.listVipUsers('vip')[Number(token) - 1]?.user_jid ?? null;
        if (!targetJid) {
          await say(ctx, '⚠️ Número não encontrado na lista VIP.');
          return;
        }
      } else {
        targetJid = vipParseJidToken(token);
        if (!targetJid) {
          await say(ctx, `⚠️ Informe o número da lista ou um JID/LID: *${ctx.prefix}removervip <numero|jid>*.`);
          return;
        }
      }
      if (db.removeVipTier(targetJid, 'vip')) {
        await ctx.transport.sendText(
          ctx.groupJid,
          `✅ VIP removido de @${jidToNumber(targetJid)}.`,
          [targetJid],
        );
      } else {
        await say(ctx, 'ℹ️ Esse usuário não estava na lista VIP.');
      }
    },
    async removervipplus(ctx, args = []) {
      if (!isOwner(ctx)) {
        await say(ctx, '🔒 Apenas o dono do bot pode remover VIP+.');
        return;
      }
      const token = String(args[0] ?? '').trim();
      if (!token) {
        await say(ctx, `⚠️ Uso: *${ctx.prefix}removervipplus <numero|jid>*.`);
        return;
      }
      let targetJid = null;
      if (/^\d+$/.test(token)) {
        targetJid = db.listVipUsers('vip+')[Number(token) - 1]?.user_jid ?? null;
        if (!targetJid) {
          await say(ctx, '⚠️ Número não encontrado na lista VIP+.');
          return;
        }
      } else {
        targetJid = vipParseJidToken(token);
        if (!targetJid) {
          await say(ctx, `⚠️ Informe o número da lista ou um JID/LID: *${ctx.prefix}removervipplus <numero|jid>*.`);
          return;
        }
      }
      if (db.removeVipTier(targetJid, 'vip+')) {
        await ctx.transport.sendText(
          ctx.groupJid,
          `✅ VIP+ removido de @${jidToNumber(targetJid)}.`,
          [targetJid],
        );
      } else {
        await say(ctx, 'ℹ️ Esse usuário não estava na lista VIP+.');
      }
    },
    async removervipgrupo(ctx, args = []) {
      if (!isOwner(ctx)) {
        await say(ctx, '🔒 Apenas o dono do bot pode remover VIP Grupo.');
        return;
      }
      const token = String(args[0] ?? '').trim();
      if (!token) {
        await say(
          ctx,
          `⚠️ Uso: *${ctx.prefix}removervipgrupo <numero_do_grupo|group_jid> [numero_do_slot|user_jid]*.`,
        );
        return;
      }
      const group = vipResolveGroupRef(token);
      if (!group) {
        await say(ctx, '⚠️ VIP Grupo não encontrado.');
        return;
      }
      const slotToken = String(args[1] ?? '').trim();
      if (!slotToken) {
        db.removeVipGroup(group.group_jid);
        await say(ctx, `✅ VIP Grupo removido: \`${group.group_jid}\`.`);
        return;
      }
      const fresh = db.getVipGroup(group.group_jid);
      const slots = fresh?.slots ?? [];
      let slotUserJid = null;
      if (/^\d+$/.test(slotToken)) {
        slotUserJid = slots[Number(slotToken) - 1]?.user_jid ?? null;
        if (!slotUserJid) {
          await say(ctx, '⚠️ Número de slot não encontrado.');
          return;
        }
      } else {
        slotUserJid = vipParseJidToken(slotToken);
        if (!slotUserJid) {
          await say(ctx, `⚠️ Informe o número do slot ou o JID/LID do usuário.`);
          return;
        }
      }
      const result = db.removeVipSlot(group.group_jid, slotUserJid);
      if (result.ok) {
        await ctx.transport.sendText(
          ctx.groupJid,
          `✅ Slot removido do VIP Grupo \`${group.group_jid}\`: @${jidToNumber(result.userJid)}.`,
          [slotUserJid],
        );
        return;
      }
      if (result.reason === 'owner_slot') {
        await say(ctx, '⚠️ O slot do responsável pelo VIP Grupo não pode ser removido.');
        return;
      }
      await say(ctx, 'ℹ️ Esse usuário não está nos slots desse VIP Grupo.');
    },
    async gastos(ctx) {
      const data = vipGastosData();
      await vipSend(ctx, data.text, data.mentions);
    },
    async dar(ctx, args = []) {
      if (!isOwner(ctx)) {
        await say(ctx, '🔒 Apenas o dono do bot pode conceder moedas e XP.');
        return;
      }
      const userJid = ctx.mentionedJids?.[0] ?? ctx.repliedJid ?? ctx.senderJid;
      const parsed = parseRewardCommand(args);
      if (!parsed.ok) {
        await say(
          ctx,
          parsed.error === 'invalid'
            ? '⚠️ Moedas e XP devem ser inteiros válidos.'
            : `⚠️ Uso correto: *${ctx.prefix}dar [@pessoa] moedas <qtd> xp <qtd>* ou *${ctx.prefix}dar @pessoa <moedas> [xp]* (sem @, aplica em você).`,
        );
        return;
      }
      const { coins, xp } = parsed;
      const previousXp = db.getProfile(ctx.groupJid, userJid).xp;
      db.addRewards(ctx.groupJid, userJid, { coins, xp });
      const levelReward = xp > 0
        ? grantLevelUpCoins(ctx.groupJid, userJid, previousXp, previousXp + xp)
        : null;
      const levelLine = levelReward
        ? `\n🎉 Subiu ${levelReward.levelsGained > 1 ? `${levelReward.levelsGained} níveis` : 'de nível'}! ` +
          `🪙 Recompensa: *+${levelReward.coins} moedas*.`
        : '';
      await ctx.transport.sendText(
        ctx.groupJid,
        `✅ @${jidToNumber(userJid)} recebeu *${coins} moedas* e *${xp} XP*.${levelLine}`,
        [userJid],
      );
    },
    async tirar(ctx, args = []) {
      if (!isOwner(ctx)) {
        await say(ctx, '🔒 Apenas o dono do bot pode remover moedas e XP.');
        return;
      }
      const userJid = ctx.mentionedJids?.[0] ?? ctx.repliedJid ?? ctx.senderJid;
      const parsed = parseRewardCommand(args);
      if (!parsed.ok) {
        await say(
          ctx,
          parsed.error === 'invalid'
            ? '⚠️ Moedas e XP devem ser inteiros válidos.'
            : `⚠️ Uso correto: *${ctx.prefix}tirar [@pessoa] moedas <qtd> xp <qtd>* ou *${ctx.prefix}tirar @pessoa <moedas> [xp]* (sem @, aplica em você).`,
        );
        return;
      }
      const { coins, xp } = parsed;
      const result = db.removeRewards(ctx.groupJid, userJid, { coins, xp });
      const clamped = result.coinsRemoved < coins || result.xpRemoved < xp;
      const clampNote = clamped
        ? '\nℹ️ Parte do valor pedido não existia no saldo; o total foi limitado a zero (nunca fica negativo).'
        : '';
      await ctx.transport.sendText(
        ctx.groupJid,
        `🗑️ @${jidToNumber(userJid)} perdeu *${result.coinsRemoved} moedas* e *${result.xpRemoved} XP*.\n` +
          `Saldo atual: *${result.remainingCoins} moedas* e *${result.remainingXp} XP*.${clampNote}`,
        [userJid],
      );
    },
    async loja(ctx) {
      const profile = db.getProfile(ctx.groupJid, ctx.senderJid);
      const ownedItems = new Set(
        db.listUserItems(ctx.groupJid, ctx.senderJid).map(({ item_id }) => item_id),
      );
      const vip = isVip(ctx, db);
      const themes = Object.keys(CARD_THEMES)
        .map((themeId) => {
          if (themeId === DEFAULT_THEME_ID) {
            const status = vip ? '💎 Liberado (VIP) · ✅ Grátis' : 'Padrão · ✅ Grátis';
            return `• *${themeId}* — ${status}`;
          }
          const item = shopItems.find(({ id, type }) => id === themeId && type === 'theme');
          const status = vip
            ? '💎 Liberado (VIP)'
            : ownedItems.has(themeId) ? '✅ Comprado' : `🪙 ${themePrice(themeId)} moedas`;
          return `• *${themeId}* — ${item?.name ?? themeId} · ${status}`;
        })
        .join('\n');
      const consumables = shopItems
        .filter(({ type }) => type === 'consumable')
        .map(({ id, name, price, inventoryKey }) =>
          `• *${id}* — ${name}: 🪙 ${price} moedas · Fichas: ${profile[inventoryKey]}`,
        )
        .join('\n');
      const message =
        `🛍️ *Loja do Pisholau*\n@${jidToNumber(ctx.senderJid)}\n\n` +
        `🪙 Seu saldo: ${profile.coins} moedas\n\n` +
        `🎨 Temas de perfil custam de 🪙 1.000 a 2.500 moedas; VIP tem todos liberados.\n\n` +
        `*🎨 Temas de perfil*\n${themes}\n\n` +
        `*🎮 Itens para jogos*\n${consumables}\n\n` +
        `*Ajuda*\n` +
        `· Pré-visualizar tema: ${ctx.prefix}ver <tema>\n` +
        `· Comprar: ${ctx.prefix}comprar <id>\n` +
        `· Equipar tema comprado: ${ctx.prefix}tema <id>`;
      await ctx.transport.sendText(ctx.groupJid, message, [ctx.senderJid]);
    },
    async comprar(ctx, args = []) {
      const rawFirst = String(args[0] ?? '').trim();
      const assetCode = rawFirst.toUpperCase();
      if (marketAssetByCode(assetCode)) {
        const rawAmount = String(args[1] ?? '').trim().toLowerCase();
        if (!rawAmount) {
          await say(
            ctx,
            `⚠️ Uso: *${ctx.prefix}comprar ${assetCode} <valor|tudo>* (valor em moedas a investir).\n` +
              `Veja os preços com *${ctx.prefix}bolsa*.`,
          );
          return;
        }
        const amountArg = rawAmount === 'tudo' ? 'tudo' : parsePositiveIntToken(rawAmount);
        if (!amountArg) {
          await say(ctx, `⚠️ Informe um valor inteiro positivo em moedas ou *tudo*: *${ctx.prefix}comprar ${assetCode} <valor|tudo>*.`);
          return;
        }
        const result = db.buyAsset(ctx.groupJid, ctx.senderJid, assetCode, amountArg, Date.now(), Math.random);
        if (!result.ok) {
          if (result.reason === 'insufficient_funds') {
            await say(
              ctx,
              `🪙 Saldo insuficiente para investir *${typeof amountArg === 'number' ? amountArg : 'tudo'}*. ` +
                `Carteira: *${result.balance}* · Banco: *${result.bank}*.`,
            );
            return;
          }
          if (result.reason === 'insufficient_for_share') {
            await say(
              ctx,
              `📈 O valor informado não dá para comprar nem 1 cota de *${assetCode}*. ` +
                `Preço atual: 🪙 ${result.price} · Seu saldo total: *${result.balance + result.bank}*.`,
            );
            return;
          }
          await say(ctx, '⚠️ Não foi possível comprar essa cota agora.');
          return;
        }
        await say(
          ctx,
          `📈 Você comprou *${result.quantity}* ${result.quantity === 1 ? 'cota' : 'cotas'} de *${result.code}* ` +
            `(${result.name}) a 🪙 ${result.price} cada.\n` +
            `💸 Total investido: *${result.spent} moedas* · Total em carteira: *${result.totalQuantity}*\n` +
            `👛 Carteira: *${result.balance}* · 🏦 Banco: *${result.bank}*`,
        );
        return;
      }
      const itemId = rawFirst.toLowerCase();
      if (!itemId) {
        await say(ctx, `⚠️ Uso correto: *${ctx.prefix}comprar <id>*.\nConsulte os itens com *${ctx.prefix}loja*.`);
        return;
      }
      const item = shopItems.find(({ id }) => id === itemId);
      if (!item) {
        await say(ctx, `🤔 Não encontrei esse item. Consulte a loja com *${ctx.prefix}loja*.`);
        return;
      }
      if (item.type === 'theme' && item.id === DEFAULT_THEME_ID) {
        await say(ctx, '✅ O tema padrão já é grátis e está liberado para todos.');
        return;
      }
      if (item.type === 'theme' && isVip(ctx, db)) {
        await say(
          ctx,
          `💎 Como VIP, você já tem todos os temas liberados. Equipe este com *${ctx.prefix}tema ${item.id}*.`,
        );
        return;
      }
      const result = item.type === 'consumable'
        ? db.purchaseConsumable(ctx.groupJid, ctx.senderJid, item.id, item.price)
        : db.purchaseItem(ctx.groupJid, ctx.senderJid, item.id, item.price);
      if (!result.purchased) {
        await say(
          ctx,
          result.reason === 'already_owned'
            ? '✅ Você já possui esse item.'
            : '🪙 Você não tem moedas suficientes para comprar esse item.',
        );
        return;
      }
      if (item.type === 'theme') {
        db.setEquippedTheme(ctx.groupJid, ctx.senderJid, item.id);
        const balance = db.getProfile(ctx.groupJid, ctx.senderJid).coins;
        await say(
          ctx,
          `✅ Você comprou o tema *${item.name}* e já equipou. ` +
            `🪙 Saldo: *${balance} moedas*.`,
        );
        return;
      }
      if (item.type === 'consumable') {
        const quantity = db.getInventory(ctx.groupJid, ctx.senderJid)[item.inventoryKey];
        await say(
          ctx,
          `✅ Você comprou *${item.name}* e recebeu +1 ficha. 🎒 Total: *${quantity}* · 🪙 Saldo: *${db.getProfile(ctx.groupJid, ctx.senderJid).coins} moedas*.`,
        );
        return;
      }
      await say(ctx, '⚠️ Esse tipo de item não pode ser comprado pela loja.');
    },
    async equipar(ctx, args = []) {
      const itemId = args[0]?.toLowerCase();
      if (itemId === 'default') {
        db.setEquippedBg(ctx.groupJid, ctx.senderJid, 'default');
        await say(ctx, '✅ Background padrão equipado.');
        return;
      }
      const item = shopItems.find(({ id, type }) => id === itemId && type === 'bg');
      if (shopItems.some(({ id, type }) => id === itemId && type === 'theme')) {
        await say(ctx, `🎨 Para equipar um tema, use *${ctx.prefix}tema ${itemId}*.`);
        return;
      }
      const ownedLegacyBackground = itemId && db.hasUserItem(ctx.groupJid, ctx.senderJid, itemId);
      if (!/^[\w-]+$/.test(itemId ?? '') ||
        (!item && !LEGACY_BACKGROUND_NAMES.has(itemId) && !ownedLegacyBackground)) {
        await say(ctx, `⚠️ Informe um ID válido ou *default*. Consulte a loja com *${ctx.prefix}loja*.`);
        return;
      }
      if ((item || LEGACY_BACKGROUND_NAMES.has(itemId)) && !ownedLegacyBackground) {
        await say(ctx, '🔒 Você precisa possuir esse item para equipá-lo.');
        return;
      }
      db.setEquippedBg(ctx.groupJid, ctx.senderJid, itemId);
      await say(ctx, `✅ *${item?.name ?? LEGACY_BACKGROUND_NAMES.get(itemId) ?? itemId}* equipado no seu perfil.`);
    },
    async ver(ctx, args = []) {
      const requestedTheme = args.join(' ').trim();
      const themeId = resolveThemeId(requestedTheme);
      if (!requestedTheme) {
        await say(ctx, `⚠️ Uso correto: *${ctx.prefix}ver <tema>*.\nVeja as opções com *${ctx.prefix}temas*.`);
        return;
      }
      if (!themeId) {
        await say(
          ctx,
          `🤔 Tema inválido. Opções: ${Object.keys(CARD_THEMES).join(', ')} (ou *default*). Veja *${ctx.prefix}temas*.`,
        );
        return;
      }

      const profile = db.getProfile(ctx.groupJid, ctx.senderJid);
      const level = getXpProgress(profile.xp);
      const avatarBufferOrUrl = await resolveProfileAvatar(ctx, ctx.senderJid, 'prévia');
      const card = await generateProfileCard({
        name: profile.user_name || ctx.senderName || jidToNumber(ctx.senderJid),
        avatarBufferOrUrl,
        level: level.level,
        title: getLevelTitle(level.level),
        xp: profile.xp,
        xpPercent: level.percent,
        coins: profile.coins,
        wins: profile.totalWins,
        bio: profile.bio,
        backgroundId: profile.equipped_bg,
        frameId: profile.equipped_frame,
        themeId,
      });

      const item = shopItems.find(({ id, type }) => id === themeId && type === 'theme');
      const owned = hasThemeAccess(ctx, db, themeId);
      const price = themeId === DEFAULT_THEME_ID
        ? 'Grátis (padrão)'
        : isVip(ctx, db) ? 'Liberado (VIP)' : owned ? 'Comprado' : `${themePrice(themeId)} moedas`;
      const ownership = isVip(ctx, db) && themeId !== DEFAULT_THEME_ID
        ? `💎 Liberado para equipar com *${ctx.prefix}tema ${themeId}*`
        : owned
        ? '✅ Você já possui este tema'
        : `Use *${ctx.prefix}comprar ${themeId}* para desbloqueá-lo`;
      await ctx.transport.sendImage(
        ctx.groupJid,
        card,
        `🖼️ *Prévia do tema*\n${item?.name ?? themeId} (*${themeId}*)\nPreço: ${price}\n${ownership}`,
      );
    },
    async temas(ctx) {
      const configuredTheme = db.getEquippedTheme(ctx.groupJid, ctx.senderJid);
      const equippedTheme = hasThemeAccess(ctx, db, configuredTheme) ? configuredTheme : DEFAULT_THEME_ID;
      const vip = isVip(ctx, db);
      const themes = Object.keys(CARD_THEMES)
        .map((themeId) => {
          const status = vip
            ? themeId === DEFAULT_THEME_ID
              ? '💎 Liberado (VIP) · ✅ Grátis (padrão)'
              : '💎 Liberado (VIP)'
            : themeId === DEFAULT_THEME_ID
              ? '✅ Grátis / liberado (padrão)'
              : db.hasUserItem(ctx.groupJid, ctx.senderJid, themeId)
                ? '✅ Já possui'
                : `🪙 ${themePrice(themeId)} moedas`;
          return `• ${themeId}${themeId === equippedTheme ? ' — equipado' : ''} · ${status}`;
        })
        .join('\n');
      await say(
        ctx,
        `🎨 *Temas do card de perfil*\n${themes}\n\n` +
          `Prévia: *${ctx.prefix}ver <tema>* · Comprar/resgatar: *${ctx.prefix}comprar <id>* · ` +
          `Equipar: *${ctx.prefix}tema <id>*`,
      );
    },
    async tema(ctx, args = []) {
      const requestedTheme = args.join(' ').trim();
      const themeId = resolveThemeId(requestedTheme);
      if (!themeId) {
        await say(
          ctx,
          `⚠️ Uso correto: *${ctx.prefix}tema <id>*.\nVeja os temas disponíveis com *${ctx.prefix}temas*.`,
        );
        return;
      }
      if (
        !hasThemeAccess(ctx, db, themeId)
      ) {
        await say(
          ctx,
          `🔒 Você ainda não possui esse tema. Compre por ${themePrice(themeId)} moedas usando *${ctx.prefix}comprar ${themeId}*.`,
        );
        return;
      }
      db.setEquippedTheme(ctx.groupJid, ctx.senderJid, themeId);
      await say(ctx, `✅ Tema *${themeId}* equipado no seu card de perfil.`);
    },
    async daily(ctx) {
      const result = db.claimDaily(ctx.groupJid, ctx.senderJid, Date.now());
      if (!result.claimed) {
        const totalSeconds = Math.ceil(result.remainingMs / 1000);
        const hours = Math.floor(totalSeconds / 3600);
        const minutes = Math.floor((totalSeconds % 3600) / 60);
        const seconds = totalSeconds % 60;
        const remaining = [
          hours && `${hours}h`,
          minutes && `${minutes}min`,
          seconds && `${seconds}s`,
        ].filter(Boolean).join(' ');
        await say(ctx, `⏳ Você já resgatou seu daily. Tente novamente em *${remaining || '0s'}*.`);
        return;
      }
      await say(
        ctx,
        `🎁 Você recebeu *${result.reward} moedas* no daily! 🪙\n` +
          `🔥 Streak: *${result.dailyStreak}* ${plural(result.dailyStreak, 'dia', 'dias')}.`,
      );
    },
    async money(ctx) {
      const userId = ctx.mentionedJids?.[0] ?? ctx.senderJid;
      const balance = db.getProfile(ctx.groupJid, userId).coins;
      if (userId === ctx.senderJid) {
        await say(ctx, `🪙 Seu saldo atual é de *${balance} moedas*.`);
        return;
      }
      await ctx.transport.sendText(
        ctx.groupJid,
        `🪙 Saldo de @${jidToNumber(userId)}: *${balance} moedas*.`,
        [userId],
      );
    },
    async inventario(ctx) {
      const inventory = db.getInventory(ctx.groupJid, ctx.senderJid);
      await say(
        ctx,
        `🎒 *Seu inventário*\n` +
          `💡 Dicas: *${inventory.hints}* ficha(s)\n` +
          `⏭️ Pulos: *${inventory.skips}* ficha(s)`,
      );
    },
    async pagar(ctx, args = []) {
      const recipient = ctx.mentionedJids?.[0];
      if (!recipient) {
        await say(ctx, `⚠️ Mencione alguém para pagar: *${ctx.prefix}pagar @pessoa <valor>*.`);
        return;
      }
      if (db.resolveUserId(recipient) === db.resolveUserId(ctx.senderJid)) {
        await say(ctx, '⚠️ Você não pode pagar a si mesmo.');
        return;
      }
      if (args.length !== 2 || !/^\d+$/.test(args[1])) {
        await say(ctx, `⚠️ Informe um valor inteiro positivo: *${ctx.prefix}pagar @pessoa <valor>*.`);
        return;
      }
      const amount = Number(args[1]);
      if (!Number.isSafeInteger(amount) || amount <= 0) {
        await say(ctx, '⚠️ O valor deve ser um inteiro positivo.');
        return;
      }
      if (!db.transferCoins(ctx.groupJid, ctx.senderJid, recipient, amount)) {
        await say(ctx, '🪙 Você não tem moedas suficientes para essa transferência.');
        return;
      }
      await ctx.transport.sendText(
        ctx.groupJid,
        `✅ Você pagou *${amount} moedas* para @${jidToNumber(recipient)}.`,
        [recipient],
      );
    },
    async saldo(ctx) {
      const profile = db.getProfile(ctx.groupJid, ctx.senderJid);
      const job = db.getJob(ctx.senderJid);
      const level = getXpProgress(profile.xp).level;
      const investments = db.getInvestments(ctx.senderJid);
      const investmentText = investments.length
        ? investments.map((item) =>
          `   • *${item.code}* — ${item.quantity} ${item.quantity === 1 ? 'cota' : 'cotas'} · estimado 🪙 ${item.value}`).join('\n')
        : '   • Nenhuma posição na Mini-Bolsa';
      const investmentValue = investments.reduce((total, item) => total + item.value, 0);
      const now = Date.now();
      const workLeft = remainingCooldownFromIso(profile.last_work_at, 30 * 60 * 1000, now);
      const crimeLeft = remainingCooldownFromIso(profile.last_crime_at, 60 * 60 * 1000, now);
      await say(
        ctx,
        `💰 *Seu saldo*\n` +
          `👛 Carteira: *${profile.coins} moedas*\n` +
          `🏦 Banco: *${profile.bank_balance} moedas* (protegido contra roubo)\n` +
          `💼 Emprego: *${job.name}* (nível ${level})\n` +
          `📈 Mini-Bolsa (estimado): *${investmentValue} moedas*\n${investmentText}\n` +
          `⏱️ Trabalhar: ${workLeft > 0 ? `em ${formatRemainingMs(workLeft)}` : 'pronto'}\n` +
          `🚓 Crime: ${crimeLeft > 0 ? `em ${formatRemainingMs(crimeLeft)}` : 'pronto'}`,
      );
    },
    async empregos(ctx) {
      const profile = db.getProfile(ctx.groupJid, ctx.senderJid);
      const level = getXpProgress(profile.xp).level;
      const currentJob = jobByIdOrNumber(profile.job_id || DEFAULT_JOB_ID)?.id ?? DEFAULT_JOB_ID;
      const lines = JOBS.map((job) => {
        const status = job.id === currentJob ? ' ✅' : '';
        const cost = job.cost > 0 ? `🪙 ${job.cost}` : 'Grátis';
        const lock = level < job.minLevel ? ` 🔒 exige nível ${job.minLevel}` : '';
        return (
          `${job.number}. *${job.name}* (L${job.minLevel}) — ${cost}${status}${lock}\n` +
          `   💼 Trabalhar: ${job.work[0]}–${job.work[1]} moedas · 🚓 Crime: ${job.crime[0]}–${job.crime[1]}`
        );
      });
      await say(
        ctx,
        `💼 *Empregos do Pisholau*\nSeu nível: *${level}* · Emprego atual: *${JOBS.find((job) => job.id === currentJob)?.name ?? currentJob}*\n\n` +
          `${lines.join('\n')}\n\n` +
          `Use *${ctx.prefix}emprego <nome|numero>* para escolher seu emprego.`,
      );
    },
    async emprego(ctx, args = []) {
      const query = args.join(' ').trim();
      const job = jobByIdOrNumber(query);
      if (!job) {
        await say(ctx, `⚠️ Uso: *${ctx.prefix}emprego <nome|numero>*. Veja a lista com *${ctx.prefix}empregos*.`);
        return;
      }
      const profile = db.getProfile(ctx.groupJid, ctx.senderJid);
      const level = getXpProgress(profile.xp).level;
      if (level < job.minLevel) {
        await say(ctx, `🔒 O emprego *${job.name}* exige nível *${job.minLevel}*. Seu nível atual é *${level}*.`);
        return;
      }
      const result = db.buyJob(ctx.groupJid, ctx.senderJid, job.id, job.cost);
      if (!result.ok) {
        if (result.reason === 'insufficient_funds') {
          await say(
            ctx,
            `🪙 Você precisa de *${job.cost} moedas* para assumir *${job.name}*. ` +
              `Seu saldo na carteira: *${result.balance}*.`,
          );
          return;
        }
        await say(ctx, '⚠️ Não foi possível trocar de emprego agora.');
        return;
      }
      if (result.already) {
        await say(ctx, `💼 Você já trabalha como *${job.name}*.`);
        return;
      }
      const paid = job.cost > 0 ? ` por *${job.cost} moedas*` : ' de graça';
      await say(
        ctx,
        `✅ Agora você é *${job.name}*${paid}!\n` +
          `💼 Trabalhar: ${job.work[0]}–${job.work[1]} moedas · 🚓 Crime: ${job.crime[0]}–${job.crime[1]}\n` +
          `👛 Carteira: *${result.balance} moedas*`,
      );
    },
    async trabalhar(ctx) {
      const job = db.getJob(ctx.senderJid);
      const result = db.work(ctx.groupJid, ctx.senderJid, job.work, Date.now(), Math.random);
      if (!result.ok) {
        if (result.reason === 'cooldown') {
          await say(
            ctx,
            `⏳ Você já trabalhou como *${job.name}*. Descanse um pouco e tente de novo em *${formatRemainingMs(result.remainingMs)}*.`,
          );
          return;
        }
        await say(ctx, '⚠️ Não foi possível trabalhar agora.');
        return;
      }
      await say(
        ctx,
        `💼 *Trabalho concluído!*\n${pickRandom(WORK_PHRASES)}\n` +
          `💵 Você recebeu *${result.amount} moedas* como *${job.name}*.\n` +
          `👛 Carteira: *${result.balance} moedas* · ⏱️ Próximo trabalho em 30min`,
      );
    },
    async crime(ctx) {
      const job = db.getJob(ctx.senderJid);
      const result = db.crime(ctx.groupJid, ctx.senderJid, job.crime, Date.now(), Math.random);
      if (!result.ok) {
        if (result.reason === 'cooldown') {
          await say(
            ctx,
            `⏳ A polícia do Pisholau ainda está de olho. Tente o crime de novo em *${formatRemainingMs(result.remainingMs)}*.`,
          );
          return;
        }
        await say(ctx, '⚠️ Não foi possível realizar o crime agora.');
        return;
      }
      if (result.success) {
        await say(
          ctx,
          `🦹 *Crime bem-sucedido!*\n${pickRandom(CRIME_WIN_PHRASES)}\n` +
            `💰 Você embolsou *${result.amount} moedas*.\n` +
            `👛 Carteira: *${result.balance} moedas* · ⏱️ Próximo crime em 1h`,
        );
        return;
      }
      await say(
        ctx,
        `🚨 *Deu ruim!*\n${pickRandom(CRIME_FAIL_PHRASES)}\n` +
          `💸 Prejuízo: *${result.loss} moedas* (nunca fica negativo).\n` +
          `👛 Carteira: *${result.balance} moedas* · ⏱️ Próximo crime em 1h`,
      );
    },
    async depositar(ctx, args = []) {
      const profile = db.getProfile(ctx.groupJid, ctx.senderJid);
      const token = findAmountToken(args);
      if (!token) {
        await say(ctx, `⚠️ Uso: *${ctx.prefix}depositar <valor|tudo>*.`);
        return;
      }
      const amount = token === 'tudo' ? profile.coins : parsePositiveIntToken(token);
      if (!amount) {
        await say(ctx, profile.coins > 0
          ? `⚠️ Informe um valor inteiro positivo ou *tudo*. Sua carteira tem *${profile.coins} moedas*.`
          : '🪙 Sua carteira está vazia; não há nada para depositar.');
        return;
      }
      const result = db.deposit(ctx.groupJid, ctx.senderJid, amount);
      if (!result.ok) {
        await say(
          ctx,
          result.reason === 'insufficient_funds'
            ? `🪙 Saldo insuficiente na carteira. Você tem *${result.balance} moedas*.`
            : '⚠️ Valor inválido para depósito.',
        );
        return;
      }
      await say(
        ctx,
        `🏦 Depósito de *${result.amount} moedas* realizado!\n` +
          `👛 Carteira: *${result.balance} moedas* · 🏦 Banco: *${result.bank} moedas*`,
      );
    },
    async sacar(ctx, args = []) {
      const profile = db.getProfile(ctx.groupJid, ctx.senderJid);
      const token = findAmountToken(args);
      if (!token) {
        await say(ctx, `⚠️ Uso: *${ctx.prefix}sacar <valor|tudo>*.`);
        return;
      }
      const amount = token === 'tudo' ? profile.bank_balance : parsePositiveIntToken(token);
      if (!amount) {
        await say(ctx, profile.bank_balance > 0
          ? `⚠️ Informe um valor inteiro positivo ou *tudo*. Seu banco tem *${profile.bank_balance} moedas*.`
          : '🏦 Seu banco está vazio; não há nada para sacar.');
        return;
      }
      const result = db.withdraw(ctx.groupJid, ctx.senderJid, amount);
      if (!result.ok) {
        await say(
          ctx,
          result.reason === 'insufficient_funds'
            ? `🏦 Saldo insuficiente no banco. Você tem *${result.bank} moedas* guardadas.`
            : '⚠️ Valor inválido para saque.',
        );
        return;
      }
      await say(
        ctx,
        `🏦 Saque de *${result.amount} moedas* realizado!\n` +
          `👛 Carteira: *${result.balance} moedas* · 🏦 Banco: *${result.bank} moedas*`,
      );
    },
    async pix(ctx, args = []) {
      const recipient = ctx.mentionedJids?.[0] ?? ctx.repliedJid ?? null;
      if (!recipient) {
        await say(ctx, `⚠️ Mencione alguém para enviar: *${ctx.prefix}pix @pessoa <valor>*.`);
        return;
      }
      if (resolveCanonicalId(recipient) === resolveCanonicalId(ctx.senderJid)) {
        await say(ctx, '⚠️ Você não pode fazer pix para si mesmo.');
        return;
      }
      const token = findAmountToken(args);
      const amount = parsePositiveIntToken(token);
      if (!amount) {
        await say(ctx, `⚠️ Informe um valor inteiro maior que zero: *${ctx.prefix}pix @pessoa <valor>*.`);
        return;
      }
      const result = db.pix(ctx.groupJid, ctx.senderJid, recipient, amount);
      if (!result.ok) {
        if (result.reason === 'insufficient_funds') {
          await say(ctx, `🪙 Saldo insuficiente na carteira. Você tem *${result.balance} moedas*.`);
          return;
        }
        await say(ctx, '⚠️ Não foi possível enviar o pix.');
        return;
      }
      await ctx.transport.sendText(
        ctx.groupJid,
        `💸 Pix de *${amount} moedas* enviado para @${jidToNumber(recipient)}!\n` +
          `👛 Sua carteira: *${result.balance} moedas*`,
        [recipient],
      );
    },
    async roubar(ctx) {
      const victim = ctx.mentionedJids?.[0] ?? ctx.repliedJid ?? null;
      if (!victim) {
        await say(ctx, `⚠️ Mencione quem você quer roubar: *${ctx.prefix}roubar @pessoa*.`);
        return;
      }
      const victimCanonical = resolveCanonicalId(victim);
      if (victimCanonical === resolveCanonicalId(ctx.senderJid)) {
        await say(ctx, '⚠️ Você não pode roubar a si mesmo.');
        return;
      }
      const botIds = new Set(ctx.transport?.getBotIds?.() ?? []);
      if (isBotId(victim, botIds)) {
        await say(ctx, '🤖 Não dá para roubar o Pisholau.');
        return;
      }
      const result = db.rob(ctx.groupJid, ctx.senderJid, victim, Date.now(), Math.random);
      if (!result.ok) {
        if (result.reason === 'cooldown') {
          await say(
            ctx,
            `⏳ Você já tentou roubar @${jidToNumber(victim)} recentemente. Tente de novo em *${formatRemainingMs(result.remainingMs)}*.`,
          );
          return;
        }
        if (result.reason === 'empty_wallet') {
          await say(ctx, `🪙 @${jidToNumber(victim)} está sem moedas na carteira. O banco continua protegido.`);
          return;
        }
        await say(ctx, '⚠️ Não foi possível roubar essa pessoa.');
        return;
      }
      if (result.success) {
        await ctx.transport.sendText(
          ctx.groupJid,
          `🦹 *Roubo bem-sucedido!*\n` +
            `Você levou *${result.amount} moedas* da carteira de @${jidToNumber(victim)}. ` +
            `O banco dele(a) ficou intacto!\n👛 Sua carteira: *${result.balance} moedas*`,
          [victim],
        );
        return;
      }
      await ctx.transport.sendText(
        ctx.groupJid,
        `🚔 *Roubo frustrado!*\n` +
          `Você foi pego e pagou uma multa de *${result.fine} moedas* para @${jidToNumber(victim)}.\n` +
          `👛 Sua carteira: *${result.balance} moedas*`,
        [victim],
      );
    },
    async ricos(ctx) {
      const rows = db.getWealthRanking(ctx.groupJid, 10, Date.now());
      if (!rows.length) {
        await say(ctx, '🤑 *Mais ricos do grupo*\nAinda ninguém tem moedas, banco ou investimentos por aqui.');
        return;
      }
      const medals = ['🥇', '🥈', '🥉'];
      const lines = rows.map((row, index) => {
        const pos = medals[index] ?? `${index + 1}.`;
        const name = row.user_name || jidToNumber(row.user_id) || 'Jogador';
        return (
          `${pos} ${name} — *${row.total_wealth} moedas* ` +
          `(👛 ${row.coins} + 🏦 ${row.bank_balance} + 📈 ${row.investments_value})`
        );
      });
      await say(ctx, `🤑 *Mais ricos do grupo*\nCarteira + banco + Mini-Bolsa estimada:\n\n${lines.join('\n')}`);
    },
    async bolsa(ctx) {
      const market = db.getMarket(Date.now(), Math.random);
      const formatPrice = (value) => {
        const rounded = Math.round(value * 100) / 100;
        return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
      };
      const lines = market.assets.map((asset) => {
        const up = asset.variation >= 0;
        const arrow = up ? '▲' : '▼';
        const sign = up ? '+' : '';
        return (
          `*${asset.code}* — ${asset.name}\n` +
          `   🪙 ${formatPrice(asset.price)} · ${arrow} ${sign}${asset.variation.toFixed(1)}%\n` +
          `   📰 ${asset.news}`
        );
      });
      await say(
        ctx,
        `📈 *Mini-Bolsa Pisholau*\n\n${lines.join('\n\n')}\n\n` +
          `⏳ Próxima atualização em *${formatRemainingMs(market.nextUpdateMs)}* (1 ciclo por hora).\n` +
          `🛒 Comprar: *${ctx.prefix}comprar <codigo> <valor|tudo>* · 💵 Vender: *${ctx.prefix}vender <codigo> <qtd|tudo>*\n` +
          `_Ações ficam protegidas contra roubo e o valor é estimado pelo preço atual._`,
      );
    },
    async vender(ctx, args = []) {
      const code = String(args[0] ?? '').trim().toUpperCase();
      if (!marketAssetByCode(code)) {
        await say(ctx, `⚠️ Uso: *${ctx.prefix}vender <codigo> <qtd|tudo>* (ex.: ${ctx.prefix}vender TES tudo).`);
        return;
      }
      const rawQuantity = String(args[1] ?? '').trim().toLowerCase();
      if (!rawQuantity) {
        await say(ctx, `⚠️ Informe a quantidade de cotas ou *tudo*: *${ctx.prefix}vender ${code} <qtd|tudo>*.`);
        return;
      }
      const quantityArg = rawQuantity === 'tudo' ? 'tudo' : parsePositiveIntToken(rawQuantity);
      if (!quantityArg) {
        await say(ctx, `⚠️ Informe uma quantidade inteira positiva ou *tudo*: *${ctx.prefix}vender ${code} <qtd|tudo>*.`);
        return;
      }
      const result = db.sellAsset(ctx.groupJid, ctx.senderJid, code, quantityArg, Date.now(), Math.random);
      if (!result.ok) {
        const messages = {
          no_shares: `📉 Você não possui cotas de *${code}*.`,
          insufficient_shares: `📉 Você só tem *${result.held}* cotas de *${code}*.`,
          invalid_amount: `⚠️ Quantidade inválida. Você tem *${result.held}* cotas de *${code}*.`,
        };
        await say(ctx, messages[result.reason] ?? '⚠️ Não foi possível vender agora.');
        return;
      }
      await say(
        ctx,
        `💵 Você vendeu *${result.quantity}* ${result.quantity === 1 ? 'cota' : 'cotas'} de *${result.code}* ` +
          `(${result.name}) a 🪙 ${result.price} cada.\n` +
          `💰 Crédito na carteira: *${result.credit} moedas* · Restam: *${result.remaining}*\n` +
          `👛 Carteira: *${result.balance} moedas*`,
      );
    },
    async cara(ctx, args = []) {
      await playCoinflipCommand(ctx, args, 'cara');
    },
    async coroa(ctx, args = []) {
      await playCoinflipCommand(ctx, args, 'coroa');
    },
    async slot(ctx, args = []) {
      const bet = parseBet(findAmountToken(args));
      if (!bet.ok) {
        await say(ctx, bet.message);
        return;
      }
      const symbols = ['🍒', '🍋', '🔔', '⭐', '💎', '🍀'];
      const reels = [0, 1, 2].map(() => symbols[Math.floor(Math.random() * symbols.length)]);
      const counts = new Map();
      for (const symbol of reels) counts.set(symbol, (counts.get(symbol) ?? 0) + 1);
      const maxCount = Math.max(...counts.values());
      const payout = maxCount === 3 ? bet.amount * 5 : maxCount === 2 ? bet.amount * 2 : 0;
      const result = db.resolveBet(ctx.groupJid, ctx.senderJid, bet.amount, payout);
      if (!result.ok) {
        const balance = result.balance ?? db.getProfile(ctx.groupJid, ctx.senderJid).coins;
        await say(ctx, `🪙 Você não tem moedas suficientes para apostar *${bet.amount}*. Seu saldo: *${balance}*.`);
        return;
      }
      const outcome = maxCount === 3
        ? `🎉 Três iguais! Prêmio de *${payout} moedas* (5x)!`
        : maxCount === 2
          ? `✨ Dois iguais! Prêmio de *${payout} moedas* (2x)!`
          : '💸 Nenhuma combinação! Tente de novo.';
      await say(
        ctx,
        `🎰 *Slot Pisholau*\n` +
          `[ ${reels.join(' | ')} ]\n${outcome}\n` +
          `Aposta: *${bet.amount} moedas* · 👛 Carteira: *${result.balance} moedas*`,
      );
    },
    async x1(ctx, args = []) {
      const first = String(args[0] ?? '').toLowerCase();
      if (first === 'aceitar') {
        const targetCanonical = resolveCanonicalId(ctx.senderJid);
        const duel = pendingDuels.get(`${ctx.groupJid}|${targetCanonical}`);
        if (!duel) {
          await say(ctx, '⚔️ Não há nenhum desafio x1 pendente para você neste grupo.');
          return;
        }
        await acceptPendingDuel(ctx, duel);
        return;
      }
      const targetJid = ctx.mentionedJids?.[0] ?? ctx.repliedJid ?? null;
      if (!targetJid) {
        await say(ctx, `⚔️ Use: *${ctx.prefix}x1 @pessoa <valor>* (máximo ${MAX_BET} moedas).`);
        return;
      }
      if (resolveCanonicalId(targetJid) === resolveCanonicalId(ctx.senderJid)) {
        await say(ctx, '⚔️ Você não pode desafiar a si mesmo para um x1.');
        return;
      }
      const botIds = new Set(ctx.transport?.getBotIds?.() ?? []);
      if (isBotId(targetJid, botIds)) {
        await say(ctx, '🤖 O Pisholau não entra em x1 valendo moedas.');
        return;
      }
      const bet = parseBet(findAmountToken(args));
      if (!bet.ok) {
        await say(ctx, bet.message);
        return;
      }
      const challengerBalance = db.getProfile(ctx.groupJid, ctx.senderJid).coins;
      if (challengerBalance < bet.amount) {
        await say(ctx, `🪙 Você não tem *${bet.amount} moedas* na carteira para esse x1.`);
        return;
      }
      const targetBalance = db.getProfile(ctx.groupJid, targetJid).coins;
      if (targetBalance < bet.amount) {
        await ctx.transport.sendText(
          ctx.groupJid,
          `💸 @${jidToNumber(targetJid)} precisa de *${bet.amount} moedas* na carteira para aceitar o x1.`,
          [targetJid],
        );
        return;
      }
      const targetCanonical = resolveCanonicalId(targetJid);
      const key = `${ctx.groupJid}|${targetCanonical}`;
      const previous = pendingDuels.get(key);
      if (previous) {
        clearTimeout(previous.timer);
        pendingDuels.delete(key);
      }
      const duel = {
        key,
        groupJid: ctx.groupJid,
        challengerJid: ctx.senderJid,
        targetJid,
        amount: bet.amount,
        timer: null,
      };
      duel.timer = setTimeout(() => {
        if (pendingDuels.get(key) !== duel) return;
        pendingDuels.delete(key);
        Promise.resolve(ctx.transport.sendText(
          ctx.groupJid,
          `⏱️ O desafio x1 de @${jidToNumber(duel.challengerJid)} para @${jidToNumber(duel.targetJid)} expirou.`,
          [duel.challengerJid, duel.targetJid],
        )).catch(() => {});
      }, 60_000);
      duel.timer.unref?.();
      pendingDuels.set(key, duel);
      await ctx.transport.sendText(
        ctx.groupJid,
        `⚔️ *DESAFIO X1!* ⚔️\n\n` +
          `@${jidToNumber(ctx.senderJid)} desafiou @${jidToNumber(targetJid)} valendo *${bet.amount} moedas* cada um!\n` +
          `@${jidToNumber(targetJid)}, aceite com *${ctx.prefix}aceitar @${jidToNumber(ctx.senderJid)}* (ou *${ctx.prefix}x1 aceitar*).\n` +
          `⏱️ Vale por 60 segundos.`,
        [ctx.senderJid, targetJid],
      );
    },
    async blackjack(ctx, args = []) {
      const key = blackjackKey(ctx);
      if (blackjackGames.has(key)) {
        await say(ctx, `🃏 Você já tem uma partida de blackjack ativa. Use *${ctx.prefix}pedir* ou *${ctx.prefix}parar*.`);
        return;
      }
      const bet = parseBet(findAmountToken(args));
      if (!bet.ok) {
        await say(ctx, bet.message);
        return;
      }
      const hold = db.holdBet(ctx.groupJid, ctx.senderJid, bet.amount);
      if (!hold.ok) {
        const balance = hold.balance ?? db.getProfile(ctx.groupJid, ctx.senderJid).coins;
        await say(ctx, `🪙 Você não tem moedas suficientes para apostar *${bet.amount}*. Seu saldo: *${balance}*.`);
        return;
      }
      const deck = createBlackjackDeck();
      const player = [deck.pop(), deck.pop()];
      const dealer = [deck.pop(), deck.pop()];
      const game = {
        key,
        groupJid: ctx.groupJid,
        userId: ctx.senderJid,
        bet: bet.amount,
        deck,
        player,
        dealer,
      };
      blackjackGames.set(key, game);
      if (isNaturalBlackjack(player)) {
        if (isNaturalBlackjack(dealer)) {
          await settleBlackjack(ctx, game, 'tie', '🃏 Os dois tiraram blackjack natural!');
        } else {
          await settleBlackjack(ctx, game, 'blackjack');
        }
        return;
      }
      await say(
        ctx,
        `🃏 *Blackjack Pisholau* — aposta de *${bet.amount} moedas*\n\n` +
          `👤 Sua mão: ${formatBlackjackCards(player)} (${handTotal(player)})\n` +
          `🏦 Banca: ${formatBlackjackCards(dealer, true)}\n\n` +
          `Use *${ctx.prefix}pedir* para comprar carta ou *${ctx.prefix}parar* para encerrar.\n` +
          `_Vitória paga 2x · Blackjack natural paga 2,5x · Empate devolve a aposta._`,
      );
    },
    async pedir(ctx) {
      const key = blackjackKey(ctx);
      const game = blackjackGames.get(key);
      if (!game) {
        await say(ctx, `🃏 Você não tem uma partida de blackjack ativa. Use *${ctx.prefix}blackjack <valor>* para começar.`);
        return;
      }
      const card = game.deck.pop();
      game.player.push(card);
      const total = handTotal(game.player);
      if (total > 21) {
        await settleBlackjack(ctx, game, 'lose', `💥 Você puxou *${cardLabel(card)}* e estourou!`);
        return;
      }
      await say(
        ctx,
        `🃏 Você pediu e recebeu *${cardLabel(card)}*.\n` +
          `👤 Sua mão: ${formatBlackjackCards(game.player)} (${total})\n` +
          `🏦 Banca: ${formatBlackjackCards(game.dealer, true)}\n\n` +
          `Use *${ctx.prefix}pedir* para continuar ou *${ctx.prefix}parar* para encerrar.`,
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
    // Com partida ativa, o !parar é tratado em handleCommand.
    async parar(ctx) {
      const game = blackjackGames.get(blackjackKey(ctx));
      if (game) {
        await finishBlackjackForPlayer(ctx, game);
        return;
      }
      await say(ctx, 'Não há nenhuma partida em andamento. 🙂');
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
      const allowed = isOwner(ctx) || (ctx.isAdmin ? await ctx.isAdmin() : false);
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
      const coopMode = getCoopMode(settings);
      await say(
        ctx,
        `⚙️ *Configurações deste grupo*\n` +
          `🔤 Prefixo: *${ctx.prefix}*\n` +
          `👤 Jogos individuais (Termo e Show do Milhão): ${settings.allow_individual ? '✅ liberados' : '🚫 desativados'}\n` +
          `🤝 Jogos cooperativos (Forca, Gartic e Bandeiras): ${coopMode === 'on' ? '✅ liberados para todos' : coopMode === 'admin' ? '👑 só admins' : '🚫 desativados'}\n` +
          `✨ XP por mensagem: *${settings.xp_enabled ? 'ativado' : 'desativado'}*\n` +
          `🤖 IA: *${settings.ai_enabled ? 'ligada' : 'desligada'}*\n` +
          `⚡ Bot: *${settings.bot_enabled ? 'ativado' : 'desativado'}*`,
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
      await say(
        ctx,
        value === 'on'
          ? '✅ Novos jogos individuais liberados neste grupo.'
          : '🚫 Novos jogos individuais desativados neste grupo.',
      );
    },
    async coop(ctx, args = []) {
      if (!ctx.isGroup) return say(ctx, '🔒 Esta configuração só pode ser alterada em um grupo.');
      if (!(await isAdmin(ctx))) return say(ctx, '🔒 Apenas administradores do grupo podem alterar as configurações.');
      const value = args[0]?.toLowerCase();
      if (!['on', 'admin', 'off', 'todos'].includes(value)) {
        return say(ctx, `Use *${ctx.prefix}coop on*, *${ctx.prefix}coop admin* ou *${ctx.prefix}coop off*.`);
      }
      const mode = value === 'todos' ? 'on' : value;
      db.setGroupSettings(
        ctx.groupJid,
        {
          coop_enabled: mode === 'off' ? 0 : 1,
          coop_admin_only: mode === 'admin' ? 1 : 0,
        },
        ctx.prefix,
      );
      const confirmation = {
        on: '✅ Jogos cooperativos liberados para todos neste grupo.',
        admin: '👑 Jogos cooperativos restritos a admins neste grupo.',
        off: '🚫 Jogos cooperativos desativados neste grupo.',
      };
      await say(ctx, confirmation[mode]);
    },
    async ia(ctx, args = []) {
      if (!ctx.isGroup) return say(ctx, '🔒 Esta configuração só pode ser alterada em um grupo.');
      if (!(await isAdmin(ctx))) return say(ctx, '🔒 Apenas administradores do grupo podem alterar as configurações.');
      const value = args[0]?.toLowerCase();
      if (!['on', 'off'].includes(value)) {
        return say(ctx, `Use *${ctx.prefix}ia on* ou *${ctx.prefix}ia off*.`);
      }
      db.setGroupSettings(ctx.groupJid, { ai_enabled: value === 'on' ? 1 : 0 }, ctx.prefix);
      await say(ctx, `✅ IA ${value === 'on' ? 'ativada' : 'desativada'} neste grupo.`);
    },
    async bot(ctx, args = []) {
      if (!ctx.isGroup) return say(ctx, '🔒 Esta configuração só pode ser alterada em um grupo.');
      if (!isOwner(ctx)) {
        return say(ctx, '🔒 Apenas o dono do bot pode ligar ou desligar o bot neste grupo.');
      }
      const value = args[0]?.toLowerCase();
      if (!['on', 'off'].includes(value)) {
        return say(ctx, `Use *${ctx.prefix}bot on* ou *${ctx.prefix}bot off*.`);
      }
      db.setGroupSettings(ctx.groupJid, { bot_enabled: value === 'on' ? 1 : 0 }, ctx.prefix);
      await say(
        ctx,
        value === 'on'
          ? '✅ Bot ativado neste grupo.'
          : `🚫 Bot desativado neste grupo. Use *${ctx.prefix}bot on* ou *${ctx.prefix}ativar* para religar.`,
      );
    },
    async ativar(ctx) {
      return globalCommands.bot(ctx, ['on']);
    },
    async desativar(ctx) {
      return globalCommands.bot(ctx, ['off']);
    },
    async advertir(ctx, args = []) {
      if (!(await requireModerationPermission(ctx))) return;
      const target = moderationTarget(ctx);
      if (!target) return say(ctx, `⚠️ Use *${ctx.prefix}advertir @pessoa [motivo]* ou responda à mensagem dela.`);
      const reason = args.slice(ctx.mentionedJids?.length ? 1 : 0).join(' ').trim() || 'não informado';
      const warnings = db.addWarning(ctx.groupJid, target);
      let result = `⚠️ ${mentionText(target)} recebeu uma advertência (${warnings}/3).\nMotivo: ${reason}`;
      if (warnings >= 3) {
        if (!(await requireBotAdmin(ctx))) {
          result += `\nNão consegui remover ${mentionText(target)}: o bot precisa ser admin.`;
          return ctx.transport.sendText(ctx.groupJid, result, [target]);
        }
        const removed = await performGroupAction(ctx, 'remover a pessoa após a terceira advertência', async () => {
          await ctx.transport.updateGroupParticipants(ctx.groupJid, [target], 'remove');
        });
        if (removed) result += `\n🚪 ${mentionText(target)} foi removido do grupo ao atingir 3/3 advertências.`;
        return ctx.transport.sendText(ctx.groupJid, result, [target]);
      }
      return ctx.transport.sendText(ctx.groupJid, result, [target]);
    },
    async limparadv(ctx, _args = []) {
      if (!(await requireModerationPermission(ctx))) return;
      const target = moderationTarget(ctx);
      if (!target) return say(ctx, `⚠️ Use *${ctx.prefix}limparadv @pessoa* ou responda à mensagem dela.`);
      const removed = db.clearWarnings(ctx.groupJid, target);
      return ctx.transport.sendText(
        ctx.groupJid,
        removed
          ? `✅ Advertências de ${mentionText(target)} zeradas.`
          : `ℹ️ ${mentionText(target)} não tinha advertências.`,
        [target],
      );
    },
    async ban(ctx, _args = []) {
      if (!(await requireModerationPermission(ctx))) return;
      const target = moderationTarget(ctx);
      if (!target) return say(ctx, `⚠️ Use *${ctx.prefix}ban @pessoa* ou responda à mensagem dela.`);
      if (!(await requireBotAdmin(ctx))) return;
      const removed = await performGroupAction(ctx, 'remover a pessoa do grupo', async () => {
        await ctx.transport.updateGroupParticipants(ctx.groupJid, [target], 'remove');
      });
      if (removed) {
        return ctx.transport.sendText(ctx.groupJid, `🚪 ${mentionText(target)} foi removido do grupo.`, [target]);
      }
    },
    async fechar(ctx) {
      if (!(await requireModerationPermission(ctx))) return;
      if (!(await requireBotAdmin(ctx))) return;
      const updated = await performGroupAction(ctx, 'fechar o grupo', async () => {
        await ctx.transport.setGroupAnnouncement(ctx.groupJid, 'announcement');
      });
      if (updated) return say(ctx, '🔒 Grupo fechado: somente admins podem enviar mensagens.');
    },
    async abrir(ctx) {
      if (!(await requireModerationPermission(ctx))) return;
      if (!(await requireBotAdmin(ctx))) return;
      const updated = await performGroupAction(ctx, 'abrir o grupo', async () => {
        await ctx.transport.setGroupAnnouncement(ctx.groupJid, 'not_announcement');
      });
      if (updated) return say(ctx, '🔓 Grupo aberto: todos podem enviar mensagens.');
    },
    async adm(ctx, _args = []) {
      if (!(await requireModerationPermission(ctx))) return;
      const target = moderationTarget(ctx);
      if (!target) return say(ctx, `⚠️ Use *${ctx.prefix}adm @pessoa* ou responda à mensagem dela.`);
      if (!(await requireBotAdmin(ctx))) return;
      const promoted = await performGroupAction(ctx, 'promover a pessoa a admin', async () => {
        await ctx.transport.updateGroupParticipants(ctx.groupJid, [target], 'promote');
      });
      if (promoted) {
        return ctx.transport.sendText(ctx.groupJid, `✅ ${mentionText(target)} agora é admin.`, [target]);
      }
    },
    async rebaixar(ctx, _args = []) {
      if (!(await requireModerationPermission(ctx))) return;
      const target = moderationTarget(ctx);
      if (!target) return say(ctx, `⚠️ Use *${ctx.prefix}rebaixar @pessoa* ou responda à mensagem dela.`);
      if (!(await requireBotAdmin(ctx))) return;
      const demoted = await performGroupAction(ctx, 'remover o cargo de admin', async () => {
        await ctx.transport.updateGroupParticipants(ctx.groupJid, [target], 'demote');
      });
      if (demoted) {
        return ctx.transport.sendText(ctx.groupJid, `✅ O cargo de admin de ${mentionText(target)} foi removido.`, [target]);
      }
    },
    async apagar(ctx) {
      if (!(await requireModerationPermission(ctx))) return;
      if (!ctx.quotedKey) return say(ctx, `⚠️ Responda à mensagem que deseja apagar com *${ctx.prefix}apagar*.`);
      if (!(await requireBotAdmin(ctx))) return;
      const deleted = await performGroupAction(ctx, 'apagar a mensagem', async () => {
        await ctx.transport.deleteMessage(ctx.groupJid, ctx.quotedKey);
      });
      if (deleted) return say(ctx, '🗑️ Mensagem apagada para todos.');
    },
    async todos(ctx, args = []) {
      if (!(await requireModerationPermission(ctx))) return;
      if (typeof ctx.transport.getGroupMetadata !== 'function') {
        return say(ctx, '⚠️ Não consegui carregar os membros do grupo.');
      }
      try {
        const metadata = await ctx.transport.getGroupMetadata(ctx.groupJid);
        const participants = [...new Set((metadata.participants ?? [])
          .map((participant) => participant.id ?? participant.jid ?? participant.lid)
          .filter(Boolean))];
        if (!participants.length) return say(ctx, '⚠️ Não encontrei membros para mencionar.');
        const message = args.join(' ').trim();
        const text = `📢 *Aviso para todos*\n${message ? `\n${message}\n` : ''}\n${participants.map(mentionText).join(' ')}`;
        return ctx.transport.sendText(ctx.groupJid, text, participants);
      } catch (error) {
        log.error(`[${ctx.groupJid}] falha ao carregar membros para mencionar todos: ${errMsg(error)}`);
        return say(ctx, '⚠️ Não consegui carregar os membros do grupo para mencionar todos.');
      }
    },
    async regras(ctx) {
      if (!(await requireModerationPermission(ctx))) return;
      const rules = db.getGroupRules(ctx.groupJid);
      return say(ctx, rules ? `📜 *Regras do grupo*\n\n${rules}` : '📜 Ainda não há regras definidas para este grupo.');
    },
    async setregras(ctx, _args = [], rawText = '') {
      if (!(await requireModerationPermission(ctx))) return;
      const rules = rawText.trim();
      if (!rules) return say(ctx, `⚠️ Uso: *${ctx.prefix}setregras <texto das regras>*.`);
      db.setGroupRules(ctx.groupJid, rules);
      return say(ctx, '✅ Regras do grupo atualizadas.');
    },
    async bug(ctx, _args = [], rawText = '') {
      return sendFeedback(ctx, 'bug', rawText);
    },
    async sugestao(ctx, _args = [], rawText = '') {
      return sendFeedback(ctx, 'sugestao', rawText);
    },
    async responder(ctx, _args = [], rawText = '') {
      if (!(ctx.fromMe || isOwner(ctx))) {
        return say(ctx, `🔒 Só o dono do bot usa ${ctx.prefix}responder. Para falar com ele: ${ctx.prefix}bug ou ${ctx.prefix}sugestao.`);
      }
      const howTo = `↩️ No grupo de logs, responda (quote) a um aviso de bug/sugestão com *${ctx.prefix}responder <mensagem>*.`;
      const quotedId = ctx.quotedKey?.id;
      const feedback = ctx.groupJid === logGroupId && quotedId ? feedbacks.get(quotedId) : null;
      const answer = rawText.trim();
      if (!feedback || !answer) return say(ctx, howTo);
      let sent = false;
      try {
        sent = await ctx.transport.sendText(feedback.userJid, formatFeedbackAnswer(feedback, answer));
      } catch (error) {
        log.error(`falha ao enviar resposta de feedback: ${errMsg(error)}`);
      }
      if (!sent) return say(ctx, '⚠️ Não consegui enviar a resposta no privado. Tente novamente.');
      feedbacks.markReplied(quotedId);
      return say(ctx, `✅ Resposta enviada no privado de ${feedback.name}.`);
    },
    async aviso(ctx, args = [], rawText) {
      if (!isOwner(ctx)) {
        await say(ctx, '🔒 Apenas o dono do bot pode enviar avisos.');
        return;
      }
      const parsed = parseAvisoArgs(rawText ?? args.join(' '));
      if (parsed.scheduleError) {
        await say(ctx, `⚠️ ${parsed.scheduleError}`);
        return;
      }
      const { simulate, hereOnly, title, scheduledAt, message } = parsed;
      if (!message) {
        await say(
          ctx,
          `📢 Use: *${ctx.prefix}aviso <mensagem>*\n` +
          `• *--titulo "TÍTULO"* — define título customizado (padrão: \`AVISO\`)\n` +
          `• *--hora HH:MM* ou *--em 30m/2h* — agenda o envio\n` +
          `• *--simular* ou *--dry* — lista os grupos que receberiam o aviso sem enviar nada\n` +
          `• *--aqui* — envia somente no grupo atual`,
        );
        return;
      }
      const announcement = `📢 *${title}*\n\n${message}`;
      const formatScheduled = (ts) => new Date(ts).toLocaleString('pt-BR', {
        hour: '2-digit',
        minute: '2-digit',
        day: '2-digit',
        month: '2-digit',
      });
      const report = async (sentCount, failedCount) => {
        const groupLabel = sentCount === 1 ? 'grupo' : 'grupos';
        const failureNote = failedCount
          ? ` (${failedCount} ${failedCount === 1 ? 'grupo não recebeu' : 'grupos não receberam'})`
          : '';
        await say(ctx, `✅ Aviso enviado para ${sentCount} ${groupLabel}.${failureNote}`);
      };
      const sendToGroups = async (transport, groups, text, reportFn) => {
        let sentCount = 0;
        let failedCount = 0;
        for (const [index, groupJid] of groups.entries()) {
          if (index > 0 && announceDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, announceDelayMs));
          }
          try {
            const sent = await transport.sendText(groupJid, text);
            if (sent === false) failedCount++;
            else sentCount++;
          } catch (error) {
            failedCount++;
            log.error(`falha ao enviar aviso para ${groupJid}: ${errMsg(error)}`);
          }
        }
        await reportFn(sentCount, failedCount);
      };
      const scheduleDelivery = (transport, groups, text, targetMs, reportFn) => {
        const delayMs = Math.max(0, targetMs - Date.now());
        const entry = { id: `aviso-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, groups, text, scheduledAt: targetMs };
        scheduledAvisosStore.set([...scheduledAvisosStore.data, entry]);
        scheduledAvisosStore.save();
        const timer = setTimeout(() => {
          scheduledAvisoTimers.delete(timer);
          scheduledAvisosStore.set(scheduledAvisosStore.data.filter((item) => item.id !== entry.id));
          scheduledAvisosStore.save();
          void sendToGroups(transport, groups, text, reportFn).catch((error) => {
            log.error(`falha ao enviar aviso agendado: ${errMsg(error)}`);
          });
        }, delayMs);
        timer.unref?.();
        scheduledAvisoTimers.add(timer);
      };

      if (hereOnly && !simulate) {
        if (!ctx.groupJid) {
          await say(ctx, '⚠️ Não consegui identificar o grupo atual para enviar o aviso.');
          return;
        }
        if (scheduledAt) {
          scheduleDelivery(ctx.transport, [ctx.groupJid], announcement, scheduledAt, report);
          await say(ctx, `⏰ Aviso *"${title}"* agendado para *${formatScheduled(scheduledAt)}* neste grupo.`);
          return;
        }
        await sendToGroups(ctx.transport, [ctx.groupJid], announcement, report);
        return;
      }

      const provider = typeof getActiveGroups === 'function'
        ? getActiveGroups
        : typeof ctx.transport?.getActiveGroups === 'function'
          ? ctx.transport.getActiveGroups.bind(ctx.transport)
          : typeof ctx.getActiveGroups === 'function'
            ? ctx.getActiveGroups
            : null;
      if (!provider) {
        await say(ctx, '⚠️ Não consegui consultar os grupos ativos neste momento.');
        return;
      }
      let activeGroups;
      try {
        activeGroups = await provider();
      } catch (error) {
        log.error(`falha ao listar grupos ativos para aviso: ${errMsg(error)}`);
        await say(ctx, '⚠️ Não consegui consultar os grupos ativos neste momento.');
        return;
      }
      const groups = [...new Set(
        (Array.isArray(activeGroups) ? activeGroups : [])
          .filter((jid) => typeof jid === 'string' && jid.trim())
          .map((jid) => jid.trim()),
      )];
      if (!groups.length) {
        await say(ctx, '⚠️ Nenhum grupo ativo encontrado para enviar o aviso.');
        return;
      }
      const groupLabel = groups.length === 1 ? 'grupo' : 'grupos';
      if (simulate) {
        const groupList = groups.map((groupJid, index) => `${index + 1}. ${groupJid}`).join('\n');
        const scheduleNote = scheduledAt ? `\nAgendado para: *${formatScheduled(scheduledAt)}*` : '';
        await say(
          ctx,
          `🧪 *Simulação de aviso* — nenhuma mensagem foi enviada.\n\n` +
          `Título: *${title}*${scheduleNote}\n` +
          `Mensagem:\n${message}\n\n` +
          `Grupos que receberiam (${groups.length}):\n${groupList}\n\n` +
          `Total: ${groups.length} ${groupLabel}.`,
        );
        return;
      }

      const scheduleLine = scheduledAt ? `\n⏰ Envio agendado para: *${formatScheduled(scheduledAt)}*\n` : '';
      const previewText =
        `⚠️ *Confirmação de aviso*\n\n` +
        `Prévia da mensagem para *${groups.length} ${groupLabel}*:${scheduleLine}\n\n` +
        `${announcement}\n\n` +
        `Reaja a esta mensagem com 👍 para *confirmar o envio* ou 👎 para *cancelar* (expira em ${Math.round(avisoConfirmLimitMs / 1000)}s).`;
      let previewKey = null;
      if (typeof ctx.transport.sendTextAndGetKey === 'function') {
        const res = await ctx.transport.sendTextAndGetKey(ctx.groupJid, previewText);
        if (res && typeof res === 'object') previewKey = res;
      } else {
        await ctx.transport.sendText(ctx.groupJid, previewText);
      }
      if (!previewKey?.id) {
        await say(ctx, '⚠️ Não consegui registrar a mensagem de confirmação para reação. Envio cancelado por segurança.');
        return;
      }

      const confirmation = {
        groupJid: ctx.groupJid,
        messageId: previewKey.id,
        groups,
        announcement,
        title,
        scheduledAt,
        formatScheduled,
        sendToGroups,
        scheduleDelivery,
        report,
        transport: ctx.transport,
        timer: null,
      };
      confirmation.timer = setTimeout(() => {
        if (pendingAvisoConfirmations.get(previewKey.id) !== confirmation) return;
        pendingAvisoConfirmations.delete(previewKey.id);
        Promise.resolve(confirmation.transport.sendText(
          confirmation.groupJid,
          '⏱️ Tempo limite esgotado! Envio de aviso cancelado.',
        )).catch((error) => log.error(`falha ao avisar cancelamento de aviso: ${errMsg(error)}`));
      }, avisoConfirmLimitMs);
      confirmation.timer.unref?.();
      pendingAvisoConfirmations.set(previewKey.id, confirmation);
    },
    async ajuda(ctx, args = []) {
      const category = args[0]?.trim();
      if (category) {
        const categoryMsg = helpCategoryText(ctx.prefix, category, isOwner(ctx));
        if (categoryMsg) {
          await say(ctx, categoryMsg);
          return;
        }
      }
      await say(ctx, helpText(ctx.prefix, isOwner(ctx)));
    },
    async figurinhas(ctx) {
      await say(ctx, helpCategoryText(ctx.prefix, 'figurinhas', isOwner(ctx)));
    },
    async economia(ctx) {
      const p = ctx.prefix;
      await say(
        ctx,
        `💚 *Guia da Economia Pisholau*\n\n` +
          `💰 *Como ganhar moedas*\n` +
          `• *${p}daily*: 150–250 moedas + bônus de sequência (+25/dia, até 500).\n` +
          `• *${p}moedas*: consulta rápida do saldo (e *${p}saldo* mostra tudo).\n` +
          `• *${p}empregos* / *${p}emprego <nome|número>*: escolha sua carreira (Panfleteiro ao Magnata).\n` +
          `• *${p}trabalhar*: renda do emprego a cada 30min.\n` +
          `• *${p}crime*: 55% de chance de lucro; 45% de multa (nunca negativa), a cada 1h.\n` +
          `• Jogos: Gartic/Bandeira +15 moedas por acerto; Forca/Termo 75–100 por vitória; Show do Milhão 20–300 conforme o progresso.\n` +
          `• Subir de nível rende *500 + (nível × 100)* moedas por nível cruzado.\n\n` +
          `📈 *Progressão e banco*\n` +
          `• *${p}saldo*: carteira, banco, emprego, bolsa e cooldowns.\n` +
          `• *${p}depositar <valor|tudo>* e *${p}sacar <valor|tudo>*: mova moedas para o banco, que é 100% seguro contra roubo.\n` +
          `• *${p}pix @pessoa <valor>*: transferência carteira → carteira.\n` +
          `• *${p}roubar @pessoa*: tenta levar 20% da carteira (nunca do banco), 1h de intervalo; se falhar, paga multa.\n` +
          `• *${p}ricos*: ranking somando carteira + banco + Mini-Bolsa.\n` +
          `• ${p}ranking — usuários com mais moedas (grupo/global).\n\n` +
          `🎲 *Diversão e apostas (máx. ${MAX_BET} moedas)*\n` +
          `• *${p}cara <valor>* / *${p}coroa <valor>*: moeda 50/50.\n` +
          `• *${p}slot <valor>*: 3 iguais = 5x · 2 iguais = 2x.\n` +
          `• *${p}x1 @pessoa <valor>*: duelo; a pessoa aceita com *${p}aceitar*.\n` +
          `• *${p}blackjack <valor>*: *${p}pedir* compra carta, *${p}parar* encerra; vitória 2x, blackjack natural 2,5x, empate devolve.\n\n` +
          `📊 *Mini-Bolsa*\n` +
          `• *${p}bolsa*: cotações, notícias e tempo para atualizar (1 ciclo por hora).\n` +
          `• *${p}comprar <código> <valor|tudo>*: investe carteira/banco em TES, LAN, FUT ou PSC.\n` +
          `• *${p}vender <código> <qtd|tudo>*: vende ao preço atual e credita na carteira.\n` +
          `• TES nunca cai; LAN, FUT e PSC oscilam mais. Ações não podem ser roubadas.\n\n` +
          `🏦 *Custos*: casamento *${MARRIAGE_COST} moedas* de cada um (VIP grátis) · temas de perfil *1.000–2.500 moedas*.\n` +
          `📚 Detalhes extras: *${p}ajuda economia* e *${p}ajuda social*.`,
      );
    },
    async social(ctx) {
      await say(ctx, helpCategoryText(ctx.prefix, 'social', isOwner(ctx)));
    },
    async downloads(ctx) {
      await say(ctx, helpCategoryText(ctx.prefix, 'downloads', isOwner(ctx)));
    },
    async utilitarios(ctx) {
      await say(ctx, helpCategoryText(ctx.prefix, 'utilitarios', isOwner(ctx)));
    },
    async admin(ctx) {
      await say(ctx, helpCategoryText(ctx.prefix, 'admin', isOwner(ctx)));
    },
    async sistema(ctx) {
      await say(ctx, helpCategoryText(ctx.prefix, 'sistema', isOwner(ctx)));
    },
    async ping(ctx) {
      const localStartedAt = performance.now();
      const messageKey = await ctx.transport.sendTextAndGetKey(ctx.groupJid, '🏓 Calculando ping...');
      if (!messageKey) return;

      const sentAt = performance.now();
      const receivedAt = Number(ctx.receivedAt);
      const MAX_PLAUSIBLE_PING_MS = 60_000;
      let latency = Number.isFinite(receivedAt) ? sentAt - receivedAt : Number.NaN;
      if (!Number.isFinite(latency) || latency < 0 || latency > MAX_PLAUSIBLE_PING_MS) {
        // receivedAt só vale se vier do relógio monotônico interno; nunca mistura timestamp do WhatsApp.
        latency = sentAt - localStartedAt;
      }
      if (!Number.isFinite(latency) || latency < 0) latency = 0;
      latency = Math.min(latency, MAX_PLAUSIBLE_PING_MS);
      await ctx.transport.editText(
        ctx.groupJid,
        messageKey,
        `🏓 Pong! • Latência: *${latency.toFixed(1)} ms* • Online há *${formatUptime(process.uptime())}*`,
      );
    },
    async id(ctx) {
      const userJid = ctx.mentionedJids?.[0] ?? ctx.repliedJid ?? ctx.senderJid;
      await say(ctx, `🆔 ID do chat: \`${ctx.groupJid}\`\n👤 ID do usuário: \`${userJid}\``);
    },
    async backup(ctx) {
      if (!isOwner(ctx)) {
        await say(ctx, `🔒 Apenas o dono do bot pode usar ${ctx.prefix}backup.`);
        return;
      }
      if (typeof triggerBackup !== 'function') {
        await say(ctx, '⚠️ Serviço de backup indisponível neste momento.');
        return;
      }
      await say(ctx, '💾 Gerando backup seguro do banco...');
      try {
        const result = await triggerBackup({ reason: 'manual', chatJid: ctx.groupJid });
        if (!result?.ok) {
          await say(ctx, `❌ Não consegui gerar o backup: ${result?.error ?? 'erro desconhecido'}`);
          return;
        }
        const size = result.size != null ? ` (${formatBytes(result.size)})` : '';
        const destination = result.sent === false
          ? 'Salvo localmente; não consegui enviar no seu PV.'
          : 'Enviado no seu PV 📲.';
        await say(ctx, `✅ Backup *${result.fileName ?? 'do banco'}* gerado${size}. ${destination}`);
      } catch (error) {
        log.error(`[${ctx.groupJid}] falha no ${ctx.prefix}backup: ${errMsg(error)}`);
        await say(ctx, '❌ Não consegui gerar o backup agora. Tente novamente em instantes.');
      }
    },
    async status(ctx) {
      if (!isOwner(ctx)) {
        await say(ctx, `🔒 Apenas o dono do bot pode consultar o status.`);
        return;
      }
      try {
        const diag = typeof runDiagnostics === 'function'
          ? await runDiagnostics()
          : await collectDiagnostics({ dbPath: dbPath || process.env.DB_PATH || 'data/pisholau.db' });
        const connected = typeof diag?.connected === 'boolean'
          ? diag.connected
          : ctx.transport?.isConnected?.() ?? null;
        await say(ctx, formatDiagnosticsMessage(diag, { connected }));
      } catch (error) {
        log.error(`[${ctx.groupJid}] falha no ${ctx.prefix}status: ${errMsg(error)}`);
        await say(ctx, '❌ Não consegui coletar o diagnóstico agora. Tente novamente em instantes.');
      }
    },
  };

  // Aliases de !ajuda
  globalCommands.help = globalCommands.ajuda;
  globalCommands.menu = globalCommands.ajuda;
  globalCommands.falar = globalCommands.tts;
  globalCommands.profile = globalCommands.perfil;
  globalCommands.dinheiro = globalCommands.money;
  globalCommands.moedas = globalCommands.money;
  globalCommands.baixar = globalCommands.dl;
  globalCommands.caraoucoroa = globalCommands.moeda;
  globalCommands.sorteioitens = globalCommands.sorteioitem;
  globalCommands['utilitários'] = globalCommands.utilitarios;
  globalCommands.diario = globalCommands.daily;
  globalCommands.mochila = globalCommands.inventario;
  globalCommands.removeradv = globalCommands.limparadv;
  globalCommands.marcar = globalCommands.todos;
  globalCommands.s = globalCommands.fig;
  globalCommands.sticker = globalCommands.fig;
  globalCommands.bgcustom = globalCommands.bg;
  globalCommands.rename = globalCommands.renomear;
  globalCommands['sugestão'] = globalCommands.sugestao;
  globalCommands['divórcio'] = globalCommands.divorcio;
  globalCommands.divorciar = globalCommands.divorcio;
  globalCommands.saude = globalCommands.status;
  globalCommands['saúde'] = globalCommands.status;
  globalCommands['vip+'] = globalCommands.listavipplus;

  const isThumbUp = (emoji) => /^👍[\u{1f3fb}-\u{1f3ff}]?$/u.test(emoji);
  const isThumbDown = (emoji) => /^👎[\u{1f3fb}-\u{1f3ff}]?$/u.test(emoji);
  const isMarriageAcceptEmoji = (emoji) => isThumbUp(emoji) || ['💍', '❤️', '❤', '✅', '😍'].includes(emoji);
  const isMarriageRejectEmoji = (emoji) => isThumbDown(emoji) || ['❌', '💔'].includes(emoji);

  async function finalizeMarriageProposal(ctx, proposal) {
    clearTimeout(proposal.timer);
    pendingProposals.delete(proposal.proposalKey);
    if (proposal.messageId) pendingProposals.delete(`msg:${proposal.messageId}`);

    const freeByVipNow = hasVipAccess(db, proposal.proposerJid)
      || hasVipAccess(db, proposal.targetJid);
    const cost = (proposal.freeMarriage || freeByVipNow) ? 0 : MARRIAGE_COST;
    const result = db.marryUsers(proposal.proposerJid, proposal.targetJid, cost);
    if (!result.ok) {
      if (result.reason === 'already_married') {
        await proposal.transport.sendText(
          proposal.groupJid,
          '💍 Um dos participantes já se casou com outra pessoa antes da confirmação!',
          [proposal.proposerJid, proposal.targetJid],
        );
        return;
      }
      if (result.reason === 'insufficient_funds') {
        await proposal.transport.sendText(
          proposal.groupJid,
          `💸 Casamento cancelado! Saldo insuficiente (cada um precisa de *${MARRIAGE_COST} moedas* sem VIP; um dos dois ser VIP libera de graça).`,
          [proposal.proposerJid, proposal.targetJid],
        );
        return;
      }
      await proposal.transport.sendText(
        proposal.groupJid,
        '⚠️ Não foi possível finalizar o casamento agora.',
      );
      return;
    }

    const nameA = displayNameFor(ctx, proposal.proposerJid);
    const nameB = displayNameFor(ctx, proposal.targetJid);
    const marriageCostLine = result.cost > 0
      ? `💸 Foram descontadas *${result.cost} moedas* de cada um.`
      : `💎 *Casamento VIP:* grátis para os dois — nenhuma moeda foi descontada.`;
    const caption =
      `🎉💍 *CASAMENTO REALIZADO!* 💍🎉\n\n` +
      `Parabéns, @${jidToNumber(proposal.proposerJid)} e @${jidToNumber(proposal.targetJid)}!\n` +
      `Vocês agora são oficialmente casados globalmente!\n` +
      `${marriageCostLine}\n` +
      `✨ Bônus ativo: *+10% de XP* quando interagirem no mesmo grupo!`;
    try {
      const [avatarA, avatarB] = await Promise.all([
        resolveProfileAvatar({ ...ctx, transport: proposal.transport, groupJid: proposal.groupJid }, proposal.proposerJid, 'casamento'),
        resolveProfileAvatar({ ...ctx, transport: proposal.transport, groupJid: proposal.groupJid }, proposal.targetJid, 'casamento'),
      ]);
      const card = await generateMarriageCard({ nameA, nameB, avatarA, avatarB });
      if (typeof proposal.transport.sendImage === 'function') {
        await proposal.transport.sendImage(proposal.groupJid, card, caption, [proposal.proposerJid, proposal.targetJid]);
      } else {
        await proposal.transport.sendText(proposal.groupJid, caption, [proposal.proposerJid, proposal.targetJid]);
      }
    } catch (error) {
      log.warn(`[${proposal.groupJid}] falha ao gerar arte de casamento; enviando texto (${errMsg(error)}).`);
      await proposal.transport.sendText(proposal.groupJid, caption, [proposal.proposerJid, proposal.targetJid]);
    }
  }

  async function handleReaction(reactionCtx) {
    const messageId = reactionCtx?.targetMessageId ?? reactionCtx?.targetKey?.id;
    const emoji = String(reactionCtx?.emoji ?? '').trim();
    if (!messageId || !emoji) return;

    const avisoConfirm = pendingAvisoConfirmations.get(messageId);
    if (avisoConfirm) {
      if (!isOwner(reactionCtx)) return;
      if (isThumbUp(emoji)) {
        clearTimeout(avisoConfirm.timer);
        pendingAvisoConfirmations.delete(messageId);
        if (avisoConfirm.scheduledAt && avisoConfirm.scheduledAt > Date.now()) {
          avisoConfirm.scheduleDelivery(
            avisoConfirm.transport,
            avisoConfirm.groups,
            avisoConfirm.announcement,
            avisoConfirm.scheduledAt,
            avisoConfirm.report,
          );
          const label = avisoConfirm.groups.length === 1 ? 'grupo' : 'grupos';
          await avisoConfirm.transport.sendText(
            avisoConfirm.groupJid,
            `⏰ Aviso *"${avisoConfirm.title}"* agendado para *${avisoConfirm.formatScheduled(avisoConfirm.scheduledAt)}* (${avisoConfirm.groups.length} ${label}).`,
          );
        } else {
          await avisoConfirm.sendToGroups(
            avisoConfirm.transport,
            avisoConfirm.groups,
            avisoConfirm.announcement,
            avisoConfirm.report,
          );
        }
      } else if (isThumbDown(emoji)) {
        clearTimeout(avisoConfirm.timer);
        pendingAvisoConfirmations.delete(messageId);
        await avisoConfirm.transport.sendText(avisoConfirm.groupJid, '❌ Envio de aviso cancelado.');
      }
      return;
    }

    const proposal = pendingProposals.get(`msg:${messageId}`);
    if (proposal) {
      if (resolveCanonicalId(reactionCtx.senderJid) !== proposal.targetCanonical) return;
      if (isMarriageAcceptEmoji(emoji)) {
        await finalizeMarriageProposal(reactionCtx, proposal);
      } else if (isMarriageRejectEmoji(emoji)) {
        clearTimeout(proposal.timer);
        pendingProposals.delete(proposal.proposalKey);
        pendingProposals.delete(`msg:${messageId}`);
        await proposal.transport.sendText(
          proposal.groupJid,
          `💔 @${jidToNumber(proposal.targetJid)} recusou o pedido de casamento de @${jidToNumber(proposal.proposerJid)}.`,
          [proposal.targetJid, proposal.proposerJid],
        );
      }
    }
  }

  // Compatibilidade com gameManagers mínimos usados em testes ({ get, has }).
  function getPlayerSession(groupJid, playerId) {
    if (typeof gameManager?.getPlayerSession === 'function') {
      return gameManager.getPlayerSession(groupJid, playerId) ?? null;
    }
    if (typeof gameManager?.sessions === 'function') {
      return gameManager.sessions().find((session) =>
        session && !session.ended && session.groupJid === groupJid
        && session.mode === 'solo' && session.ownerId === playerId) ?? null;
    }
    const session = gameManager?.get?.(groupJid, playerId) ?? null;
    return session?.mode === 'solo' && session.ownerId === playerId ? session : null;
  }

  function getCooperativeSession(groupJid) {
    if (typeof gameManager?.getCooperative === 'function') {
      return gameManager.getCooperative(groupJid) ?? null;
    }
    if (typeof gameManager?.sessions === 'function') {
      return gameManager.sessions().find((session) =>
        session && !session.ended && session.groupJid === groupJid
        && (session.mode === 'coop' || session.mode == null)) ?? null;
    }
    const session = gameManager?.get?.(groupJid) ?? null;
    return session && (session.mode === 'coop' || session.mode == null) ? session : null;
  }

  async function handleCommand(ctx, text) {
    const commandText = text.slice(ctx.prefix.length).trim();
    const [raw = '', ...args] = commandText.split(/\s+/);
    const cmd = raw.toLowerCase();

    const global = Object.hasOwn(globalCommands, cmd) ? globalCommands[cmd] : undefined;
    const startGame = startCommands.get(cmd);
    const candidates = gameCommands.get(cmd) ?? [];
    const soloForPlayer = getPlayerSession(ctx.groupJid, ctx.senderJid);
    const activeCoop = getCooperativeSession(ctx.groupJid);
    const activeSessions = [soloForPlayer, activeCoop].filter(Boolean);
    const activeNow = soloForPlayer ?? activeCoop ?? null;
    // Prefere a partida individual do próprio jogador; se o comando não for dela,
    // usa o cooperativo do grupo. Sem partida, cai no primeiro (só para a mensagem de "não há partida").
    const commandSession = activeSessions.find((session) =>
      candidates.some((game) => game.type === session.type)) ?? null;
    const inGame = candidates.find((game) => game.type === commandSession?.type) ?? candidates[0];

    // !parar tem comportamento proprio em alguns jogos (ex.: o Show do Milhao permite
    // que o jogador da partida pare sem precisar de privilegios de admin).
    if (cmd === 'parar') {
      let stopping = activeNow;
      if (!stopping && await isAdmin(ctx)) {
        stopping = activeCoop ?? gameManager.get(ctx.groupJid);
      }
      if (stopping) {
        const game = byType.get(stopping.type);
        const allowed = stopping.mode === 'solo' && stopping.ownerId === ctx.senderJid
          ? true
          : await isAdmin(ctx);
        if (!allowed) {
          return say(
            ctx,
            stopping.mode === 'solo'
              ? '🔒 Só quem iniciou a partida ou um admin do grupo pode encerrá-la.'
              : '🔒 Só admins do grupo podem encerrar a partida.',
          );
        }
        if (game?.onStop) return game.onStop(ctx, stopping);
        stopping.end();
        return say(ctx, '🛑 Partida encerrada.');
      }
    }

    if (!global && !startGame && !inGame) {
      // Permite palpitar usando "!palavra" (útil para testar no próprio número com ALLOW_SELF_COMMANDS)
      const active = activeNow;
      if (active && (active.mode !== 'solo' || active.ownerId === ctx.senderJid)) {
        const guessText = text.slice(ctx.prefix.length).trim();
        if (guessText) {
          await byType.get(active.type)?.onMessage?.({ ...ctx, text: guessText }, active);
        }
      }
      return;
    }
    if (rateLimited(ctx)) return;
    if (heavyMediaCommands.has(cmd)
      && await enforceHeavyCooldown(ctx, 'media', heavyCooldownMs)) return;

    if (global) {
      const rawArgs = [
        'bio', 'setregras', 'bug', 'sugestao', 'sugestão', 'responder', 'aviso',
        'clima', 'sorteio', 'sorteioitem', 'sorteioitens', 'enquete', 'mp3', 'tts', 'falar', 'ship',
      ].includes(cmd)
        ? commandText.slice(raw.length).trim()
        : undefined;
      return global(ctx, args, rawArgs);
    }

    // Comando que inicia partida (ex.: !gartic)
    if (startGame) {
      const settings = ctx.groupSettings;
      if (ctx.isGroup) {
        const coopMode = getCoopMode(settings);
        const individualsEnabled = Boolean(settings.allow_individual);
        if (coopMode === 'off' && !individualsEnabled) {
          return say(ctx, gameStartBlockedMessage(ctx, startGame.mode));
        }
        if (startGame.mode === 'solo' && !individualsEnabled) {
          return say(ctx, gameStartBlockedMessage(ctx, startGame.mode));
        }
        if (startGame.mode === 'coop' && coopMode === 'off') {
          return say(ctx, gameStartBlockedMessage(ctx, startGame.mode));
        }
        if (startGame.mode === 'coop' && coopMode === 'admin' && !(await isAdmin(ctx))) {
          return say(ctx, gameStartBlockedMessage(ctx, startGame.mode));
        }
      }
      const playerSession = getPlayerSession(ctx.groupJid, ctx.senderJid);
      if (startGame.mode === 'solo' && playerSession) {
        const name = byType.get(playerSession.type)?.name ?? playerSession.type;
        return say(ctx, `⚠️ Já existe uma partida de *${name}* em andamento. Use *${ctx.prefix}parar* para encerrar.`);
      }
      // Revalida a exclusividade cooperativa depois de eventuais awaits de permissão.
      // Jogos individuais podem iniciar mesmo com uma partida cooperativa rodando.
      if (startGame.mode === 'coop') {
        const runningCoop = getCooperativeSession(ctx.groupJid);
        if (runningCoop) {
          const name = byType.get(runningCoop.type)?.name ?? runningCoop.type;
          return say(ctx, `⚠️ Já existe uma partida cooperativa de *${name}* em andamento neste grupo.`);
        }
      }
      const session = gameManager.create(ctx.groupJid, startGame.type, {
        mode: startGame.mode,
        ownerId: startGame.mode === 'solo' ? ctx.senderJid : null,
      });
      if (!session) {
        if (startGame.mode === 'coop') {
          const runningCoop = getCooperativeSession(ctx.groupJid);
          if (runningCoop) {
            const name = byType.get(runningCoop.type)?.name ?? runningCoop.type;
            return say(ctx, `⚠️ Já existe uma partida cooperativa de *${name}* em andamento neste grupo.`);
          }
        }
        return say(ctx, '⚠️ Você já tem uma partida em andamento neste grupo.');
      }
      session.ctx = ctx;
      try {
        await startGame.start(ctx, session, args);
      } catch (e) {
        log.error(`[${ctx.groupJid}] falha ao iniciar ${startGame.type}: ${errMsg(e)}`);
        session.end();
        await say(ctx, '😕 Ocorreu um erro ao iniciar o jogo. Tente novamente.');
      }
      return;
    }

    if (inGame?.commandsWithoutSession?.includes(cmd) && (!commandSession || commandSession.type !== inGame.type)) {
      return inGame.onCommand(ctx, cmd, null, args);
    }

    // Comando de jogo em andamento (ex.: !dica, !pular)
    if (
      !commandSession &&
      ['dica', 'pular'].includes(cmd) &&
      candidates.some((game) => game.type === 'gartic' || game.type === 'bandeira')
    ) {
      return say(ctx, 'Não há nenhuma partida de Gartic ou Bandeira em andamento no momento.');
    }
    if (!commandSession || commandSession.type !== inGame.type) {
      return say(ctx, `Não há partida de *${inGame.name}* em andamento. Use *${ctx.prefix}${inGame.startCommands[0]}* para começar.`);
    }
    if (commandSession.mode === 'solo' && commandSession.ownerId !== ctx.senderJid) return;
    await inGame.onCommand(ctx, cmd, commandSession, args);
  }

  function findSoloSessionForOther(groupJid, senderJid) {
    const senderKey = resolveCanonicalId(senderJid);
    const sessions = typeof gameManager.sessions === 'function'
      ? gameManager.sessions()
      : [];
    const active = sessions.filter((session) =>
      session && !session.ended && session.groupJid === groupJid);
    const soloForOther = active
      .filter((session) => session.mode === 'solo'
        && session.ownerId
        && resolveCanonicalId(session.ownerId) !== senderKey)
      .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
    if (soloForOther.length) return soloForOther[0];
    if (typeof gameManager.sessions !== 'function') {
      const fallback = gameManager.get(groupJid);
      if (fallback?.mode === 'solo'
        && fallback.ownerId
        && resolveCanonicalId(fallback.ownerId) !== senderKey) return fallback;
    }
    return null;
  }

  function isGameAnswerAttempt(text, session) {
    const raw = String(text ?? '').trim();
    if (!raw || raw.length > 120) return false;
    const question = session?.data?.question;
    const hasOptions = Array.isArray(question?.options);
    if (session?.type === 'milhao' || hasOptions) {
      const upper = raw.toUpperCase();
      if (/^[A-D]$/.test(upper) || /^[1-4]$/.test(raw)) return true;
      if (hasOptions) {
        const normalized = raw
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '');
        if (normalized && question.options.some((option) => {
          const candidate = String(option ?? '').trim();
          if (!candidate) return false;
          if (candidate.toLowerCase() === raw.toLowerCase()) return true;
          return candidate
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '') === normalized;
        })) return true;
      }
    }
    if (session?.type === 'termo' && /^[\p{L}]{5}$/u.test(raw)) return true;
    return false;
  }

  async function handleIntruderAttempt(ctx, session) {
    const cooldownKey = `${ctx.groupJid}|${resolveCanonicalId(ctx.senderJid)}`;
    const now = Date.now();
    const previous = intruderCooldown.get(cooldownKey) ?? 0;
    if (now - previous < intruderCooldownLimitMs) return;
    intruderCooldown.set(cooldownKey, now);
    if (intruderCooldown.size > 5_000) {
      for (const [key, timestamp] of intruderCooldown) {
        if (now - timestamp > intruderCooldownLimitMs * 6) intruderCooldown.delete(key);
      }
    }

    const playerJid = session.ownerId;
    if (!playerJid) return;
    const playerName = String(session.data?.starterName ?? '').trim()
      || otherPlayerName(ctx, playerJid);
    const gameName = byType.get(session.type)?.name ?? session.type;
    const tagIntruder = `@${jidToNumber(ctx.senderJid)}`;
    const tagPlayer = `@${jidToNumber(playerJid)}`;
    const template = INTRUDER_REPLY_TEMPLATES[
      Math.floor(Math.random() * INTRUDER_REPLY_TEMPLATES.length)
    ];
    let answer = String(template({
      intruder: tagIntruder,
      player: tagPlayer,
      playerName,
      game: gameName,
    }) ?? '').trim();
    if (!new RegExp(`${tagIntruder}(?!\\d)`).test(answer)) answer = `${tagIntruder} ${answer}`;
    if (!new RegExp(`${tagPlayer}(?!\\d)`).test(answer)) answer = `${answer} ${tagPlayer}`;
    try {
      await sendAiReply(ctx, answer, { memberMentions: [ctx.senderJid, playerJid] });
    } catch (error) {
      log.error(`[${ctx.groupJid}] falha ao responder intruso do jogo: ${errMsg(error)}`);
    }
  }

  /** Ponto de entrada: chamado para cada mensagem de texto recebida. */
  async function handle(rawCtx) {
    const startedAt = rawCtx.receivedAt ?? performance.now();
    let commandName = null;
    try {
      // if (!rawCtx.isGroup) return; // v1: apenas grupos
      const groupPrefix = rawCtx.isGroup ? db.getGroupPrefix(rawCtx.groupJid) ?? null : null;
      const hasCustomGroupPrefix = Boolean(rawCtx.isGroup && groupPrefix);
      const activePrefix = groupPrefix ?? prefix;
      const groupSettings = rawCtx.isGroup
        ? db.getGroupSettings(rawCtx.groupJid)
        : {
            prefix: null,
            allow_individual: 1,
            coop_admin_only: 0,
            coop_enabled: 1,
            xp_enabled: 1,
            games_enabled: 1,
            ai_enabled: 1,
            bot_enabled: 1,
          };
      const ctx = { ...rawCtx, db, gameManager, prefix: activePrefix, groupSettings, startedAt };
      const pushName = typeof ctx.senderName === 'string' ? ctx.senderName.trim() : '';
      if (pushName && !(ctx.senderJid.endsWith('@lid') && pushName === jidToNumber(ctx.senderJid))) {
        db.setUserName(ctx.senderJid, pushName);
      }
      const text = (ctx.text ?? '').trim();
      if (!text) return;

      // Prefixo do comando: com prefixo personalizado no grupo, SOMENTE ele vale.
      // Sem prefixo personalizado, usa o prefixo global (e "!" como legado).
      const commandPrefix = text.startsWith(activePrefix)
        ? activePrefix
        : (!hasCustomGroupPrefix && text.startsWith('!') ? '!' : null);

      // Prefixo global (e o legado "!") não respondem mais em grupos com prefixo
      // personalizado — nem caem em IA/auto-resposta por engano.
      if (hasCustomGroupPrefix && !commandPrefix
        && ((prefix && text.startsWith(prefix)) || text.startsWith('!'))) {
        return;
      }

      if (ctx.isGroup && !ctx.groupSettings.bot_enabled) {
        if (!commandPrefix) return;
        const [rawCmd = '', firstArg = ''] = text.slice(commandPrefix.length).trim().split(/\s+/);
        const cmd = rawCmd.toLowerCase();
        const isReactivate = cmd === 'ativar' || (cmd === 'bot' && firstArg.toLowerCase() === 'on');
        if (!isReactivate) return;
      }

      // Comandos válidos SEMPRE retornam aqui, antes de alias, auto-respostas,
      // jogos ou qualquer gatilho de menção/palavra-chave da IA.
      if (commandPrefix) {
        commandName = text.split(/\s+/)[0];
        const commandCtx = commandPrefix === activePrefix ? ctx : { ...ctx, prefix: commandPrefix };
        return await handleCommand(commandCtx, text);
      }

      if (ctx.isGroup && !ctx.fromMe && hasAliasStatement(text)) {
        try {
          await learnAliasesFromMessage(ctx, text);
        } catch (error) {
          log.warn(`[${ctx.groupJid}] falha ao aprender apelido: ${errMsg(error)}`);
        }
      }

      const explicitBotAddress = Boolean(ctx.isBotMentioned || ctx.isReplyToBot);
      const botNameTriggered =
        ctx.isGroup && !ctx.fromMe && !explicitBotAddress && mentionsBotName(text);
      ctx.isBotNameTriggered = botNameTriggered;
      const addressedToBot = !ctx.fromMe && (explicitBotAddress || botNameTriggered);
      const history = ctx.isGroup
        ? (addressedToBot ? getRecentChatMessages(ctx.groupJid) : [])
        : getRecentChatMessages(ctx.groupJid);
      const sender = ctx.fromMe
        ? 'Pisholau'
        : displayNameFor(ctx, ctx.senderJid);
      rememberChatMessage(ctx.groupJid, sender, text);

      if (ctx.isGroup && !ctx.fromMe) {
        const xpResult = await awardGroupMessageXp(ctx);
        if (xpResult) {
          try {
            await sendLevelUpCard(ctx, xpResult);
          } catch (error) {
            log.warn(`[${ctx.groupJid}] falha ao enviar card de level up: ${errMsg(error)}`);
          }
        }
      }

      // Mensagem comum: se há partida ativa, é um possível palpite.
      // Jogos individuais e cooperativos podem coexistir: o jogador recebe o palpite
      // no seu jogo individual e o chat aberto continua chegando no cooperativo.
      const gameWasActive = ctx.isGroup && gameManager.has(ctx.groupJid);
      const soloSession = getPlayerSession(ctx.groupJid, ctx.senderJid);
      const coopSession = getCooperativeSession(ctx.groupJid);
      let session = null;
      if (soloSession) {
        session = soloSession;
        await byType.get(soloSession.type)?.onMessage?.(ctx, soloSession);
      }
      if (coopSession) {
        if (!session) session = coopSession;
        await byType.get(coopSession.type)?.onMessage?.(ctx, coopSession);
      }

      if (ctx.isGroup && !ctx.fromMe && !session) {
        const soloForOther = findSoloSessionForOther(ctx.groupJid, ctx.senderJid);
        if (soloForOther && isGameAnswerAttempt(text, soloForOther)) {
          await handleIntruderAttempt(ctx, soloForOther);
          return;
        }
      }

      if (ctx.isGroup && !ctx.fromMe && !gameWasActive) {
        const reply = await autoResponder.getReply(ctx.groupJid, text);
        if (reply) {
          try {
            await sendAutoReply(ctx, reply);
          } catch (error) {
            log.error(`[${ctx.groupJid}] falha ao enviar auto-resposta: ${errMsg(error)}`);
          }
          return;
        }
      }

      if (
        ctx.isGroup &&
        ctx.groupSettings.ai_enabled &&
        !session &&
        addressedToBot &&
        (!botNameTriggered || !gameWasActive)
      ) {
        if (aiMessageKey(ctx.groupJid, ctx.key) &&
          completedAiMessages.has(aiMessageKey(ctx.groupJid, ctx.key))) return;
        const reason = ctx.isBotMentioned ? 'menção' : ctx.isReplyToBot ? 'reply' : 'palavra-gatilho';
        const prepared = await prepareAiRequest(ctx);
        if (!prepared) return;
        log.info(`[${ctx.groupJid}] IA acionada por ${reason}`);
        void respondToBotInteraction(ctx, history, { prepared }).catch((e) => {
          log.error(`[${ctx.groupJid}] falha ao responder menção: ${errMsg(e)}`);
          reportError(e, {
            source: 'IA (menção)',
            chatJid: ctx.groupJid,
            groupJid: ctx.groupJid,
          });
        });
        return;
      }

      if (ctx.fromMe) return;

      if (!ctx.isGroup && !session) {
        const prepared = await prepareAiRequest(ctx);
        if (!prepared) return;
        const isFirstInteraction = claimPrivateIntroduction(ctx.senderJid);
        void respondToPrivateMessage(ctx, history, isFirstInteraction, prepared).catch((error) => {
          log.error(`[${ctx.groupJid}] falha ao responder no PV: ${errMsg(error)}`);
          reportError(error, {
            source: 'IA (privado)',
            chatJid: ctx.groupJid,
            groupJid: ctx.groupJid,
          });
        });
        return;
      }

      // Menção ao bot (que não seja reply para uma partida ativa): apresenta-se.
      if (
        ctx.isBotMentioned &&
        (!ctx.isGroup || ctx.groupSettings.ai_enabled) &&
        !(session && ctx.isReplyToBot)
      ) await introduce(ctx);
    } catch (e) {
      if (commandName) {
        log.error(`[${rawCtx.groupJid}] falha ao processar ${commandName}: ${errMsg(e)}`);
        reportError(e, {
          source: `comando ${commandName}`,
          command: commandName,
          chatJid: rawCtx.groupJid,
          groupJid: rawCtx.groupJid,
        });
      } else {
        log.error(`erro no router: ${errMsg(e)}`);
        reportError(e, { source: 'router', chatJid: rawCtx.groupJid, groupJid: rawCtx.groupJid });
      }
    }
  }

  return { handle, handleReaction, reprocessPendingAiMentions };
}
