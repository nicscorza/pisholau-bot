import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, loadImage } from '@napi-rs/canvas';

const ASSETS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../assets');
const TEMPLATE_PATH = path.join(ASSETS_DIR, 'profile-template.png');
const DEFAULT_AVATAR_PATH = path.join(ASSETS_DIR, 'default-avatar.png');

export const LAYOUT = {
  width: 900,
  height: 520,
  avatar: { x: 150, y: 260, radius: 104 },
  name: { x: 310, y: 145 },
  level: { x: 310, y: 215 },
  title: { x: 310, y: 258 },
  xpLabel: { x: 310, y: 316 },
  xpBar: { x: 310, y: 338, width: 520, height: 22 },
  coins: { x: 310, y: 415 },
  wins: { x: 565, y: 415 },
};

async function loadAvatar(avatarBufferOrUrl) {
  try {
    if (Buffer.isBuffer(avatarBufferOrUrl)) return await loadImage(avatarBufferOrUrl);
    if (typeof avatarBufferOrUrl === 'string' && /^https?:\/\//i.test(avatarBufferOrUrl)) {
      const response = await fetch(avatarBufferOrUrl);
      if (!response.ok) throw new Error(`Falha ao carregar avatar: HTTP ${response.status}`);
      return await loadImage(Buffer.from(await response.arrayBuffer()));
    }
    if (typeof avatarBufferOrUrl === 'string') return await loadImage(avatarBufferOrUrl);
    throw new TypeError('Avatar ausente ou em formato inválido');
  } catch {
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

function drawFallbackBackground(ctx) {
  const gradient = ctx.createLinearGradient(0, 0, LAYOUT.width, LAYOUT.height);
  gradient.addColorStop(0, '#111827');
  gradient.addColorStop(1, '#312e81');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, LAYOUT.width, LAYOUT.height);

  ctx.fillStyle = 'rgba(255, 255, 255, 0.06)';
  ctx.beginPath();
  ctx.roundRect(24, 24, LAYOUT.width - 48, LAYOUT.height - 48, 28);
  ctx.fill();
  ctx.strokeStyle = 'rgba(165, 180, 252, 0.45)';
  ctx.lineWidth = 2;
  ctx.stroke();
}

function drawCircleAvatar(ctx, avatar) {
  const { x, y, radius } = LAYOUT.avatar;
  ctx.save();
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

export async function generateProfileCard({
  name,
  avatarBufferOrUrl,
  level,
  title,
  xp,
  xpPercent,
  coins,
  wins,
}) {
  const canvas = createCanvas(LAYOUT.width, LAYOUT.height);
  const ctx = canvas.getContext('2d');
  const template = await loadTemplate();

  if (!template) drawFallbackBackground(ctx);
  drawCircleAvatar(ctx, await loadAvatar(avatarBufferOrUrl));
  if (template) {
    ctx.drawImage(template, 0, 0, LAYOUT.width, LAYOUT.height);
  } else {
    ctx.strokeStyle = '#c4b5fd';
    ctx.lineWidth = 8;
    ctx.beginPath();
    ctx.arc(LAYOUT.avatar.x, LAYOUT.avatar.y, LAYOUT.avatar.radius + 3, 0, Math.PI * 2);
    ctx.stroke();
  }

  ctx.fillStyle = '#f8fafc';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.35)';
  ctx.shadowBlur = 4;
  fitText(ctx, String(name ?? 'Jogador'), LAYOUT.width - LAYOUT.name.x - 45, 38, 20);
  ctx.fillText(String(name ?? 'Jogador'), LAYOUT.name.x, LAYOUT.name.y);

  ctx.shadowBlur = 0;
  ctx.font = '700 28px sans-serif';
  ctx.fillText(`Nível ${level}`, LAYOUT.level.x, LAYOUT.level.y);
  ctx.fillStyle = '#c4b5fd';
  ctx.font = '600 22px sans-serif';
  ctx.fillText(String(title ?? ''), LAYOUT.title.x, LAYOUT.title.y);

  ctx.fillStyle = '#e2e8f0';
  ctx.font = '600 18px sans-serif';
  ctx.fillText(`${xp} XP`, LAYOUT.xpLabel.x, LAYOUT.xpLabel.y);

  const { x, y, width, height } = LAYOUT.xpBar;
  const percent = Math.max(0, Math.min(100, Number(xpPercent) || 0));
  ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, height / 2);
  ctx.fill();
  if (percent > 0) {
    ctx.fillStyle = '#a78bfa';
    ctx.beginPath();
    ctx.roundRect(x, y, width * percent / 100, height, height / 2);
    ctx.fill();
  }
  ctx.fillStyle = '#e2e8f0';
  ctx.font = '600 16px sans-serif';
  ctx.fillText(`${percent}%`, x + width + 14, y + height - 3);

  ctx.fillStyle = '#f8fafc';
  ctx.font = '700 22px sans-serif';
  ctx.fillText(`Moedas: ${coins}`, LAYOUT.coins.x, LAYOUT.coins.y);
  ctx.fillText(`Vitórias: ${wins}`, LAYOUT.wins.x, LAYOUT.wins.y);

  return canvas.toBuffer('image/png');
}
