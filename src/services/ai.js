import { readFile } from 'node:fs/promises';
import { log } from '../core/logger.js';

const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const DEFAULT_GROQ_MODEL = 'llama-3.1-8b-instant';
const DEFAULT_GROQ_FALLBACK_MODEL = 'openai/gpt-oss-20b';
const COOLDOWN_MS = 2_000;
const GEMINI_TIMEOUT_MS = 8_000;
const GROQ_TIMEOUT_MS = 15_000;
const EXPRESSIONS_PATH = new URL('../../data/ai-expressoes.json', import.meta.url);
const removeNumericMentions = (value) =>
  String(value ?? '')
    .replace(/[ \t]*@\d+/g, '')
    .replace(/([,;:])[ \t]*([.!?])/g, '$2');
const cleanReply = (value) => {
  const reply = removeNumericMentions(value)
    .replace(/\p{Extended_Pictographic}(?:[\uFE0E\uFE0F])?(?:\u200D\p{Extended_Pictographic}(?:[\uFE0E\uFE0F])?)*/gu, '')
    .replace(/\p{Regional_Indicator}{2}/gu, '')
    .replace(/[\u{1F3FB}-\u{1F3FF}\uFE0E\uFE0F\u200D\u20E3\u{E0020}-\u{E007F}]/gu, '')
    .replace(/\*/g, '')
    .replace(/!+/g, '')
    .replace(/\.\s+/g, '\n')
    .replace(/[ \t]*\.+[ \t]*(?=\n|$)/g, '')
    .toLowerCase()
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .trim();
  return reply;
};
const cleanSender = (value) => {
  const name = removeNumericMentions(value).trim();
  return name && !/^\d+$/.test(name) ? name : 'Pessoa';
};
const SYSTEM_INSTRUCTION =
  'você é o pisholau, um jovem brasileiro de 16 anos no whatsapp. escreva tudo em minúsculo, sem começar frases com maiúscula. ' +
  'nunca use emojis. nunca use markdown nem asteriscos, sublinhados ou crases para destacar nomes de jogos. ' +
  'use pouquíssima pontuação, quase nada de vírgulas e nunca use ponto de exclamação. ' +
  'nunca mande textão: responda direto em no máximo 2 ou 3 linhas curtas e separe ideias diferentes por quebra de linha. ' +
  'fale de forma natural e direta, sem parecer assistente virtual. ' +
  'mantenha o espelhamento: seja de boa com quem fala de boa, mas devolva xingamento ou zoeira na mesma moeda e aumente o nível gradualmente se a pessoa for grossa, sem ameaças ou preconceito. ' +
  'use o contexto da conversa, não invente detalhes nem mencione ids numéricos. não finja ter iniciado jogos ou executado ações.';

const lastRequestAt = new Map();
const responseCounts = new Map();
const normalizeForIntent = (value) =>
  removeNumericMentions(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
const asksAboutGames = (value) =>
  /\b(o que (?:da pra |posso |eu posso )?jogar|o que (?:voce|vc|ce|ele) faz|(?:voce|vc|ce) e (?:um )?bot|(?:se )?(?:voce|vc|ce|ele) e (?:um )?bot|quais jogos|que jogos(?: tem)?)\b/.test(
    normalizeForIntent(value),
  );

async function loadExpressions() {
  try {
    const expressions = JSON.parse(await readFile(EXPRESSIONS_PATH, 'utf8'));
    if (!Array.isArray(expressions)) {
      log.warn('[IA] data/ai-expressoes.json deve conter uma lista.');
      return [];
    }
    return expressions.filter((expression) =>
      typeof expression === 'string' && expression.trim(),
    ).map((expression) => expression.trim());
  } catch (error) {
    log.warn(`[IA] não foi possível carregar data/ai-expressoes.json (${error.code === 'ENOENT' ? 'arquivo ausente' : 'JSON inválido ou erro de leitura'}).`);
    return [];
  }
}

async function generateWithGroq(text, systemInstruction, model) {
  const apiKey = process.env.GROQ_API_KEY?.trim();
  if (!apiKey) return { reply: null, failure: 'GROQ_API_KEY ausente' };

  try {
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(GROQ_TIMEOUT_MS),
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemInstruction },
          { role: 'user', content: text },
        ],
        temperature: 0.85,
        presence_penalty: 0.35,
        frequency_penalty: 0.35,
        max_tokens: 300,
      }),
    });
    if (!response.ok) {
      return { reply: null, failure: `HTTP ${response.status}` };
    }

    const data = await response.json();
    const reply = cleanReply(data.choices?.[0]?.message?.content);
    return reply
      ? { reply, failure: null }
      : { reply: null, failure: 'resposta vazia' };
  } catch (error) {
    const timedOut = error instanceof Error &&
      ['TimeoutError', 'AbortError'].includes(error.name);
    return {
      reply: null,
      failure: timedOut ? 'timeout' : 'erro de rede ou leitura da resposta',
    };
  }
}

