import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { createCardTextSanitizer } from './cardText.js';
import { drawGoldenRing, FONT_FAMILY } from './profileCard.js';

const ASSETS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../assets');
const DEFAULT_AVATAR_PATH = path.join(ASSETS_DIR, 'default-avatar.png');
const sanitizeCardText = createCardTextSanitizer(FONT_FAMILY);

export function calculateShipPercent(jidA, jidB, { married = false } = {}) {
  if (married) return 100;
  const pair = [String(jidA ?? '').trim().toLowerCase(), String(jidB ?? '').trim().toLowerCase()].sort();
  const digest = crypto.createHash('sha256').update(pair.join('|')).digest('hex');
  const numeric = Number.parseInt(digest.slice(0, 8), 16);
  return numeric % 101;
}

export function getShipTier(percent) {
  const value = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
  if (value === 100) {
    return {
      key: 'almas_gemeas',
      label: 'Almas Gêmeas!',
      primary: '#451a03',
      secondary: '#fbbf24',
      accent: '#fef08a',
      border: '#f59e0b',
      badgeBg: '#d97706',
      text: '#fffbeb',
      glow: 'rgba(251, 191, 36, 0.5)',
    };
  }
  if (value >= 76) {
    return {
      key: 'paixao',
      label: 'Paixão',
      primary: '#881337',
      secondary: '#fb7185',
      accent: '#fecdd3',
      border: '#fda4af',
      badgeBg: '#e11d48',
      text: '#fff1f2',
      glow: 'rgba(251, 113, 133, 0.45)',
    };
  }
  if (value >= 51) {
    return {
      key: 'interesse',
      label: 'Interesse',
      primary: '#4c1d95',
      secondary: '#c084fc',
      accent: '#e9d5ff',
      border: '#d8b4fe',
      badgeBg: '#9333ea',
      text: '#faf5ff',
      glow: 'rgba(192, 132, 252, 0.35)',
    };
  }
  if (value >= 26) {
    return {
      key: 'amizade',
      label: 'Amizade',
      primary: '#14532d',
      secondary: '#4ade80',
      accent: '#bbf7d0',
      border: '#86efac',
      badgeBg: '#16a34a',
      text: '#f0fdf4',
      glow: 'rgba(74, 222, 128, 0.35)',
    };
  }
  return {
    key: 'gelo',
    label: 'Gelo',
    primary: '#0f172a',
    secondary: '#38bdf8',
    accent: '#bae6fd',
    border: '#7dd3fc',
    badgeBg: '#0284c7',
    text: '#f0f9ff',
    glow: 'rgba(56, 189, 248, 0.35)',
  };
}

