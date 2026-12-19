import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeText, classifyGuess, levenshtein, buildMask } from '../src/games/gartic/utils.js';

test('normalizeText: minúsculas, acentos, cedilha, espaços e pontuação', () => {
  assert.equal(normalizeText('  GELADEIRA  '), 'geladeira');
  assert.equal(normalizeText('Coração'), 'coracao');
  assert.equal(normalizeText('Avião!!'), 'aviao');
  assert.equal(normalizeText('Guarda-Chuva'), 'guarda chuva');
  assert.equal(normalizeText('ÓCULOS'), 'oculos');
});

test('classifyGuess: acerto exato (com variações de acento/caixa/espaço)', () => {
  assert.equal(classifyGuess('GELADEIRA', 'geladeira'), 'correct');
  assert.equal(classifyGuess(' aviao ', 'avião'), 'correct');
  assert.equal(classifyGuess('guardachuva', 'guarda-chuva'), 'correct');
});

test('classifyGuess: perto (Levenshtein) e longe', () => {
  assert.equal(classifyGuess('geladera', 'geladeira'), 'close');
  assert.equal(classifyGuess('geledeira', 'geladeira'), 'close');
  assert.equal(classifyGuess('pizzaa', 'pizza'), 'close');
  assert.equal(classifyGuess('cadeira', 'geladeira'), 'none');
});

test('classifyGuess: sem sinônimos e sem aceitar frases', () => {
  assert.equal(classifyGuess('refrigerador', 'geladeira'), 'none');
  assert.equal(classifyGuess('acho que é geladeira', 'geladeira'), 'none');
});

test('levenshtein básico', () => {
  assert.equal(levenshtein('gato', 'pato'), 1);
  assert.equal(levenshtein('', 'abc'), 3);
});

test('buildMask', () => {
  assert.equal(buildMask('gato'), '_ _ _ _');
  assert.equal(buildMask('gato', new Set([0])), 'G _ _ _');
  assert.equal(buildMask('guarda-chuva'), '_ _ _ _ _ _ - _ _ _ _ _');
  assert.equal(buildMask('pão de queijo'), '_ _ _   _ _   _ _ _ _ _ _');
});
