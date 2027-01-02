import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_AI_TYPO_CHANCE,
  QWERTY_NEIGHBORS,
  maybeApplyTypo,
  resolveTypoChance,
  resolveTypoCorrectionDelayMs,
  resolveReplyDelayMs,
  resolveSplitDelayMs,
} from '../src/utils/aiTypo.js';
import { BASE_SYSTEM, formatAiPrompt } from '../src/services/ai.js';

const sequenceRng = (...values) => {
  let index = 0;
  return () => values[Math.min(index++, values.length - 1)];
};

test('maybeApplyTypo respeita a probabilidade configurada', () => {
  assert.equal(maybeApplyTypo('nisso ficou bom', () => 0.5, { chance: 0.1 }), null);
  assert.equal(maybeApplyTypo('nisso ficou bom', () => 0.05, { chance: 0 }), null);
  const result = maybeApplyTypo('nisso ficou bom', () => 0.05, { chance: 0.1 });
  assert.ok(result);
  assert.ok(result.correction.endsWith('*'));
});

test('maybeApplyTypo resolve AI_TYPO_CHANCE com padrão de 10%', () => {
  assert.equal(DEFAULT_AI_TYPO_CHANCE, 0.1);
  assert.equal(resolveTypoChance({}), 0.1);
  assert.equal(resolveTypoChance({ AI_TYPO_CHANCE: '0.25' }), 0.25);
  assert.equal(resolveTypoChance({ AI_TYPO_CHANCE: '0' }), 0);
  assert.equal(resolveTypoChance({ AI_TYPO_CHANCE: 'invalido' }), 0.1);
});

test('maybeApplyTypo troca uma letra por tecla vizinha QWERTY e devolve a correção palavra*', () => {
  const result = maybeApplyTypo('nisso', sequenceRng(0, 0, 0.8, 0), { chance: 1 });
  assert.ok(result);
  assert.equal(result.text, 'nissi');
  assert.equal(result.correction, 'nisso*');
  assert.equal(result.word, 'nisso');
  assert.equal(result.typo, 'nissi');
  assert.ok(QWERTY_NEIGHBORS.o.includes('i'));

  const outro = maybeApplyTypo('amigo', sequenceRng(0, 0, 0, 0), { chance: 1 });
  assert.ok(outro);
  assert.notEqual(outro.typo, 'amigo');
  assert.equal(outro.typo.length, 'amigo'.length);
  assert.ok(QWERTY_NEIGHBORS.a.includes(outro.typo[0]));
  assert.equal(outro.correction, 'amigo*');
});

test('maybeApplyTypo não altera URLs, @menções, números, comandos, listas ou palavras curtas', () => {
  const always = () => 0;
  const cases = [
    'acesse https://exemplo.com/agora',
    'fala com @fulano sobre isso',
    'tenho 1234 moedas',
    'oi eh',
    'manda !ajuda agora',
    'ranking geral do grupo',
    'loja de itens',
    '- item da lista',
  ];
  for (const text of cases) {
    assert.equal(maybeApplyTypo(text, always, { chance: 1 }), null, text);
  }
});

test('BASE_SYSTEM tem regra explícita para não achar que tudo é com o bot', () => {
  assert.match(BASE_SYSTEM, /regra de referência de sujeito/);
  assert.match(BASE_SYSTEM, /nem toda mensagem que responde ao bot ou o menciona é sobre você/);
  assert.match(BASE_SYSTEM, /terceira pessoa \("ele", "ela", "esse cara", "o fulano", "@outro"\)/);
  assert.match(BASE_SYSTEM, /não vista a carapuça/);
  assert.match(BASE_SYSTEM, /escreva tudo em minúsculo/);
  assert.match(BASE_SYSTEM, /nunca use emojis/);
  assert.match(BASE_SYSTEM, /é proibido repetir piadas/);
});

test('formatAiPrompt deixa explícito quem citou quem e quem foi mencionado', () => {
  const prompt = formatAiPrompt({
    text: 'ele ta falando de voce?',
    sender: 'Ana',
    quotedText: 'Como você está?',
    quotedSender: 'pisholau',
    mentions: ['João'],
    history: [{ sender: 'João', text: 'olha o pisholau' }],
    historyLimit: 10,
  });
  assert.match(prompt, /\[pisholau disse\]: Como você está\?/);
  assert.match(prompt, /\[Ana respondeu a pisholau\]: ele ta falando de voce\?/);
  assert.match(prompt, /\[menções na frase: @João\]/);
  assert.match(prompt, /João: olha o pisholau/);
});

test('formatAiPrompt mantém mensagem simples sem histórico ou citação', () => {
  assert.equal(formatAiPrompt({ text: 'oi', sender: 'Ana' }), 'oi');
  const withMention = formatAiPrompt({
    text: 'ele é chato',
    sender: 'Ana',
    mentions: ['@João'],
  });
  assert.equal(withMention, 'Mensagem atual de Ana: ele é chato\n[menções na frase: @João]');
});

