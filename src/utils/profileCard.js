import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { shopItems } from '../data/shopItems.js';

const ASSETS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../assets');
const TEMPLATE_PATH = path.join(ASSETS_DIR, 'profile-template.png');
const DEFAULT_AVATAR_PATH = path.join(ASSETS_DIR, 'default-avatar.png');
const BACKGROUNDS_DIR = path.join(ASSETS_DIR, 'backgrounds');
const FRAMES_DIR = path.join(ASSETS_DIR, 'frames');

export const CARD_THEMES = {
  dark: {
    primary: '#111827',
    secondary: '#334155',
    text: '#f8fafc',
    accent: '#a78bfa',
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
};

export const LAYOUT = {
  width: 900,
  height: 520,
  headerHeight: 135,
  photo: { y: 135, height: 260 },
  footer: { y: 395, height: 125 },
  avatar: { x: 95, y: 70, radius: 52 },
};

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
  ctx.font = `700 ${size}px sans-serif`;
  while (ctx.measureText(text).width > maxWidth && size > minimumSize) {
    size -= 2;
    ctx.font = `700 ${size}px sans-serif`;
  }
}

function truncateText(ctx, text, maxWidth) {
  let result = text;
  while (result && ctx.measureText(result).width > maxWidth) {
    result = `${Array.from(result).slice(0, -1).join('')}…`;
  }
  return result;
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

function drawHeader(ctx, theme, name, level, title, coins, wins) {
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

  ctx.fillStyle = theme.text;
  ctx.textBaseline = 'alphabetic';
  fitText(ctx, name, 440, 36, 20);
  ctx.fillText(name, 175, 56);

  ctx.fillStyle = theme.accent;
  ctx.font = '600 19px sans-serif';
  const levelLabel = `Nível ${level} — ${title}`;
  fitText(ctx, levelLabel, 440, 19, 14);
  ctx.fillText(levelLabel, 175, 92);

  const drawStat = (label, value, x) => {
    ctx.fillStyle = 'rgba(0, 0, 0, 0.18)';
    ctx.beginPath();
    ctx.roundRect(x, 24, 112, 86, 14);
    ctx.fill();

    ctx.fillStyle = theme.accent;
    ctx.font = '600 13px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(label, x + 56, 49);

    ctx.fillStyle = theme.text;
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
  const selectedTheme = CARD_THEMES[selectedThemeId] ?? CARD_THEMES.dark;
  const displayName = String(name ?? 'Jogador');
  const displayTitle = String(title ?? '');
  const photo = LAYOUT.photo;

  if (fallbackBackground) drawCover(ctx, fallbackBackground, 0, photo.y, LAYOUT.width, photo.height);
  else if (template) drawCover(ctx, template, 0, photo.y, LAYOUT.width, photo.height);
  else {
    ctx.fillStyle = '#202533';
    ctx.fillRect(0, photo.y, LAYOUT.width, photo.height);
  }

  drawHeader(ctx, selectedTheme, displayName, level, displayTitle, coins ?? 0, wins ?? 0);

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

  ctx.fillStyle = selectedTheme.text;
  ctx.font = '700 20px sans-serif';
  ctx.fillText('Sobre Mim', 30, 426);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.82)';
  ctx.font = '500 16px sans-serif';
  const displayBio = String(bio || 'Este perfil ainda não tem uma bio.').replace(/\s+/g, ' ');
  ctx.fillText(truncateText(ctx, displayBio, 840), 30, 451);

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
  ctx.fillStyle = selectedTheme.text;
  ctx.font = '600 14px sans-serif';
  ctx.textBaseline = 'middle';
  ctx.fillText(`${xp ?? 0} XP`, x + 14, y + height / 2);
  ctx.textAlign = 'right';
  ctx.fillText(`${percent}%`, x + width - 14, y + height / 2);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';

  return canvas.toBuffer('image/png');
}
