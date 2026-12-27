import { mkdir, access, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';

const OUTPUT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/assets/backgrounds');
const WIDTH = 900;
const HEIGHT = 260;

const backgrounds = [
  {
    file: 'noite-neon.png',
    colors: ['#07152f', '#17265a', '#40165e'],
    glow: '#34e6ff',
    shape: '#ff4fc8',
  },
  {
    file: 'oceano.png',
    colors: ['#031f3b', '#075b78', '#15a6a0'],
    glow: '#80f5e7',
    shape: '#c4fff3',
  },
  {
    file: 'cyber-roxo.png',
    colors: ['#160b36', '#49227d', '#a42d83'],
    glow: '#d58aff',
    shape: '#ff75c3',
  },
  {
    file: 'dourado-dark.png',
    colors: ['#11100d', '#3b2d16', '#806128'],
    glow: '#f6d878',
    shape: '#fff0b0',
  },
];

function paintBackground({ file, colors, glow, shape }) {
  const canvas = createCanvas(WIDTH, HEIGHT);
  const context = canvas.getContext('2d');
  const gradient = context.createLinearGradient(0, 0, WIDTH, HEIGHT);
  gradient.addColorStop(0, colors[0]);
  gradient.addColorStop(0.52, colors[1]);
  gradient.addColorStop(1, colors[2]);
  context.fillStyle = gradient;
  context.fillRect(0, 0, WIDTH, HEIGHT);

  const light = context.createRadialGradient(WIDTH * 0.78, HEIGHT * 0.18, 8, WIDTH * 0.78, HEIGHT * 0.18, 310);
  light.addColorStop(0, `${glow}77`);
  light.addColorStop(1, `${glow}00`);
  context.fillStyle = light;
  context.fillRect(0, 0, WIDTH, HEIGHT);

  context.globalAlpha = 0.16;
  context.strokeStyle = shape;
  context.lineWidth = 2;
  for (let i = 0; i < 7; i++) {
    context.beginPath();
    context.arc(760, 70, 38 + i * 27, Math.PI * 0.12, Math.PI * 1.28);
    context.stroke();
  }
  context.globalAlpha = 0.12;
  context.fillStyle = shape;
  context.beginPath();
  context.moveTo(500, HEIGHT);
  context.lineTo(720, 45);
  context.lineTo(845, HEIGHT);
  context.closePath();
  context.fill();
  context.globalAlpha = 0.1;
  context.fillRect(0, HEIGHT - 18, WIDTH, 18);
  context.globalAlpha = 1;

  return canvas.toBuffer('image/png');
}

await mkdir(OUTPUT_DIR, { recursive: true });
for (const background of backgrounds) {
  await writeFile(path.join(OUTPUT_DIR, background.file), paintBackground(background));
}

const defaultPath = path.join(OUTPUT_DIR, 'default.png');
try {
  await access(defaultPath);
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  const canvas = createCanvas(WIDTH, HEIGHT);
  const context = canvas.getContext('2d');
  const gradient = context.createLinearGradient(0, 0, WIDTH, HEIGHT);
  gradient.addColorStop(0, '#202936');
  gradient.addColorStop(1, '#34404b');
  context.fillStyle = gradient;
  context.fillRect(0, 0, WIDTH, HEIGHT);
  context.globalAlpha = 0.12;
  context.fillStyle = '#d7e0e8';
  context.beginPath();
  context.arc(760, 40, 170, 0, Math.PI * 2);
  context.fill();
  await writeFile(defaultPath, canvas.toBuffer('image/png'));
}

console.log(`Backgrounds gerados em ${OUTPUT_DIR}`);
