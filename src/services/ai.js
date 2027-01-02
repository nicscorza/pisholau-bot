import { readFile } from 'node:fs/promises';
import { log } from '../core/logger.js';
import {
  FREE_GROQ_MODEL_COUNT,
  clearModelCooldown,
  estimateDeepSeekCostBrl,
  hasProviderCredentials,
  isModelCooldownFailure,
  isModelInCooldown,
  markModelCooldown,
  requestChatCompletion,
  resolveProviderCascade,
} from './aiProviders.js';
import {
  BASE_SYSTEM,
  KNOWLEDGE_MODULES,
  buildSystemInstruction,
} from './aiKnowledge.js';

export { BASE_SYSTEM, KNOWLEDGE_MODULES, buildSystemInstruction };

const COOLDOWN_MS = 2_000;
const EXPRESSIONS_PATH = new URL('../../data/ai-expressoes.json', import.meta.url);
export const DEFAULT_AI_HISTORY_LIMIT = 10;
export function resolveAiHistoryLimit(env = process.env) {
  const parsed = Number(env?.AI_HISTORY_LIMIT);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_AI_HISTORY_LIMIT;
  return Math.min(50, Math.floor(parsed));
}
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
const jidNumber = (value) =>
  String(value ?? '').split('@')[0].split(':')[0].replace(/[^\d]/g, '');

const cleanMentionLabel = (value) => {
  const label = removeNumericMentions(value).replace(/^@+/, '').trim();
  if (!label) return '';
  return `@${label}`;
};

/** Monta o texto do usuário com histórico, citação e menções explícitas para a IA. */
export function formatAiPrompt({
  text = '',
  sender = 'Pessoa',
  quotedText = '',
  quotedSender = '',
  mentions = [],
  history = [],
  historyLimit = DEFAULT_AI_HISTORY_LIMIT,
} = {}) {
  const senderName = cleanSender(sender);
  const currentText = removeNumericMentions(text);
  const quoted = removeNumericMentions(quotedText).trim();
  const historyLines = (historyLimit > 0 && Array.isArray(history) ? history : [])
    .slice(-Math.max(0, historyLimit))
    .map((entry) => `${cleanSender(entry?.sender)}: ${removeNumericMentions(entry?.text)}`);
  const mentionLabels = [...new Set(
    (Array.isArray(mentions) ? mentions : [])
      .map((mention) => cleanMentionLabel(
        typeof mention === 'string'
          ? mention
          : (mention?.name ?? mention?.label ?? mention?.alias ?? ''),
      ))
      .filter(Boolean),
  )];
  const mentionLine = mentionLabels.length
    ? `[menções na frase: ${mentionLabels.join(', ')}]`
    : '';
  const quotedAuthor = quoted ? cleanSender(quotedSender || 'outra pessoa') : '';
  const currentLines = [];
  if (quoted) {
    currentLines.push(`[${quotedAuthor} disse]: ${quoted}`);
    currentLines.push(`[${senderName} respondeu a ${quotedAuthor}]: ${currentText}`);
  } else if (historyLines.length || mentionLine) {
    currentLines.push(`Mensagem atual de ${senderName}: ${currentText}`);
  } else {
    return currentText;
  }
  if (mentionLine) currentLines.push(mentionLine);
  const currentBlock = currentLines.join('\n');
  if (!historyLines.length) return currentBlock;
  return `[Contexto recente da conversa]\n${historyLines.join('\n')}\n[Fim do contexto]\n\n${currentBlock}`;
}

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
    const alias = String(member.alias ?? '').trim();
    const name = String(
      alias || member.name || member.nome || member.user_name || member.senderName || '',
    ).trim();
    const jid = String(
      member.jid ?? member.id ?? member.user_id ?? member.mention ?? member.mencao ?? '',
    ).trim();
    const number = jidNumber(jid);
    if (!name && !number) continue;
    const displayName = name || number;
    // A chave é sempre o ID/JID: duas pessoas com o mesmo nome (ex.: ".") não se misturam.
    const key = jid || `${displayName}|${number}`;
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

