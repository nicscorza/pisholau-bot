import test from 'node:test';
import assert from 'node:assert/strict';
import { getLevelProgress, getLevelTitle } from '../src/core/utils.js';
import { normalizeText, classifyGuess, levenshtein, buildMask, slugifyAnswer } from '../src/games/gartic/utils.js';

test('getLevelProgress calcula nível, XP parcial, percentual e barra de dez blocos', () => {
  assert.deepEqual(getLevelProgress(0), {
    level: 1,
    currentLevelXp: 0,
    nextLevelXp: 100,
    progressPercent: 0,
    progressBar: '▱▱▱▱▱▱▱▱▱▱',
  });
  assert.deepEqual(getLevelProgress(20), {
    level: 1,
    currentLevelXp: 20,
    nextLevelXp: 100,
    progressPercent: 20,
    progressBar: '▰▰▱▱▱▱▱▱▱▱',
  });
  assert.equal(getLevelProgress(100).level, 2);
  assert.equal(getLevelProgress(100).nextLevelXp, 500);
  assert.equal(getLevelProgress(599).currentLevelXp, 499);
  assert.equal(getLevelProgress(600).level, 3);
  assert.equal(getLevelProgress(600).nextLevelXp, 1000);
  assert.equal(getLevelProgress(1600).level, 4);
  assert.equal(getLevelProgress(1600).nextLevelXp, 1500);
  assert.throws(() => getLevelProgress(-1), RangeError);
});

test('getLevelTitle cobre as faixas de nível', () => {
  assert.equal(getLevelTitle(2), 'Novato');
  assert.equal(getLevelTitle(3), 'Curioso');
  assert.equal(getLevelTitle(6), 'Veterano');
  assert.equal(getLevelTitle(10), 'Viciado');
  assert.equal(getLevelTitle(15), 'Lenda do Pisholau');
});

test('normalizeText: minúsculas, acentos, cedilha, espaços e pontuação', () => {
  assert.equal(normalizeText('  GELADEIRA  '), 'geladeira');
  assert.equal(normalizeText('Coração'), 'coracao');
  assert.equal(normalizeText('Avião!!'), 'aviao');
  assert.equal(normalizeText('Guarda-Chuva'), 'guarda chuva');
  assert.equal(normalizeText('ÓCULOS'), 'oculos');
});

test('slugifyAnswer gera nome de arquivo sem acentos nem caracteres especiais', () => {
  assert.equal(slugifyAnswer('Âncora'), 'ancora');
  assert.equal(slugifyAnswer(' Balão de Ar Quente! '), 'balao-de-ar-quente');
  assert.equal(slugifyAnswer('Cavalo-marinho'), 'cavalo-marinho');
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
