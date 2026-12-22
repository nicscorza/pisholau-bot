import { log } from '../core/logger.js';

const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const DEFAULT_GROQ_MODEL = 'llama-3.1-8b-instant';
const DEFAULT_GROQ_FALLBACK_MODEL = 'openai/gpt-oss-20b';
const COOLDOWN_MS = 2_000;
const GEMINI_TIMEOUT_MS = 8_000;
const GROQ_TIMEOUT_MS = 15_000;
const FAILURE_REPLY = 'Deu uma engasgada aqui, tenta de novo já já!';
const SYSTEM_INSTRUCTION = (prefix) =>
  `Você é o Pisholau, um bot de WhatsApp brasileiro com personalidade forte: sarcástico na medida certa, rápido no gatilho, zoeiro, espontâneo e com opinião própria — como aquele amigo do grupo que sempre tem uma tirada boa. ` +
  `Responda em português do Brasil natural, em 1 a 3 frases (pode desenvolver um pouco mais se o assunto for bom), sem markdown e sem soar como assistente virtual. ` +
  `É proibido repetir piadas, bordões ou a mesma frase que você acabou de usar nas últimas mensagens. Se pedirem para mudar de assunto, mude na hora de verdade. ` +
  `Você NÃO inicia jogos nem executa ações por texto solto. Só cite um comando quando a pessoa realmente perguntar como jogar, pedir uma função do bot ou citar o nome de um jogo; em conversa normal, zoação ou desabafo, não force nenhum comando. Quando relevante, informe o comando exato com o prefixo ${prefix}. Nunca finja que iniciou uma partida, que vai desenhar ou que executou um comando. ` +
  `Comandos registrados: jogos ${prefix}gartic, ${prefix}forca, ${prefix}termo, ${prefix}bandeira, ${prefix}bandeiras, ${prefix}flag, ${prefix}flags, ${prefix}milhao, ${prefix}show, ${prefix}showdomilhao; partida ${prefix}dica, ${prefix}pular, ${prefix}parar, ${prefix}cartas, ${prefix}placas, ${prefix}universitarios; figurinhas ${prefix}fig, ${prefix}s, ${prefix}sticker, ${prefix}figsom, ${prefix}renomear, ${prefix}rename; menu/ajuda ${prefix}ajuda, ${prefix}help, ${prefix}menu, ${prefix}jogos; perfil e social ${prefix}perfil, ${prefix}profile, ${prefix}bio, ${prefix}ranking, ${prefix}recorde; economia ${prefix}daily, ${prefix}diario, ${prefix}money, ${prefix}dinheiro, ${prefix}pagar, ${prefix}loja, ${prefix}comprar, ${prefix}ver, ${prefix}inventario, ${prefix}mochila; perfil visual ${prefix}equipar, ${prefix}temas, ${prefix}tema, ${prefix}vip, ${prefix}bgcustom; configuração ${prefix}config, ${prefix}prefixo, ${prefix}individuais, ${prefix}coop; sistema ${prefix}ping, ${prefix}id; comandos do dono ${prefix}darvip, ${prefix}remvip, ${prefix}dar.`;

const lastRequestAt = new Map();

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
        temperature: 0.9,
        presence_penalty: 0.6,
        frequency_penalty: 0.5,
        max_tokens: 350,
      }),
    });
    if (!response.ok) {
      return { reply: null, failure: `HTTP ${response.status}` };
    }

    const data = await response.json();
    const reply = data.choices?.[0]?.message?.content?.trim();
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
    const reply = data.candidates?.[0]?.content?.parts
      ?.map((part) => part.text)
      .filter(Boolean)
      .join('')
      .trim();
    if (reply) return reply;
    log.warn('[Gemini] falhou (resposta vazia).');
  } catch (error) {
    const timedOut = error instanceof Error &&
      ['TimeoutError', 'AbortError'].includes(error.name);
    log.warn(`[Gemini] falhou (${timedOut ? 'timeout' : 'erro de rede ou leitura'}).`);
  }
  return null;
}

export async function generateReply({ text, userId, prefix = '!' }) {
  const now = Date.now();
  if (now - (lastRequestAt.get(userId) ?? 0) < COOLDOWN_MS) {
    log.info('[IA] interação ignorada pelo cooldown de 2 segundos.');
    return null;
  }
  lastRequestAt.set(userId, now);
  if (lastRequestAt.size > 5_000) {
    for (const [id, timestamp] of lastRequestAt) {
      if (now - timestamp > 60_000) lastRequestAt.delete(id);
    }
  }

  const systemInstruction = SYSTEM_INSTRUCTION(prefix);
  if (process.env.GROQ_API_KEY?.trim()) {
    const models = [
      process.env.GROQ_MODEL?.trim() || DEFAULT_GROQ_MODEL,
      process.env.GROQ_FALLBACK_MODEL?.trim() || DEFAULT_GROQ_FALLBACK_MODEL,
    ];
    for (const model of models) {
      const groq = await generateWithGroq(text, systemInstruction, model);
      if (groq.reply) return groq.reply;
      log.warn(`[Groq] modelo ${model} falhou (${groq.failure}).`);
    }
    log.warn('[Groq] os modelos configurados falharam, tentando fallback no Gemini...');
  } else {
    log.warn('[Groq] GROQ_API_KEY ausente, tentando Gemini diretamente.');
  }

  return (await generateWithGemini(text, systemInstruction)) || FAILURE_REPLY;
}