async function loadAvatar(avatarBufferOrUrl) {
  try {
    if (Buffer.isBuffer(avatarBufferOrUrl)) return await loadImage(avatarBufferOrUrl);
    if (typeof avatarBufferOrUrl === 'string' && /^https?:\/\//i.test(avatarBufferOrUrl)) {
      const response = await fetch(avatarBufferOrUrl, { signal: AbortSignal.timeout(5_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await loadImage(Buffer.from(await response.arrayBuffer()));
    }
    if (typeof avatarBufferOrUrl === 'string') return await loadImage(avatarBufferOrUrl);
    throw new TypeError('Avatar inválido');
  } catch {
    return loadImage(DEFAULT_AVATAR_PATH);
  }
}

function drawAvatarCircle(ctx, image, x, y, radius, borderColor, glowColor) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(x, y, radius + 6, 0, Math.PI * 2);
  ctx.fillStyle = borderColor;
  ctx.shadowColor = glowColor;
  ctx.shadowBlur = 22;
  ctx.fill();
  ctx.restore();

  ctx.save();
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.clip();
  const size = radius * 2;
  const scale = Math.max(size / image.width, size / image.height);
  const drawW = image.width * scale;
  const drawH = image.height * scale;
  ctx.drawImage(image, x - drawW / 2, y - drawH / 2, drawW, drawH);
  ctx.restore();
}

function drawHeart(ctx, centerX, centerY, size, fillColor, strokeColor) {
  ctx.save();
  ctx.translate(centerX, centerY);
  ctx.beginPath();
  const topCurveHeight = size * 0.3;
  ctx.moveTo(0, topCurveHeight);
  ctx.bezierCurveTo(0, 0, -size / 2, 0, -size / 2, topCurveHeight);
  ctx.bezierCurveTo(-size / 2, (size + topCurveHeight) / 2, 0, (size + topCurveHeight) / 1.35, 0, size);
  ctx.bezierCurveTo(0, (size + topCurveHeight) / 1.35, size / 2, (size + topCurveHeight) / 2, size / 2, topCurveHeight);
  ctx.bezierCurveTo(size / 2, 0, 0, 0, 0, topCurveHeight);
  ctx.closePath();
  ctx.fillStyle = fillColor;
  ctx.fill();
  if (strokeColor) {
    ctx.lineWidth = 3;
    ctx.strokeStyle = strokeColor;
    ctx.stroke();
  }
  ctx.restore();
}

function fitText(ctx, text, maxWidth, initialSize, minimumSize = 14) {
  let size = initialSize;
  ctx.font = `700 ${size}px ${FONT_FAMILY}`;
  while (ctx.measureText(text).width > maxWidth && size > minimumSize) {
    size -= 2;
    ctx.font = `700 ${size}px ${FONT_FAMILY}`;
  }
}

export async function generateShipCard({
  nameA,
  nameB,
  avatarA,
  avatarB,
  percent,
  married = false,
}) {
  const width = 900;
  const height = 480;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  const clamped = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
  const tier = getShipTier(clamped);

  const bg = ctx.createLinearGradient(0, 0, width, height);
  bg.addColorStop(0, tier.primary);
  bg.addColorStop(1, '#09090b');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);

  // Moldura temática dupla
  ctx.save();
  ctx.strokeStyle = tier.border;
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.roundRect(14, 14, width - 28, height - 28, 24);
  ctx.stroke();
  ctx.lineWidth = 1.5;
  ctx.globalAlpha = 0.55;
  ctx.beginPath();
  ctx.roundRect(26, 26, width - 52, height - 52, 18);
  ctx.stroke();
  ctx.restore();

  // Pontos decorativos suaves no fundo
  ctx.save();
  ctx.fillStyle = tier.accent;
  const dots = [
    [90, 82, 4], [140, 120, 2.5], [810, 90, 4], [760, 130, 2.5],
    [110, 390, 3], [790, 385, 3], [320, 95, 2.5], [580, 95, 2.5],
  ];
  ctx.globalAlpha = 0.25;
  for (const [dx, dy, r] of dots) {
    ctx.beginPath();
    ctx.arc(dx, dy, r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  // Título
  ctx.fillStyle = tier.accent;
  ctx.textAlign = 'center';
  ctx.font = `800 30px ${FONT_FAMILY}`;
  ctx.fillText(married ? 'CASAL OFICIAL — SHIP' : 'COMPATIBILIDADE', width / 2, 74);

  // Avatares
  const [imgA, imgB] = await Promise.all([loadAvatar(avatarA), loadAvatar(avatarB)]);
  drawAvatarCircle(ctx, imgA, 220, 220, 82, tier.border, tier.glow);
  drawAvatarCircle(ctx, imgB, 680, 220, 82, tier.border, tier.glow);

  // Ícone central (alianças se casados, coração caso contrário)
  if (married) {
    drawGoldenRing(ctx, width / 2 - 22, 200, 24);
    drawGoldenRing(ctx, width / 2 + 22, 200, 24);
  } else {
    drawHeart(ctx, width / 2, 165, 92, tier.secondary, tier.accent);
  }

  // Porcentagem central
  ctx.fillStyle = tier.text;
  ctx.font = `900 44px ${FONT_FAMILY}`;
  ctx.fillText(`${clamped}%`, width / 2, married ? 286 : 292);

  // Nomes
  const cleanA = sanitizeCardText(nameA ?? 'Pessoa 1') || 'Pessoa 1';
  const cleanB = sanitizeCardText(nameB ?? 'Pessoa 2') || 'Pessoa 2';
  ctx.fillStyle = tier.text;
  fitText(ctx, cleanA, 250, 24, 15);
  ctx.fillText(cleanA, 220, 342);
  fitText(ctx, cleanB, 250, 24, 15);
  ctx.fillText(cleanB, 680, 342);

  // Barra de progresso
  const barX = 120;
  const barY = 368;
  const barW = width - 240;
  const barH = 26;
  ctx.fillStyle = 'rgba(0, 0, 0, 0.35)';
  ctx.beginPath();
  ctx.roundRect(barX, barY, barW, barH, barH / 2);
  ctx.fill();
  if (clamped > 0) {
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(barX, barY, barW, barH, barH / 2);
    ctx.clip();
    ctx.fillStyle = tier.secondary;
    ctx.fillRect(barX, barY, (barW * clamped) / 100, barH);
    ctx.restore();
  }

  // Faixa de classificação
  ctx.fillStyle = tier.badgeBg;
  ctx.beginPath();
  ctx.roundRect(width / 2 - 140, 408, 280, 40, 20);
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.font = `700 21px ${FONT_FAMILY}`;
  ctx.fillText(tier.label, width / 2, 435);

  ctx.textAlign = 'left';
  return canvas.toBuffer('image/png');
}

export async function generateMarriageCard({ nameA, nameB, avatarA, avatarB }) {
  const width = 900;
  const height = 480;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');

  const bg = ctx.createLinearGradient(0, 0, width, height);
  bg.addColorStop(0, '#3b0764');
  bg.addColorStop(0.5, '#831843');
  bg.addColorStop(1, '#451a03');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);

  // Moldura dourada dupla
  ctx.save();
  ctx.strokeStyle = '#fbbf24';
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.roundRect(14, 14, width - 28, height - 28, 24);
  ctx.stroke();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#fef08a';
  ctx.beginPath();
  ctx.roundRect(26, 26, width - 52, height - 52, 18);
  ctx.stroke();
  ctx.restore();

  // Confetes vetoriais festivos
  const confettiColors = ['#fbbf24', '#f472b6', '#fef08a', '#38bdf8', '#a78bfa'];
  ctx.save();
  for (let i = 0; i < 28; i++) {
    const x = 48 + ((i * 73) % (width - 96));
    const y = 44 + ((i * 59) % (height - 88));
    if (y > 120 && y < 350 && x > 120 && x < 780) continue;
    ctx.fillStyle = confettiColors[i % confettiColors.length];
    ctx.globalAlpha = 0.65;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate((i * 37 * Math.PI) / 180);
    ctx.fillRect(-5, -2.5, 10, 5);
    ctx.restore();
  }
  ctx.restore();

  // Cabeçalho
  ctx.textAlign = 'center';
  ctx.fillStyle = '#fef08a';
  ctx.font = `900 38px ${FONT_FAMILY}`;
  ctx.fillText('CASAMENTO REALIZADO!', width / 2, 84);

  // Avatares
  const [imgA, imgB] = await Promise.all([loadAvatar(avatarA), loadAvatar(avatarB)]);
  drawAvatarCircle(ctx, imgA, 225, 232, 84, '#fbbf24', 'rgba(251, 191, 36, 0.5)');
  drawAvatarCircle(ctx, imgB, 675, 232, 84, '#fbbf24', 'rgba(251, 191, 36, 0.5)');

  // Alianças entrelaçadas
  drawGoldenRing(ctx, width / 2 - 22, 226, 28);
  drawGoldenRing(ctx, width / 2 + 22, 226, 28);

  const cleanA = sanitizeCardText(nameA ?? 'Pessoa 1') || 'Pessoa 1';
  const cleanB = sanitizeCardText(nameB ?? 'Pessoa 2') || 'Pessoa 2';
  ctx.fillStyle = '#fffbeb';
  fitText(ctx, cleanA, 260, 26, 16);
  ctx.fillText(cleanA, 225, 358);
  fitText(ctx, cleanB, 260, 26, 16);
  ctx.fillText(cleanB, 675, 358);

  // Rodapé
  ctx.fillStyle = '#fbbf24';
  ctx.beginPath();
  ctx.roundRect(width / 2 - 220, 396, 440, 44, 22);
  ctx.fill();
  ctx.fillStyle = '#451a03';
  ctx.font = `800 20px ${FONT_FAMILY}`;
  ctx.fillText('Bônus de Casal: +10% XP no mesmo grupo!', width / 2, 425);

  ctx.textAlign = 'left';
  return canvas.toBuffer('image/png');
}
