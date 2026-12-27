import { existsSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { registerFont } from '@napi-rs/canvas/node-canvas.js';
import { shopItems } from '../data/shopItems.js';
import { createCardTextSanitizer } from './cardText.js';
import { getXpProgress } from './xpProgress.js';

const ASSETS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../assets');
const TEMPLATE_PATH = path.join(ASSETS_DIR, 'profile-template.png');
const DEFAULT_AVATAR_PATH = path.join(ASSETS_DIR, 'default-avatar.png');
const BACKGROUNDS_DIR = path.join(ASSETS_DIR, 'backgrounds');
const FRAMES_DIR = path.join(ASSETS_DIR, 'frames');
const SYSTEM_FONTS_DIR = '/usr/share/fonts';
const FALLBACK_FONTS = [
  ['NotoSansCanadianAboriginal-Regular.ttf', 'Noto Sans Canadian Aboriginal'],
  ['DejaVuSans.ttf', 'DejaVu Sans'],
  ['NotoSansDevanagari-Regular.ttf', 'Noto Sans Devanagari'],
  ['NotoSansSymbols-Regular.ttf', 'Noto Sans Symbols'],
  ['NotoSansSymbols2-Regular.ttf', 'Noto Sans Symbols 2'],
  ['NotoSansTibetan-Regular.ttf', 'Noto Sans Tibetan'],
  ['NotoSansThai-Regular.ttf', 'Noto Sans Thai'],
  ['NotoSansSyriac-Regular.ttf', 'Noto Sans Syriac'],
  ['Noto-COLRv1.ttf', 'Noto Color Emoji'],
  ['NotoColorEmoji.ttf', 'Noto Color Emoji'],
  ['NotoSans-Regular.ttf', 'Noto Sans'],
  ['NotoSerifTibetan-Regular.ttf', 'Noto Serif Tibetan'],
  // Nomes usados pelo Fedora (fontes variáveis) e cobertura extra.
  ['NotoSans[wght].ttf', 'Noto Sans'],
  ['NotoSansSymbols[wght].ttf', 'Noto Sans Symbols'],
  ['NotoSansMath-Regular.ttf', 'Noto Sans Math'],
  ['NotoSansCJK-Regular.ttc', 'Noto Sans CJK'],
  ['NotoSansCJK-VF.ttc', 'Noto Sans CJK'],
  ['Symbola.ttf', 'Symbola'],
];
const installedFontPaths = new Map();
if (existsSync(SYSTEM_FONTS_DIR)) {
  const pendingDirectories = [SYSTEM_FONTS_DIR];
  const wantedFiles = new Set(FALLBACK_FONTS.map(([fileName]) => fileName));
  while (pendingDirectories.length) {
    const directory = pendingDirectories.pop();
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) pendingDirectories.push(entryPath);
      else if (entry.isFile() && wantedFiles.has(entry.name) && !installedFontPaths.has(entry.name)) {
        installedFontPaths.set(entry.name, entryPath);
      }
    }
  }
}
for (const [fileName, family] of FALLBACK_FONTS) {
  const fontPath = installedFontPaths.get(fileName);
  if (fontPath) registerFont(fontPath, { family });
}
export const FONT_FAMILY = [
  '"Noto Sans Canadian Aboriginal"',
  '"DejaVu Sans"',
  '"Noto Sans Devanagari"',
  '"Noto Sans Symbols"',
  '"Noto Sans Symbols 2"',
  '"Noto Sans Tibetan"',
  '"Noto Sans Thai"',
  '"Noto Sans Syriac"',
  '"Noto Color Emoji"',
  '"Noto Sans"',
  '"Noto Serif Tibetan"',
  '"Noto Sans Math"',
  '"Noto Sans CJK"',
  '"Symbola"',
  'sans-serif',
].join(', ');
const sanitizeCardText = createCardTextSanitizer(FONT_FAMILY);
const graphemeSegmenter = new Intl.Segmenter('pt-BR', { granularity: 'grapheme' });

