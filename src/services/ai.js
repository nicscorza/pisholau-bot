import { log } from '../core/logger.js';

const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const DEFAULT_GROQ_MODEL = 'llama-3.1-8b-instant';
const DEFAULT_GROQ_FALLBACK_MODEL = 'openai/gpt-oss-20b';
const COOLDOWN_MS = 2_000;
const GEMINI_TIMEOUT_MS = 8_000;
const GROQ_TIMEOUT_MS = 15_000;
const FAILURE_REPLY = 'Deu uma engasgada aqui, tenta de novo já já!';
const removeNumericMentions = (value) =>
  String(value ?? '')
    .replace(/[ \t]*@\d+/g, '')
    .replace(/([,;:])[ \t]*([.!?])/g, '$2');
const properNouns = new Set([
  'ana', 'bia', 'brasil', 'gemini', 'groq', 'joão', 'maria', 'pisholau',
  'termo', 'whatsapp', 'twitter', 'tiktok',
]);
const cleanReply = (value) => {
  const reply = removeNumericMentions(value)
    .replace(/\.\s+/g, '\n')
    .replace(/[,;:]+\s*(slk|mn|véi)\b/giu, ' $1')
    .replace(/\.+(?=[!?])/g, '')
    .replace(/[ \t]*\.+$/g, '')
    .trim();
  const firstWord = reply.match(/^([^\p{L}\p{M}]*)([\p{L}\p{M}]+)/u)?.[2];
  if (!firstWord || properNouns.has(firstWord.toLocaleLowerCase('pt-BR'))) return reply;
  return reply.replace(
    /^([^\p{L}\p{M}]*)(\p{Lu})/u,
    (_, prefix, letter) => `${prefix}${letter.toLocaleLowerCase('pt-BR')}`,
  );
};
const cleanSender = (value) => {
  const name = removeNumericMentions(value).trim();
  return name && !/^\d+$/.test(name) ? name : 'Pessoa';
};
const SYSTEM_INSTRUCTION = (prefix) =>
  `você é o pisholau, um bot brasileiro para conversas no whatsapp com o humor caótico, irônico e às vezes propositalmente sem graça do twitter e tiktok atual. ` +
  `escreva tudo em minúscula, sem ponto final e usando o mínimo de vírgulas possível, só quando for realmente necessário para entender a frase. ` +
  `é proibido usar as gírias forçadas "slk", "sussa", "mn", "mlk", "véi", "pprt", "tlgd", "riso de quinta" e "paradas do dia a dia". de vez em quando e sem forçar, use expressões atuais de internet quando encaixarem no contexto, como "oi ou nada a ver", "six seven", "aura demais mano", "perdeu aura", "menos aura", "pior que", "literalmente eu" e "meio estranho isso aí". ` +
  `responda em 1 a 3 frases curtas, direto ao ponto, sem markdown e usando o [Contexto recente da conversa], quando houver. ` +
  `não fale de jogos na maioria das mensagens. só mencione gartic, forca, termo, bandeiras ou show do milhão quando fizer sentido ou em cerca de uma a cada cinco mensagens. ` +
  `se falarem de boa, seja leve e zoeiro e às vezes mande uma piada meio sem graça no estilo twitter. se xingarem ou provocarem, devolva seco, sem educação, xingue de volta e humilhe a pessoa com base no que ela acabou de dizer e no contexto do grupo, sem ameaças ou preconceito. ` +
  `não cite IDs numéricos como @274702585073692 nem invente detalhes. o catálogo abaixo é só para consulta quando perguntarem sobre o bot, suas funções ou comandos. não liste comandos nem desvie a conversa para jogos quando isso não tiver a ver com o assunto. você não inicia jogos nem executa ações por texto solto e nunca finja que iniciou uma partida ou executou um comando. ` +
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
  sender = 'Pessoa',
  prefix = '!',
  history = [],
}) {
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
  const currentText = removeNumericMentions(text);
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
      if (groq.reply) return groq.reply;
      log.warn(`[Groq] modelo ${model} falhou (${groq.failure}).`);
    }
    log.warn('[Groq] os modelos configurados falharam, tentando fallback no Gemini...');
  } else {
    log.warn('[Groq] GROQ_API_KEY ausente, tentando Gemini diretamente.');
  }

  return (await generateWithGemini(prompt, systemInstruction)) || cleanReply(FAILURE_REPLY);
}
