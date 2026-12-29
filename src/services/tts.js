// Text-to-Speech via Microsoft Edge TTS (voz neural) + conversão para OGG/Opus.
import { EdgeTTS } from 'node-edge-tts';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { convertToOggOpus, VOICE_MIMETYPE } from '../utils/audio.js';

export const MAX_TTS_CHARS = 200;
export const TTS_LANG = 'pt-BR';
export const DEFAULT_TTS_VOICE = 'pt-BR-AntonioNeural';
const EDGE_OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';

export function normalizeTtsText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

/** Voz padrão masculina (pt-BR), ajustável por `voice`, `TTS_VOICE` ou config. */
export function resolveTtsVoice(voice) {
  return String(voice ?? '').trim()
    || process.env.TTS_VOICE?.trim()
    || config.ttsVoice?.trim()
    || DEFAULT_TTS_VOICE;
}

export function buildEdgeTtsConfig({
  voice,
  lang = TTS_LANG,
  timeoutMs = 15_000,
} = {}) {
  return {
    voice: resolveTtsVoice(voice),
    lang,
    outputFormat: EDGE_OUTPUT_FORMAT,
    saveSubtitles: false,
    timeout: timeoutMs,
  };
}

/** Gera o áudio MP3 temporário com o Edge TTS (sem chave de API). */
export async function synthesizeWithEdgeTts(text, outputPath, options = {}) {
  const tts = new EdgeTTS(buildEdgeTtsConfig(options));
  await tts.ttsPromise(text, outputPath);
  return outputPath;
}

/**
 * Sintetiza o texto em voz OGG/Opus dentro de `outputDir`.
 * Retorna `{ filePath, inputPath, buffer, mimetype }`; quem chama cuida da limpeza de `outputDir`.
 */
export async function synthesizeTtsOgg(text, {
  outputDir,
  voice,
  lang = TTS_LANG,
  timeoutMs = 15_000,
  synthesizeAudio = synthesizeWithEdgeTts,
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

  const mp3Path = path.join(outputDir, 'tts.mp3');
  const oggPath = path.join(outputDir, 'tts.ogg');
  await synthesizeAudio(clean, mp3Path, {
    voice: resolveTtsVoice(voice),
    lang,
    timeoutMs,
  });
  await convertToOggOpus(mp3Path, oggPath);
  const buffer = await readFile(oggPath);
  return { filePath: oggPath, inputPath: mp3Path, buffer, mimetype: VOICE_MIMETYPE };
}
