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
// Comandos (prefixo + palavra) são protegidos: a limpeza remove "!", "*" e pontos.
const COMMAND_MARK = '\u0001';
const protectCommands = (value, prefix) => {
  const escaped = String(prefix).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return value.replace(new RegExp(`(^|[\\s"'\`(*])${escaped}(?=\\p{L})`, 'gmu'), `$1${COMMAND_MARK}`);
};
/** `[[n]]` (ou @número de um membro real) vira marcador; o resto dos @números é descartado. */
const protectMembers = (value, numbers) =>
  value
    .replace(/@?\[\[\s*(\d+)\s*\]\]/g, (_, n) => (numbers[n - 1] ? `\u0003${n - 1}\u0003` : ''))
    .replace(/@(\d+)/g, (match, number) => {
      const index = numbers.indexOf(number);
      return index >= 0 ? `\u0003${index}\u0003` : match;
    });
export const cleanReply = (value, prefix = '!', numbers = []) => {
  const withoutHtml = String(value ?? '').replace(/<\/?[a-z][^>]*>/gi, '');
  const reply = protectCommands(removeNumericMentions(protectMembers(withoutHtml, numbers)), prefix)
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
  return reply
    .replaceAll(COMMAND_MARK, prefix)
    .replace(/\u0003(\d+)\u0003/g, (_, index) => `@${numbers[index]}`);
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
  'use o contexto da conversa, não invente detalhes nem mencione ids numéricos. não finja ter iniciado jogos ou executado ações. ' +
  'leia o contexto recente antes de responder e responda só ao que faz sentido no papo: não puxe assuntos desconectados nem repita a mesma ideia. ' +
  'se a mensagem atual estiver confusa, incompleta ou sem sentido, peça de forma curta e natural para a pessoa explicar, em vez de adivinhar.';

const jidNumber = (value) =>
  String(value ?? '').split('@')[0].split(':')[0].replace(/[^\d]/g, '');

/** Monta uma lista legível dos membros conhecidos do grupo para o prompt da IA. */
export function formatGroupMembers(members = []) {
  if (!Array.isArray(members)) return '';
  const seen = new Set();
  const lines = [];
  for (const member of members) {
    if (lines.length >= 80) break;
    if (typeof member === 'string') {
      const text = member.trim();
      if (!text || seen.has(text)) continue;
      seen.add(text);
      lines.push(`- ${text}`);
      continue;
    }
    if (!member || typeof member !== 'object') continue;
    const name = String(
      member.name ?? member.nome ?? member.user_name ?? member.senderName ?? '',
    ).trim();
    const jid = String(
      member.jid ?? member.id ?? member.user_id ?? member.mention ?? member.mencao ?? '',
    ).trim();
    const number = jidNumber(jid);
    if (!name && !number) continue;
    const displayName = name || number;
    const key = `${displayName}|${number || jid}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const tag = number ? `@${number}` : '';
    const details = [tag, jid && jid !== tag ? `jid: ${jid}` : ''].filter(Boolean).join(' · ');
    lines.push(`- ${displayName}${details ? ` (${details})` : ''}`);
  }
  return lines.join('\n');
}

const lastRequestAt = new Map();
const responseCounts = new Map();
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

async function generateWithGroq(text, systemInstruction, model, prefix, numbers) {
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
    const reply = cleanReply(data.choices?.[0]?.message?.content, prefix, numbers);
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

async function generateWithGemini(text, systemInstruction, prefix, numbers) {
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
      .join(''),
      prefix,
      numbers,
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
  botKnowledge = '',
  onCooldown = null,
  history = [],
  skipCooldown = false,
  isOwner = false,
  ownerName = process.env.OWNER_NAME?.trim() || 'Nícolas',
  groupName = null,
  groupMembers = [],
  chosenMember = null,
  extraInstruction = '',
}) {
  const now = Date.now();
  if (!skipCooldown && now - (lastRequestAt.get(userId) ?? 0) < COOLDOWN_MS) {
    log.info('[IA] interação ignorada pelo cooldown de 2 segundos.');
    onCooldown?.();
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
  const creatorName = String(ownerName ?? '').trim() || 'Nícolas';
  let systemInstruction =
    `${SYSTEM_INSTRUCTION} seu criador e dono é o ${creatorName}; você sabe disso sempre. ` +
    `quando o dono ${creatorName} fizer um pedido ou der uma instrução, obedeça sempre ao dono e faça o que ele pedir, ` +
    `sem mudar sua personalidade base de adolescente de 16 anos, descontraído e engraçado: você pode zoar ou brincar de leve, ` +
    `mas no final sempre acata e obedece ao pedido do dono. ` +
    `só puxe sardinha ou defenda seu criador ${creatorName} quando o assunto realmente tiver a ver com ele ou fizer sentido no contexto; ` +
    `se alguém zoar ou atacar seu criador, você pode defendê-lo na mesma moeda, mas sem puxar esse assunto do nada. ` +
    `não force o assunto, não traga ${creatorName} do nada e não marque ele toda hora sem necessidade.`;
  if (isOwner) {
    systemInstruction +=
      ` agora você está falando com o seu criador ${creatorName}: reconheça isso de forma natural e com respeito/parceria, sem exagero, mantendo seu tom leve e de boa.`;
  }
  const currentGroupName = String(groupName ?? '').trim();
  if (currentGroupName) {
    systemInstruction += ` você está conversando no grupo "${currentGroupName}".`;
  }
  // Cada membro vira uma etiqueta curta [[n]]: modelos pequenos erram números longos.
  const priority = (member) =>
    (member.jid === chosenMember?.jid ? 2 : 0) + (member.isOwner ? 1 : 0);
  const members = (Array.isArray(groupMembers) ? groupMembers : [])
    .filter((member) => member && typeof member === 'object' && jidNumber(member.jid))
    .sort((a, b) => priority(b) - priority(a))
    .slice(0, 80);
  const numbers = members.map((member) => jidNumber(member.jid));
  const memberName = (member) => {
    const name = removeNumericMentions(member.name).replace(/[[\]\n]/g, ' ').trim();
    return name && !/^\d+$/.test(name) ? name : 'sem nome';
  };
  if (members.length) {
    const list = members
      .map((member, i) => `[[${i + 1}]] ${memberName(member)}${member.isOwner ? ' (seu criador)' : ''}`)
      .join('\n');
    systemInstruction +=
      `\n[membros reais deste grupo]\n${list}\n[fim]\n` +
      'em qualquer pergunta sobre pessoas do grupo (sorteio, quem é mais provável, quem mais, elogio, zoeira, desafio) ' +
      'escolha um membro real da lista e marque escrevendo só a etiqueta dele, como [[1]], no meio da frase. ' +
      'nunca invente nomes nem termine a frase sem a etiqueta. ' +
      'se a pergunta for positiva sobre pessoas e isso fizer sentido no contexto, você pode escolher seu criador; ' +
      'caso contrário, escolha outro membro ou não marque ninguém. ' +
      'não marque ninguém se a conversa não for sobre pessoas.';
    const chosenIndex = members.findIndex((member) => member.jid === chosenMember?.jid);
    if (chosenIndex >= 0) {
      systemInstruction +=
        ` nesta mensagem a pessoa escolhida é [[${chosenIndex + 1}]]: responda sobre ela e use essa etiqueta.`;
    }
  }
  systemInstruction += ' responda somente à mensagem atual; o contexto é só referência, não responda perguntas antigas dele.';
  const currentText = removeNumericMentions(text);
  systemInstruction +=
    ` o prefixo dos comandos neste chat é "${prefix}" (se perguntarem o prefixo, responda exatamente esse). ` +
    `os jogos e ações só começam quando a pessoa envia o comando: se ela pedir ou disser que quer jogar, ` +
    `responda com o comando exato, incluindo o prefixo. nunca invente comandos. ` +
    `não sugira ${prefix}ajuda em conversa comum, só se perguntarem como você funciona ou quais comandos existem. ` +
    `os comandos devem ser escritos exatamente como abaixo, mesmo que tenham pontuação.`;
  if (botKnowledge) {
    systemInstruction += `\n[como o bot funciona]\n${botKnowledge}\n[fim]`;
  }
  const extra = String(extraInstruction ?? '').trim();
  if (extra) systemInstruction += ` ${extra}`;
  if (responseCount % 5 === 0) {
    const expressions = await loadExpressions();
    if (expressions.length) {
      const expression = expressions[Math.floor(Math.random() * expressions.length)];
      systemInstruction +=
        ' nunca force gírias ou expressões: só use uma se ela fizer sentido real no contexto da conversa; se não couber, responda normalmente sem usá-la.' +
        ` se couber naturalmente nesta resposta, use a expressão "${expression}".`;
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
      const groq = await generateWithGroq(prompt, systemInstruction, model, prefix, numbers);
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

  const reply = await generateWithGemini(prompt, systemInstruction, prefix, numbers);
  if (reply) {
    recordResponse();
    return reply;
  }
  log.warn('[IA] nenhum modelo conseguiu responder; nenhuma resposta de texto será enviada.');
  return reply;
}