export const CARD_THEMES = {
  padrao: {
    primary: '#111827',
    secondary: '#334155',
    text: '#f8fafc',
    accent: '#a78bfa',
  },
  dark: {
    primary: '#000000',
    secondary: '#27272A',
    text: '#FFFFFF',
    accent: '#A1A1AA',
  },
  branco: {
    primary: '#FFFFFF',
    secondary: '#E4E4E7',
    text: '#000000',
    accent: '#52525B',
  },
  red: {
    primary: '#a71930',
    secondary: '#ef4444',
    text: '#fff7f7',
    accent: '#fecaca',
  },
  green: {
    primary: '#14532d',
    secondary: '#22c55e',
    text: '#f0fdf4',
    accent: '#bbf7d0',
  },
  blue: {
    primary: '#1e3a8a',
    secondary: '#38bdf8',
    text: '#eff6ff',
    accent: '#bae6fd',
  },
  purple: {
    primary: '#4c1d95',
    secondary: '#a78bfa',
    text: '#faf5ff',
    accent: '#ddd6fe',
  },
  rosa_bebe: {
    primary: '#FCE4EC',
    secondary: '#F48FB1',
    text: '#4A2333',
    accent: '#885469',
  },
  lilas: {
    primary: '#EFE7FA',
    secondary: '#B39DDB',
    text: '#31214F',
    accent: '#69568C',
  },
  azul_bebe: {
    primary: '#E3F2FD',
    secondary: '#81D4FA',
    text: '#16364D',
    accent: '#4B6E87',
  },
  vinho: {
    primary: '#2B0D16',
    secondary: '#8E244D',
    text: '#FDF2F5',
    accent: '#D4A5B5',
  },
  bordo: {
    primary: '#3B0A14',
    secondary: '#A31637',
    text: '#FFF1F2',
    accent: '#E0B1B8',
  },
  noite: {
    primary: '#0F172A',
    secondary: '#38BDF8',
    text: '#F1F5F9',
    accent: '#94A3B8',
  },
};

export const LAYOUT = {
  width: 900,
  height: 520,
  headerHeight: 135,
  photo: { y: 135, height: 260 },
  footer: { y: 395, height: 125 },
  avatar: { x: 95, y: 70, radius: 52 },
};

