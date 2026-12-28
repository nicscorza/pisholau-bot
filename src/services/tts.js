// Text-to-Speech gratuito via Google Translate TTS + conversão para OGG/Opus.
import * as googleTTS from 'google-tts-api';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { convertToOggOpus, VOICE_MIMETYPE } from '../utils/audio.js';

export const MAX_TTS_CHARS = 200;
// O endpoint do Google Translate TTS usa "pt" para português (pt-BR retorna vazio).
export const TTS_LANG = 'pt';

export function normalizeTtsText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

const defaultFetchAudioBase64 = (text, options) => googleTTS.getAudioBase64(text, options);

/**
 * Sintetiza o texto em voz OGG/Opus dentro de `outputDir`.
 * Retorna `{ filePath, buffer, mimetype }`; quem chama cuida da limpeza de `outputDir`.
 */
export async function synthesizeTtsOgg(text, {
  outputDir,
  lang = TTS_LANG,
  timeoutMs = 15_000,
  fetchAudioBase64 = defaultFetchAudioBase64,
} = {}) {
  const clean = normalizeTtsText(text);
  if (!clean) {
    const error = new Error('Texto vazio para TTS.');
    error.code = 'TTS_EMPTY_TEXT';
    throw error;
  }
  if (clean.length > MAX_TTS_CHARS) {
    const error = new Error(`Texto excede o limite de ${MAX_TTS_CHARS} caracteres.`);
    error.code = 'TTS_TEXT_TOO_LONG';
    throw error;
  }
  if (!outputDir) throw new Error('Diretório temporário do TTS não informado.');

  const base64 = await fetchAudioBase64(clean, {
    lang,
    slow: false,
    timeout: timeoutMs,
  });
  if (typeof base64 !== 'string' || !base64.trim()) {
    throw new Error('Resposta vazia do serviço de TTS.');
  }

  const mp3Path = path.join(outputDir, 'tts.mp3');
  const oggPath = path.join(outputDir, 'tts.ogg');
  await writeFile(mp3Path, Buffer.from(base64, 'base64'));
  await convertToOggOpus(mp3Path, oggPath);
  const buffer = await readFile(oggPath);
  return { filePath: oggPath, inputPath: mp3Path, buffer, mimetype: VOICE_MIMETYPE };
}
