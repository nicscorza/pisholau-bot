import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_AI_TYPO_CHANCE,
  QWERTY_NEIGHBORS,
  maybeApplyTypo,
  resolveTypoChance,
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