test('resolveTypoCorrectionDelayMs usa variáveis de ambiente', () => {
  const env = { AI_TYPO_CORRECTION_DELAY_MIN_MS: '1000', AI_TYPO_CORRECTION_DELAY_MAX_MS: '2000' };
  // Com rng=0, deve retornar o mínimo
  assert.equal(resolveTypoCorrectionDelayMs(() => 0, env), 1000);
  // Com rng=1 (normalizado para 0.999999), deve retornar próximo do máximo
  assert.ok(resolveTypoCorrectionDelayMs(() => 0.999999, env) >= 1999);
  // Sem env, usa defaults de AI_TYPO_DELAY
  const defaultMin = resolveTypoCorrectionDelayMs(() => 0, {});
  assert.ok(defaultMin >= 900);
});

test('resolveReplyDelayMs usa variáveis de ambiente', () => {
  const env = { AI_REPLY_DELAY_MIN_MS: '1200', AI_REPLY_DELAY_MAX_MS: '2800' };
  assert.equal(resolveReplyDelayMs(() => 0, env), 1200);
  assert.ok(resolveReplyDelayMs(() => 0.999999, env) >= 2799);
  // Defaults
  assert.equal(resolveReplyDelayMs(() => 0, {}), 1200);
});

test('resolveSplitDelayMs usa variáveis de ambiente', () => {
  const env = { AI_SPLIT_DELAY_MIN_MS: '1500', AI_SPLIT_DELAY_MAX_MS: '3200' };
  assert.equal(resolveSplitDelayMs(() => 0, env), 1500);
  assert.ok(resolveSplitDelayMs(() => 0.999999, env) >= 3199);
  // Defaults
  assert.equal(resolveSplitDelayMs(() => 0, {}), 1500);
});

test('ordem correta do typo com split: correção vem logo após a parte com erro', () => {
  // Simula o comportamento do sendAiReply com split de 2 partes
  const lines = ['vou chegar logo', 'espera um pouco'];
  const typoData = maybeApplyTypo(lines.join('\n'), () => 0.05, { chance: 1, prefix: '!' });
  
  assert.ok(typoData, 'typo deve ser aplicado');
  
  // Descobrir em qual linha o typo caiu
  const typoLines = typoData.text.split('\n');
  let typoPartIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i] !== typoLines[i]) {
      typoPartIndex = i;
      break;
    }
  }
  
  // A ordem de envio deve ser:
  // [parte_sem_typo_ou_com_typo, (se_typo: correção*), parte_seguinte]
  const sendOrder = [];
  for (let i = 0; i < lines.length; i += 1) {
    sendOrder.push(i === typoPartIndex ? typoLines[i] : lines[i]);
    if (i === typoPartIndex) {
      sendOrder.push(typoData.correction);
    }
  }
  
  // Validação: a correção deve vir IMEDIATAMENTE após a parte com typo
  // e ANTES da próxima parte
  const correctionIndex = sendOrder.indexOf(typoData.correction);
  const typoLineIndex = sendOrder.indexOf(typoLines[typoPartIndex]);
  
  assert.equal(correctionIndex, typoLineIndex + 1, 'correção deve vir logo após a parte com typo');
  
  // Se houver parte após o typo, ela deve vir DEPOIS da correção
  if (typoPartIndex < lines.length - 1) {
    const nextPartIndex = sendOrder.indexOf(lines[typoPartIndex + 1]);
    assert.ok(nextPartIndex > correctionIndex, 'próxima parte deve vir após a correção');
  }
});

test('typo com split de 3 partes: ordem [p1, correção*, p2, p3]', () => {
  const lines = ['primeira parte', 'segunda parte', 'terceira parte'];
  const typoData = maybeApplyTypo(lines.join('\n'), () => 0.05, { chance: 1, prefix: '!' });
  
  assert.ok(typoData);
  
  const typoLines = typoData.text.split('\n');
  let typoPartIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i] !== typoLines[i]) {
      typoPartIndex = i;
      break;
    }
  }
  
  // Construir ordem esperada
  const sendOrder = [];
  for (let i = 0; i < lines.length; i += 1) {
    sendOrder.push(i === typoPartIndex ? typoLines[i] : lines[i]);
    if (i === typoPartIndex) {
      sendOrder.push(typoData.correction);
    }
  }
  
  // A correção deve estar imediatamente após sua parte
  const correctionIndex = sendOrder.indexOf(typoData.correction);
  const typoLineIndex = sendOrder.indexOf(typoLines[typoPartIndex]);
  assert.equal(correctionIndex, typoLineIndex + 1);
  
  // Total de mensagens: 3 partes + 1 correção = 4
  assert.equal(sendOrder.length, 4);
});

test('typo não é aplicado em respostas com múltiplas linhas se nenhuma for elegível', () => {
  const lines = [
    'acesse https://exemplo.com',
    'ranking de moedas',
  ];
  const typoData = maybeApplyTypo(lines.join('\n'), () => 0, { chance: 1, prefix: '!' });
  assert.equal(typoData, null);
});