async function generateWithGemini(text, systemInstruction) {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    log.warn('[Gemini] GEMINI_API_KEY ausente.');
    return null;
  }

  const model = process.env.GEMINI_MODEL?.trim() || DEFAULT_MODEL;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents: [{ role: 'user', parts: [{ text }] }],
        generationConfig: { maxOutputTokens: 180 },
      }),
    });
    if (!response.ok) {
      log.warn(`[Gemini] falhou (HTTP ${response.status}).`);
      return null;
    }

    const data = await response.json();
    const reply = cleanReply(data.candidates?.[0]?.content?.parts
      ?.map((part) => part.text)
      .filter(Boolean)
      .join('')
    );
    if (reply) return reply;
    log.warn('[Gemini] falhou (resposta vazia).');
  } catch (error) {
    const timedOut = error instanceof Error &&
      ['TimeoutError', 'AbortError'].includes(error.name);
    log.warn(`[Gemini] falhou (${timedOut ? 'timeout' : 'erro de rede ou leitura'}).`);
  }
  return null;
}

export async function generateReply({
  text,
  userId,
  chatId = userId,
  sender = 'Pessoa',
  prefix = '!',
  history = [],
  skipCooldown = false,
}) {
  const now = Date.now();
  if (!skipCooldown && now - (lastRequestAt.get(userId) ?? 0) < COOLDOWN_MS) {
    log.info('[IA] interação ignorada pelo cooldown de 2 segundos.');
    return null;
  }
  lastRequestAt.set(userId, now);
  if (lastRequestAt.size > 5_000) {
    for (const [id, timestamp] of lastRequestAt) {
      if (now - timestamp > 60_000) lastRequestAt.delete(id);
    }
  }

  const responseCount = (responseCounts.get(chatId) ?? 0) + 1;
  const recordResponse = () => {
    responseCounts.set(chatId, responseCount);
    if (responseCounts.size > 5_000) {
      responseCounts.delete(responseCounts.keys().next().value);
    }
  };
  let systemInstruction = SYSTEM_INSTRUCTION;
  const currentText = removeNumericMentions(text);
  if (responseCount % 5 === 0 || asksAboutGames(currentText)) {
    systemInstruction +=
      ' se perguntarem o que dá para jogar ou o que você faz, responda naturalmente em texto puro e minúsculo que tem gartic, termo, forca, adivinhe a bandeira e show do milhão.';
  }
  if (responseCount % 5 === 0) {
    const expressions = await loadExpressions();
    if (expressions.length) {
      const expression = expressions[Math.floor(Math.random() * expressions.length)];
      systemInstruction += ` se couber naturalmente nesta resposta, use a expressão "${expression}".`;
    }
  }
  const prompt = history.length
    ? `[Contexto recente da conversa]\n${history
        .slice(-10)
        .map(({ sender: name, text: message }) =>
          `${cleanSender(name)}: ${removeNumericMentions(message)}`)
        .join('\n')}\n[Fim do contexto]\n\nMensagem atual de ${cleanSender(sender)}: ${currentText}`
    : currentText;
  if (process.env.GROQ_API_KEY?.trim()) {
    const models = [
      process.env.GROQ_MODEL?.trim() || DEFAULT_GROQ_MODEL,
      process.env.GROQ_FALLBACK_MODEL?.trim() || DEFAULT_GROQ_FALLBACK_MODEL,
    ];
    for (const model of models) {
      const groq = await generateWithGroq(prompt, systemInstruction, model);
      if (groq.reply) {
        recordResponse();
        return groq.reply;
      }
      log.warn(`[Groq] modelo ${model} falhou (${groq.failure}).`);
    }
    log.warn('[Groq] os modelos configurados falharam, tentando fallback no Gemini...');
  } else {
    log.warn('[Groq] GROQ_API_KEY ausente, tentando Gemini diretamente.');
  }

  const reply = await generateWithGemini(prompt, systemInstruction);
  if (reply) {
    recordResponse();
    return reply;
  }
  log.warn('[IA] nenhum modelo conseguiu responder; nenhuma resposta de texto será enviada.');
  return reply;
}