async function generateWithProvider(provider, model, text, systemInstruction, prefix, numbers) {
  const result = await requestChatCompletion({
    provider,
    model,
    systemInstruction,
    userText: text,
  });
  if (!result.content) {
    return {
      reply: null,
      failure: result.failure,
      usage: result.usage,
      status: result.status,
      failureKind: result.failureKind,
      timedOut: result.timedOut,
    };
  }
  const reply = cleanReply(result.content, prefix, numbers);
  return reply
    ? { reply, failure: null, usage: result.usage }
    : {
        reply: null,
        failure: 'resposta vazia',
        failureKind: 'empty',
        usage: result.usage,
      };
}

export async function generateReply({
  text,
  quotedText = '',
  quotedSender = '',
  mentions = [],
  userId,
  chatId = userId,
  sender = 'Pessoa',
  prefix = '!',
  botKnowledge = '',
  onCooldown = null,
  history = [],
  skipCooldown = false,
  isOwner = false,
  ownerName = '',
  ownerJid = '',
  knownNames = null,
  userAliases = null,
  groupName = null,
  groupMembers = [],
  chosenMember = null,
  extraInstruction = '',
  // VIP+/VIP Grupo: usa DeepSeek antes da cascata Groq.
  preferDeepSeek = false,
  /** Limite de modelos Groq permitidos; por padrão usa 3 grátis ou todos os pagos. */
  maxGroqModels = null,
  /** Marca que o DeepSeek foi esgotado/indisponível e a resposta já é fallback Groq. */
  fallbackFromDeepSeek = false,
  /** Callback opcional com o uso/custo estimado do provedor que respondeu. */
  onUsage = null,
  /** Callback opcional quando um modelo entra em cooldown por erro 429. */
  onModelCooldown = null,
}) {
  const now = Date.now();
  const totalStart = Date.now();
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
  const rawMembers = (Array.isArray(groupMembers) ? groupMembers : [])
    .filter((member) => member && typeof member === 'object');
  const ownerMember = ownerJid
    ? rawMembers.find((member) =>
        member.isOwner || [member.jid, member.id, ...(member.ids ?? [])].includes(ownerJid))
    : rawMembers.find((member) => member.isOwner);
  const memberDisplayName = (member) => {
    if (!member) return '';
    const value = removeNumericMentions(member.alias ?? member.name ?? member.nome ?? '').trim();
    if (!value || /^\d+$/.test(value)) return '';
    if (member.jid?.endsWith('@lid') && value === jidNumber(member.jid)) return '';
    return value;
  };
  const creatorName = String(ownerName ?? '').trim()
    || memberDisplayName(ownerMember)
    || '';
  const ownerRef = creatorName
    ? `o ${creatorName}${ownerJid ? ` (id: ${ownerJid})` : ''}`
    : (ownerJid ? `a pessoa com id/jid ${ownerJid}` : 'a pessoa reconhecida pelo id/jid configurado');
  let systemInstruction =
    `${buildSystemInstruction(text, quotedText, { prefix })} ` +
    `seu criador e dono é ${ownerRef}; você reconhece o dono exclusivamente pelo id/jid, nunca pelo nome exibido no whatsapp, e sabe disso sempre. ` +
    `quando o dono${creatorName ? ` ${creatorName}` : ''} fizer um pedido ou der uma instrução, obedeça sempre ao dono e faça o que ele pedir, ` +
    `sem mudar sua personalidade base de adolescente de 16 anos, descontraído e engraçado: você pode zoar ou brincar de leve, ` +
    `mas no final sempre acata e obedece ao pedido do dono. ` +
    `só puxe sardinha ou defenda seu criador${creatorName ? ` ${creatorName}` : ''} quando o assunto realmente tiver a ver com ele ou fizer sentido no contexto; ` +
    `se alguém zoar ou atacar seu criador, você pode defendê-lo na mesma moeda, mas sem puxar esse assunto do nada. ` +
    `não force o assunto, não traga${creatorName ? ` ${creatorName}` : ' seu criador'} do nada e não marque ele toda hora sem necessidade. ` +
    `nunca elogie nem marque o dono automaticamente: só faça isso quando o contexto da conversa pedir de verdade.`;
  if (isOwner) {
    systemInstruction +=
      ` agora você está falando com o seu criador${creatorName ? ` ${creatorName}` : ''}: reconheça isso de forma natural e com respeito/parceria, sem exagero, mantendo seu tom leve e de boa.`;
  }
  const currentGroupName = String(groupName ?? '').trim();
  if (currentGroupName) {
    systemInstruction += ` você está conversando no grupo "${currentGroupName}".`;
  }
  // Cada membro vira uma etiqueta curta [[n]]: modelos pequenos erram números longos.
  // A ordenação/identidade usa sempre o JID; nomes repetidos (ex.: dois ".") continuam separados.
  const memberKey = (member) => String(member.jid ?? member.id ?? '').trim();
  const priority = (member) =>
    (memberKey(member) === memberKey(chosenMember ?? {}) ? 2 : 0) + (member.isOwner ? 1 : 0);
  const members = rawMembers
    .filter((member) => jidNumber(member.jid ?? member.id))
    .sort((a, b) => priority(b) - priority(a))
    .slice(0, 80);
  const numbers = members.map((member) => jidNumber(member.jid ?? member.id));
  const memberName = (member) => {
    const name = removeNumericMentions(member.alias ?? member.name ?? member.nome ?? '')
      .replace(/[[\]\n]/g, ' ').trim();
    return name && !/^\d+$/.test(name) ? name : 'sem nome';
  };
  const extraAliases = new Map();
  const aliasSource = Array.isArray(knownNames)
    ? knownNames
    : (knownNames && typeof knownNames === 'object' ? Object.entries(knownNames) : []);
  for (const entry of aliasSource) {
    if (Array.isArray(entry)) {
      const [jid, alias] = entry;
      if (jid && alias) extraAliases.set(String(jid), String(alias));
    } else if (entry && typeof entry === 'object') {
      const alias = String(entry.alias ?? entry.name ?? '').trim();
      for (const id of [entry.jid, entry.id, ...(Array.isArray(entry.ids) ? entry.ids : [])]) {
        if (id && alias) extraAliases.set(String(id), alias);
      }
    }
  }
  const aliasArray = Array.isArray(userAliases)
    ? userAliases
    : (userAliases && typeof userAliases === 'object' ? Object.entries(userAliases) : []);
  for (const entry of aliasArray) {
    if (Array.isArray(entry)) {
      const [jid, alias] = entry;
      if (jid && alias) extraAliases.set(String(jid), String(alias));
    } else if (entry && typeof entry === 'object') {
      const alias = String(entry.alias ?? entry.name ?? '').trim();
      for (const id of [entry.jid, entry.id, ...(Array.isArray(entry.ids) ? entry.ids : [])]) {
        if (id && alias) extraAliases.set(String(id), alias);
      }
    }
  }
  if (extraAliases.size) {
    for (const member of members) {
      if (member.alias) continue;
      const ids = [member.jid, member.id, ...(member.ids ?? [])].filter(Boolean).map(String);
      const alias = ids.map((id) => extraAliases.get(id)).find(Boolean);
      if (alias) member.alias = alias;
    }
  }
  const knownNameLines = [];
  const seenKnown = new Set();
  for (const member of members) {
    const alias = String(member.alias ?? '').trim();
    if (!alias) continue;
    const base = String(member.originalName ?? member.name ?? '').trim();
    const raw = removeNumericMentions(base).replace(/[[\]\n]/g, ' ').trim();
    const key = `${memberKey(member)}|${alias}`;
    if (seenKnown.has(key)) continue;
    seenKnown.add(key);
    const shown = raw && raw !== alias && !/^\d+$/.test(raw)
      ? `no whatsapp aparece como "${raw}"`
      : 'nome aprendido na conversa';
    knownNameLines.push(`- ${alias} (${shown}; id: ${memberKey(member)})`);
  }
  if (members.length) {
    const list = members
      .map((member, i) => {
        const alias = String(member.alias ?? '').trim();
        const base = String(member.originalName ?? member.name ?? '').trim();
        const raw = removeNumericMentions(base).replace(/[[\]\n]/g, ' ').trim();
        const details = [];
        if (alias && raw && raw !== alias && !/^\d+$/.test(raw)) {
          details.push(`no whatsapp: "${raw}"`);
        }
        const key = memberKey(member);
        if (key) details.push(`id: ${key}`);
        return `[[${i + 1}]] ${memberName(member)}${member.isOwner ? ' (seu criador)' : ''}`
          + (details.length ? ` (${details.join(' · ')})` : '');
      })
      .join('\n');
    systemInstruction +=
      `\n[membros reais deste grupo]\n${list}\n[fim]\n` +
      'use sempre o id/jid (nunca o nome) para diferenciar membros, principalmente quando duas pessoas têm o mesmo nome ou símbolo; ' +
      'chame cada pessoa pelo nome/apelido correto da lista em vez de usar o nome esquisito ou símbolo do whatsapp; ' +
      'nunca escreva ids na resposta. ' +
      'em qualquer pergunta sobre pessoas do grupo (sorteio, quem é mais provável, quem mais, elogio, zoeira, desafio), ' +
      'se fizer sentido marcar alguém, escolha o membro certo da lista e marque escrevendo só a etiqueta dele, como [[1]], no meio da frase. ' +
      'não marque ninguém aleatoriamente: se a mensagem atual estiver respondendo/citando alguém ou o contexto já apontar para uma pessoa, ' +
      'respeite essa pessoa e não puxe outra do nada. ' +
      'só marque ou elogie seu criador quando o contexto realmente pedir; nunca faça isso automaticamente. ' +
      'se a pergunta não for sobre pessoas e não fizer sentido marcar ninguém, não marque ninguém. ' +
      'nunca invente nomes.';
    systemInstruction +=
      ' se a mensagem pedir para sortear/escolher alguém do grupo, você deve escolher um membro real e usar a etiqueta dele.';
    const chosenIndex = members.findIndex((member) => member.jid === chosenMember?.jid);
    if (chosenIndex >= 0) {
      systemInstruction +=
        ` nesta mensagem a pessoa escolhida é [[${chosenIndex + 1}]]: responda sobre ela e use essa etiqueta.`;
    }
  }
  if (knownNameLines.length) {
    systemInstruction +=
      `\n[nomes conhecidos aprendidos na conversa]\n${knownNameLines.join('\n')}\n[fim]\n` +
      'chame cada pessoa pelo nome/apelido correto acima em vez de usar o nome esquisito ou símbolo do whatsapp.';
  }
  systemInstruction += ' responda somente à mensagem atual; o contexto é só referência, não responda perguntas antigas dele.';
  const currentText = removeNumericMentions(text);
  systemInstruction +=
    ` o prefixo dos comandos neste chat é "${prefix}" (se perguntarem o prefixo, responda exatamente esse). ` +
    `os jogos e ações só começam quando a pessoa envia o comando: se ela pedir ou disser que quer jogar, ` +
    `responda com o comando exato, incluindo o prefixo. ` +
    `NUNCA invente comandos: só existe e só pode ser citado o que estiver na lista real de comandos abaixo. ` +
    `nunca junte dois comandos nem crie nomes parecidos; se pedirem um comando que não existe, ` +
    `diga honestamente que ele não existe e indique apenas comandos reais da lista. ` +
    `não sugira ${prefix}ajuda em conversa comum, só se perguntarem como você funciona ou quais comandos existem. ` +
    `os comandos devem ser escritos exatamente como abaixo, mesmo que tenham pontuação.`;
  if (botKnowledge) {
    systemInstruction += `\n[lista real de comandos e como o bot funciona]\n${botKnowledge}\n[fim]`;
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
  const historyLimit = resolveAiHistoryLimit();
  const contextMessages = historyLimit > 0 && Array.isArray(history)
    ? history.slice(-historyLimit)
    : [];
  const prompt = formatAiPrompt({
    text: currentText,
    sender,
    quotedText,
    quotedSender,
    mentions,
    history: contextMessages,
    historyLimit,
  });
  const groqLimit = maxGroqModels === null || maxGroqModels === undefined
    ? (preferDeepSeek ? null : FREE_GROQ_MODEL_COUNT)
    : maxGroqModels;
  const cascade = resolveProviderCascade({ preferDeepSeek, maxGroqModels: groqLimit });
  // Modelos em cooldown temporário (após 429/timeout) são pulados até expirar.
  const candidates = cascade.filter(
    ({ provider, model }) => !isModelInCooldown(provider, model, now),
  );
  if (cascade.length && !candidates.length) {
    log.info('[IA] todos os modelos estão em cooldown temporário; aguardando expirar.');
    return null;
  }
  let attempted = false;
  for (const { provider, model } of candidates) {
    if (!hasProviderCredentials(provider)) {
      if (!attempted) log.warn(`[IA] chave de ${provider} ausente; tentando próximo provedor.`);
      continue;
    }
    attempted = true;
    const result = await generateWithProvider(
      provider,
      model,
      prompt,
      systemInstruction,
      prefix,
      numbers,
    );
    if (result.reply) {
      clearModelCooldown(provider, model);
      recordResponse();
      const totalTime = Date.now() - totalStart;
      log.info(`[IA] resposta gerada em ${totalTime}ms (${provider}/${model})`);
      if (typeof onUsage === 'function') {
        const tokensIn = Math.max(0, Number(result.usage?.tokensIn) || 0);
        const tokensOut = Math.max(0, Number(result.usage?.tokensOut) || 0);
        const costBrl = provider === 'deepseek'
          ? estimateDeepSeekCostBrl(tokensIn, tokensOut)
          : 0;
        try {
          onUsage({
            provider,
            model,
            tokensIn,
            tokensOut,
            costBrl,
            fallback: Boolean(
              fallbackFromDeepSeek
              || (provider === 'groq' && (preferDeepSeek || hasProviderCredentials('adaption'))),
            ),
          });
        } catch (error) {
          log.warn(`[IA] falha ao registrar uso de IA: ${error?.message ?? error}`);
        }
      }
      return result.reply;
    }
    log.warn(`[IA:${provider}] modelo ${model} falhou (${result.failure}).`);
    if (isModelCooldownFailure(result)) {
      const cooldownUntil = markModelCooldown(provider, model);
      log.info(`[IA:${provider}] modelo ${model} em cooldown temporário.`);
      const rateLimit = result.status === 429 || result.failureKind === 'rate_limit';
      if (rateLimit && typeof onModelCooldown === 'function') {
        try {
          onModelCooldown({
            provider,
            model,
            status: result.status ?? 429,
            failure: result.failure ?? 'HTTP 429',
            cooldownUntil,
          });
        } catch (error) {
          log.warn(`[IA] falha ao notificar cooldown de ${model}: ${error?.message ?? error}`);
        }
      }
    }
  }
  if (!attempted) log.warn('[IA] nenhuma chave de IA configurada (ADAPTION_API_KEY/GROQ_API_KEY/DEEPSEEK_API_KEY).');
  const totalTime = Date.now() - totalStart;
  log.warn(`[IA] processamento total levou ${totalTime}ms; nenhum modelo conseguiu responder.`);
  return null;
}
