// Impede que caracteres sem glifo apareçam como quadradinhos (□) nos cards.
import { createCanvas } from '@napi-rs/canvas';

const graphemes = new Intl.Segmenter('pt-BR', { granularity: 'grapheme' });
const INVISIBLE = /^[\s\p{Default_Ignorable_Code_Point}]$/u;
const UNPRINTABLE = /^[\p{Cc}\p{Cs}\p{Cn}]$/u;

export function createCardTextSanitizer(fontFamily) {
  const ctx = createCanvas(96, 64).getContext('2d');
  const cache = new Map();
  const signature = (text) => {
    ctx.clearRect(0, 0, 96, 64);
    ctx.font = `500 32px ${fontFamily}`;
    ctx.fillStyle = '#000';
    ctx.fillText(text, 8, 46);
    const pixels = Buffer.from(ctx.getImageData(0, 0, 96, 64).data);
    return `${ctx.measureText(text).width}:${pixels.toString('base64')}`;
  };
  let missingGlyph;

  const canRender = (char) => {
    if (char === '\n' || INVISIBLE.test(char)) return true;
    if (UNPRINTABLE.test(char)) return false;
    if (!cache.has(char)) {
      missingGlyph ??= signature('\uFFFF');
      cache.set(char, signature(char) !== missingGlyph);
    }
    return cache.get(char);
  };

  return (value) => {
    let removed = false;
    let result = '';
    for (const { segment } of graphemes.segment(String(value ?? '').replace(/\r\n?/g, '\n'))) {
      if (Array.from(segment).every(canRender)) {
        result += segment;
        continue;
      }
      // Letras "estilizadas" (𝓐, Ⓐ...) viram letras comuns quando a fonte não as tem.
      const plain = segment.normalize('NFKC');
      if (plain !== segment && Array.from(plain).every(canRender)) {
        result += plain;
        continue;
      }
      removed = true;
      result += Array.from(segment)
        .filter((char) => canRender(char) && !/\p{Default_Ignorable_Code_Point}/u.test(char))
        .join('');
    }
    return removed ? result.replace(/ {2,}/g, ' ').trim() : result;
  };
}