function colorLuminance(color) {
  const match = /^#([\da-f]{6})$/i.exec(color);
  if (!match) return null;
  const channels = match[1].match(/.{2}/g).map((channel) => Number.parseInt(channel, 16) / 255);
  const [red, green, blue] = channels.map((channel) =>
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function getTextColor(theme) {
  const backgroundLuminance = colorLuminance(theme.primary);
  if (backgroundLuminance === null || backgroundLuminance <= 0.5) return theme.text;

  const textLuminance = colorLuminance(theme.text);
  const contrast = textLuminance === null
    ? 0
    : (backgroundLuminance + 0.05) / (textLuminance + 0.05);
  return contrast >= 4.5 ? theme.text : '#111111';
}

async function loadAvatar(avatarBufferOrUrl) {
  try {
    if (Buffer.isBuffer(avatarBufferOrUrl)) return await loadImage(avatarBufferOrUrl);
    if (typeof avatarBufferOrUrl === 'string' && /^https?:\/\//i.test(avatarBufferOrUrl)) {
      const response = await fetch(avatarBufferOrUrl, { signal: AbortSignal.timeout(5_000) });
      if (!response.ok) throw new Error(`Falha ao carregar avatar: HTTP ${response.status}`);
      return await loadImage(Buffer.from(await response.arrayBuffer()));
    }
    if (typeof avatarBufferOrUrl === 'string') return await loadImage(avatarBufferOrUrl);
    throw new TypeError('Avatar ausente ou em formato inválido');
  } catch (error) {
    console.warn(`[perfil] avatar indisponível, usando o padrão: ${error.message}`);
    return loadImage(DEFAULT_AVATAR_PATH);
  }
}

async function loadTemplate() {
  try {
    return await loadImage(await readFile(TEMPLATE_PATH));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function loadOptionalLayer(assetDirectory, filePath, id) {
  let layerPath = filePath;
  if (!layerPath && typeof id === 'string' && /^[\w-]+$/.test(id)) {
    layerPath = path.join(assetDirectory, `${id}.png`);
  }
  if (!layerPath) return null;

  try {
    return await loadImage(await readFile(layerPath));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function drawCircleAvatar(ctx, avatar) {
  const { x, y, radius } = LAYOUT.avatar;
  ctx.save();
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fillStyle = '#0c101c';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
  ctx.shadowBlur = 20;
  ctx.shadowOffsetY = 6;
  ctx.fill();
  ctx.shadowColor = 'transparent';
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;

  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.clip();

  const size = radius * 2;
  const scale = Math.max(size / avatar.width, size / avatar.height);
  const width = avatar.width * scale;
  const height = avatar.height * scale;
  ctx.drawImage(avatar, x - width / 2, y - height / 2, width, height);
  ctx.restore();
}

function fitText(ctx, text, maxWidth, initialSize, minimumSize = 16) {
  let size = initialSize;
  ctx.font = `700 ${size}px ${FONT_FAMILY}`;
  while (ctx.measureText(text).width > maxWidth && size > minimumSize) {
    size -= 2;
    ctx.font = `700 ${size}px ${FONT_FAMILY}`;
  }
}

function wrapText(ctx, text, maxWidth, maxLines) {
  const lines = [''];
  for (const { segment } of graphemeSegmenter.segment(text)) {
    if (segment === '\n') {
      lines.push('');
    } else {
      const currentLine = lines.at(-1);
      if (currentLine && ctx.measureText(currentLine + segment).width > maxWidth) {
        lines.push(segment);
      } else {
        lines[lines.length - 1] += segment;
      }
    }

    if (lines.length > maxLines) {
      const visibleLines = lines.slice(0, maxLines);
      let lastLine = visibleLines.at(-1);
      while (lastLine && ctx.measureText(`${lastLine}…`).width > maxWidth) {
        lastLine = Array.from(graphemeSegmenter.segment(lastLine), ({ segment: part }) => part)
          .slice(0, -1)
          .join('');
      }
      visibleLines[visibleLines.length - 1] = `${lastLine}…`;
      return visibleLines;
    }
  }
  return lines;
}

function drawStar(ctx, centerX, centerY, outerRadius, innerRadius, points = 5) {
  ctx.beginPath();
  for (let index = 0; index < points * 2; index++) {
    const radius = index % 2 === 0 ? outerRadius : innerRadius;
    const angle = -Math.PI / 2 + (index * Math.PI) / points;
    const x = centerX + Math.cos(angle) * radius;
    const y = centerY + Math.sin(angle) * radius;
    if (index === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
}

function drawCover(ctx, image, x, y, width, height) {
  const scale = Math.max(width / image.width, height / image.height);
  const drawWidth = image.width * scale;
  const drawHeight = image.height * scale;
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, width, height);
  ctx.clip();
  ctx.drawImage(image, x + (width - drawWidth) / 2, y + (height - drawHeight) / 2, drawWidth, drawHeight);
  ctx.restore();
}

export function drawGoldenRing(ctx, centerX, centerY, radius = 10) {
  ctx.save();
  // Aro dourado
  const gradient = ctx.createLinearGradient(
    centerX - radius,
    centerY - radius,
    centerX + radius,
    centerY + radius,
  );
  gradient.addColorStop(0, '#fef08a');
  gradient.addColorStop(0.45, '#f59e0b');
  gradient.addColorStop(0.85, '#b45309');
  gradient.addColorStop(1, '#fde68a');

  ctx.beginPath();
  ctx.arc(centerX, centerY + 2, radius, 0, Math.PI * 2);
  ctx.lineWidth = Math.max(2.5, radius * 0.34);
  ctx.strokeStyle = gradient;
  ctx.shadowColor = 'rgba(245, 158, 11, 0.45)';
  ctx.shadowBlur = 6;
  ctx.stroke();

  // Contorno fino interno/externo para destaque em qualquer tema
  ctx.shadowColor = 'transparent';
  ctx.shadowBlur = 0;
  ctx.beginPath();
  ctx.arc(centerX, centerY + 2, radius + ctx.lineWidth * 0.45, 0, Math.PI * 2);
  ctx.lineWidth = 0.9;
  ctx.strokeStyle = 'rgba(120, 53, 15, 0.65)';
  ctx.stroke();

  // Pequeno diamante no topo
  const gemY = centerY + 2 - radius - radius * 0.18;
  const gemW = Math.max(3, radius * 0.42);
  const gemH = Math.max(3, radius * 0.36);
  ctx.beginPath();
  ctx.moveTo(centerX, gemY - gemH);
  ctx.lineTo(centerX + gemW, gemY);
  ctx.lineTo(centerX, gemY + gemH * 0.65);
  ctx.lineTo(centerX - gemW, gemY);
  ctx.closePath();
  ctx.fillStyle = '#e0f2fe';
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = '#38bdf8';
  ctx.stroke();
  ctx.restore();
}

function drawHeader(ctx, theme, textColor, name, level, title, coins, wins, isMarried = false, partnerName = null) {
  ctx.fillStyle = theme.primary;
  ctx.fillRect(0, 0, LAYOUT.width, LAYOUT.headerHeight);

  ctx.save();
  ctx.globalAlpha = 0.28;
  ctx.fillStyle = theme.secondary;
  ctx.beginPath();
  ctx.moveTo(770, 0);
  ctx.lineTo(LAYOUT.width, 0);
  ctx.lineTo(LAYOUT.width, LAYOUT.headerHeight);
  ctx.lineTo(710, LAYOUT.headerHeight);
  ctx.fill();
  ctx.restore();

  ctx.fillStyle = textColor;
  ctx.textBaseline = 'alphabetic';
  const nameMaxWidth = isMarried ? 404 : 440;
  fitText(ctx, name, nameMaxWidth, 36, 20);
  ctx.fillText(name, 175, 56);
  if (isMarried) {
    const nameWidth = Math.min(ctx.measureText(name).width, nameMaxWidth);
    drawGoldenRing(ctx, 175 + nameWidth + 20, 44, 10);
  }

  ctx.fillStyle = textColor;
  ctx.font = `600 19px ${FONT_FAMILY}`;
  const levelLabel = `Nível ${level} — ${title}`;
  fitText(ctx, levelLabel, 440, 19, 14);
  ctx.fillText(levelLabel, 175, isMarried && partnerName ? 86 : 92);

  if (isMarried && partnerName) {
    ctx.save();
    drawGoldenRing(ctx, 183, 109, 6);
    ctx.fillStyle = '#fbbf24';
    ctx.font = `600 14px ${FONT_FAMILY}`;
    const marriedLabel = `Casado(a) com ${partnerName}`;
    fitText(ctx, marriedLabel, 420, 14, 11);
    ctx.fillText(marriedLabel, 197, 114);
    ctx.restore();
  }

  const drawStat = (label, value, x) => {
    ctx.fillStyle = 'rgba(0, 0, 0, 0.18)';
    ctx.beginPath();
    ctx.roundRect(x, 24, 112, 86, 14);
    ctx.fill();

    ctx.fillStyle = textColor;
    ctx.font = `600 13px ${FONT_FAMILY}`;
    ctx.textAlign = 'center';
    ctx.fillText(label, x + 56, 49);

    ctx.fillStyle = textColor;
    fitText(ctx, String(value), 96, 23, 14);
    ctx.textAlign = 'center';
    ctx.fillText(String(value), x + 56, 82);
    ctx.textAlign = 'left';
  };
  drawStat('Moedas', coins, 650);
  drawStat('Vitórias', wins, 778);
}

export async function generateProfileCard({
  name,
  avatarBufferOrUrl,
  level,
  title,
  xp,
  xpPercent,
  coins,
  wins,
  bio = '',
  backgroundPath,
  backgroundId,
  framePath,
  frameId,
  themeId,
  theme,
  isMarried = false,
  partnerName = null,
}) {
  const canvas = createCanvas(LAYOUT.width, LAYOUT.height);
  const ctx = canvas.getContext('2d');
  const template = await loadTemplate();
  const backgroundItem = shopItems.find((item) => item.id === backgroundId && item.type === 'bg');
  const frameItem = shopItems.find((item) => item.id === frameId && item.type === 'frame');
  const background = await loadOptionalLayer(
    BACKGROUNDS_DIR,
    backgroundPath ?? (backgroundItem ? path.join(BACKGROUNDS_DIR, backgroundItem.file) : null),
    backgroundItem ? null : backgroundId,
  );
  const frame = await loadOptionalLayer(
    FRAMES_DIR,
    framePath ?? (frameItem ? path.join(FRAMES_DIR, frameItem.file) : null),
    frameItem ? null : frameId,
  );
  const fallbackBackground = background ?? await loadOptionalLayer(BACKGROUNDS_DIR, null, 'default');
  const selectedThemeId = [themeId, theme].find(
    (id) => typeof id === 'string' && Object.hasOwn(CARD_THEMES, id),
  );
  const selectedTheme = CARD_THEMES[selectedThemeId] ?? CARD_THEMES.padrao;
  const textColor = getTextColor(selectedTheme);
  const displayName = sanitizeCardText(name ?? 'Jogador') || 'Jogador';
  const displayTitle = String(title ?? '');
  const photo = LAYOUT.photo;

  if (fallbackBackground) drawCover(ctx, fallbackBackground, 0, photo.y, LAYOUT.width, photo.height);
  else if (template) drawCover(ctx, template, 0, photo.y, LAYOUT.width, photo.height);
  else {
    ctx.fillStyle = '#202533';
    ctx.fillRect(0, photo.y, LAYOUT.width, photo.height);
  }

  const sanitizedPartnerName = isMarried && partnerName
    ? sanitizeCardText(String(partnerName).replace(/^@/, '')) || null
    : null;
  drawHeader(
    ctx,
    selectedTheme,
    textColor,
    displayName,
    level,
    displayTitle,
    coins ?? 0,
    wins ?? 0,
    Boolean(isMarried),
    sanitizedPartnerName,
  );

  ctx.fillStyle = selectedTheme.primary;
  ctx.fillRect(0, LAYOUT.footer.y, LAYOUT.width, LAYOUT.footer.height);
  ctx.fillStyle = selectedTheme.secondary;
  ctx.fillRect(0, LAYOUT.footer.y, LAYOUT.width, 4);

  drawCircleAvatar(ctx, await loadAvatar(avatarBufferOrUrl));
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.arc(LAYOUT.avatar.x, LAYOUT.avatar.y, LAYOUT.avatar.radius + 2, 0, Math.PI * 2);
  ctx.stroke();
  if (frame) {
    const { x, y, radius } = LAYOUT.avatar;
    ctx.drawImage(frame, x - radius, y - radius, radius * 2, radius * 2);
  }

  ctx.fillStyle = textColor;
  ctx.font = `700 20px ${FONT_FAMILY}`;
  ctx.fillText('Sobre Mim', 40, 426);
  ctx.fillStyle = textColor;
  ctx.font = `500 18px ${FONT_FAMILY}`;
  const displayBio = sanitizeCardText(bio || 'Este perfil ainda não tem uma bio.') || '—';
  const bioLines = wrapText(ctx, displayBio, 820, 2);
  bioLines.forEach((line, index) => ctx.fillText(line, 40, 454 + index * 21));

  const x = 30;
  const y = 479;
  const width = 840;
  const height = 22;
  const percent = Math.max(0, Math.min(100, Number(xpPercent) || 0));
  ctx.fillStyle = 'rgba(0, 0, 0, 0.24)';
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, height / 2);
  ctx.fill();
  if (percent > 0) {
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(x, y, width, height, height / 2);
    ctx.clip();
    ctx.fillStyle = selectedTheme.secondary;
    ctx.fillRect(x, y, width * percent / 100, height);
    ctx.restore();
  }
  ctx.fillStyle = textColor;
  ctx.font = `600 14px ${FONT_FAMILY}`;
  ctx.textBaseline = 'middle';
  ctx.fillText(`${getXpProgress(xp).label} XP`, x + 14, y + height / 2);
  ctx.textAlign = 'right';
  ctx.fillText(`${percent}%`, x + width - 14, y + height / 2);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';

  return canvas.toBuffer('image/png');
}

/**
 * Card enviado quando o usuário sobe de nível.
 * Reutiliza o mesmo tema, background e moldura equipados no perfil.
 */
export async function generateLevelUpCard({
  name,
  avatarBufferOrUrl,
  level,
  xp,
  xpPercent,
  xpToNextLevel,
  backgroundPath,
  backgroundId,
  framePath,
  frameId,
  themeId,
  theme,
  isMarried = false,
  partnerName = null,
}) {
  const canvas = createCanvas(LAYOUT.width, LAYOUT.height);
  const ctx = canvas.getContext('2d');
  const backgroundItem = shopItems.find((item) => item.id === backgroundId && item.type === 'bg');
  const frameItem = shopItems.find((item) => item.id === frameId && item.type === 'frame');
  const background = await loadOptionalLayer(
    BACKGROUNDS_DIR,
    backgroundPath ?? (backgroundItem ? path.join(BACKGROUNDS_DIR, backgroundItem.file) : null),
    backgroundItem ? null : backgroundId,
  );
  const frame = await loadOptionalLayer(
    FRAMES_DIR,
    framePath ?? (frameItem ? path.join(FRAMES_DIR, frameItem.file) : null),
    frameItem ? null : frameId,
  );
  const fallbackBackground = background ?? await loadOptionalLayer(BACKGROUNDS_DIR, null, 'default');
  const template = await loadTemplate();
  const selectedThemeId = [themeId, theme].find(
    (id) => typeof id === 'string' && Object.hasOwn(CARD_THEMES, id),
  );
  const selectedTheme = CARD_THEMES[selectedThemeId] ?? CARD_THEMES.padrao;
  const textColor = getTextColor(selectedTheme);
  const displayName = sanitizeCardText(name ?? 'Jogador') || 'Jogador';
  const displayLevel = Number.isFinite(Number(level)) ? Math.max(1, Math.trunc(Number(level))) : 1;
  const displayXp = Number.isFinite(Number(xp)) ? Math.max(0, Math.trunc(Number(xp))) : 0;
  const percent = Math.max(0, Math.min(100, Number(xpPercent) || 0));
  const photo = LAYOUT.photo;

  if (fallbackBackground) drawCover(ctx, fallbackBackground, 0, photo.y, LAYOUT.width, photo.height);
  else if (template) drawCover(ctx, template, 0, photo.y, LAYOUT.width, photo.height);
  else {
    ctx.fillStyle = '#202533';
    ctx.fillRect(0, photo.y, LAYOUT.width, photo.height);
  }

  ctx.fillStyle = selectedTheme.primary;
  ctx.fillRect(0, 0, LAYOUT.width, LAYOUT.headerHeight);
  ctx.save();
  ctx.fillStyle = selectedTheme.accent;
  drawStar(ctx, 55, 44, 13, 5.5);
  ctx.fill();
  ctx.restore();
  ctx.fillStyle = textColor;
  ctx.textBaseline = 'alphabetic';
  ctx.font = `700 26px ${FONT_FAMILY}`;
  ctx.fillText('SUBIU DE NÍVEL', 78, 54);
  fitText(ctx, displayName, 760, 38, 20);
  ctx.fillText(displayName, 44, 102);

  const avatar = { x: LAYOUT.width / 2, y: 268, radius: 96 };
  ctx.save();
  ctx.beginPath();
  ctx.arc(avatar.x, avatar.y, avatar.radius + 7, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(0, 0, 0, 0.35)';
  ctx.fill();
  ctx.restore();
  const loadedAvatar = await loadAvatar(avatarBufferOrUrl);
  ctx.save();
  ctx.beginPath();
  ctx.arc(avatar.x, avatar.y, avatar.radius, 0, Math.PI * 2);
  ctx.clip();
  const avatarSize = avatar.radius * 2;
  const avatarScale = Math.max(avatarSize / loadedAvatar.width, avatarSize / loadedAvatar.height);
  const drawWidth = loadedAvatar.width * avatarScale;
  const drawHeight = loadedAvatar.height * avatarScale;
  ctx.drawImage(
    loadedAvatar,
    avatar.x - drawWidth / 2,
    avatar.y - drawHeight / 2,
    drawWidth,
    drawHeight,
  );
  ctx.restore();
  ctx.strokeStyle = selectedTheme.secondary;
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.arc(avatar.x, avatar.y, avatar.radius + 2, 0, Math.PI * 2);
  ctx.stroke();
  if (frame) {
    ctx.drawImage(
      frame,
      avatar.x - avatar.radius - 8,
      avatar.y - avatar.radius - 8,
      (avatar.radius + 8) * 2,
      (avatar.radius + 8) * 2,
    );
  }

  ctx.fillStyle = selectedTheme.primary;
  ctx.fillRect(0, LAYOUT.footer.y, LAYOUT.width, LAYOUT.footer.height);
  ctx.fillStyle = selectedTheme.secondary;
  ctx.fillRect(0, LAYOUT.footer.y, LAYOUT.width, 4);

  ctx.fillStyle = textColor;
  ctx.font = `800 34px ${FONT_FAMILY}`;
  ctx.textAlign = 'center';
  ctx.fillText(`Nível ${displayLevel}`, LAYOUT.width / 2, 442);
  ctx.font = `600 18px ${FONT_FAMILY}`;
  const xpLabel = `${getXpProgress(displayXp).label} XP`;
  const progressLabel = xpToNextLevel
    ? `${xpLabel} · faltam ${Math.max(0, Math.trunc(Number(xpToNextLevel)))} XP para o próximo nível`
    : xpLabel;
  ctx.fillText(progressLabel, LAYOUT.width / 2, 469);

  const bar = { x: 90, y: 485, width: 720, height: 20 };
  ctx.fillStyle = 'rgba(0, 0, 0, 0.24)';
  ctx.beginPath();
  ctx.roundRect(bar.x, bar.y, bar.width, bar.height, bar.height / 2);
  ctx.fill();
  if (percent > 0) {
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(bar.x, bar.y, bar.width, bar.height, bar.height / 2);
    ctx.clip();
    ctx.fillStyle = selectedTheme.secondary;
    ctx.fillRect(bar.x, bar.y, (bar.width * percent) / 100, bar.height);
    ctx.restore();
  }
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';

  return canvas.toBuffer('image/png');
}
