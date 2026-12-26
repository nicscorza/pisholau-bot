import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/db/database.js';
import { getXpProgress } from '../src/utils/xpProgress.js';
import { createCardTextSanitizer } from '../src/utils/cardText.js';

test('formato XP_ATUAL/META e porcentagem da faixa', () => {
  const cases = [
    [0, 1, '0/100', 0], [5, 1, '5/100', 5], [99, 1, '99/100', 99],
    [100, 2, '100/500', 0], [251, 2, '251/500', 37], [499, 2, '499/500', 99],
    [500, 3, '500/1000', 0], [1000, 4, '1000/1500', 0],
  ];
  for (const [xp, level, label, percent] of cases) {
    const p = getXpProgress(xp);
    assert.deepEqual([p.level, p.label, p.percent], [level, label, percent], `xp=${xp}`);
  }
});

test('perfil e level up usam a mesma soma do ranking global', (t) => {
  const db = createDatabase(':memory:');
  t.after(() => db.close());
  const user = '5511999999999@s.whatsapp.net';
  db.addMessageXp('a@g.us', user, 'Ana', 60, 1_000);
  const result = db.addMessageXp('b@g.us', user, 'Ana', 45, 2_000);
  assert.equal(result.previousXp, 60);
  assert.equal(result.totalXp, 105);
  assert.equal(db.getProfile('a@g.us', user).xp, 105);
  assert.equal(db.getXpRankingGlobal(1)[0].xp, 105);
});

test('Sobre Mim não gera quadradinhos e preserva o texto normal', () => {
  const sanitize = createCardTextSanitizer('"DejaVu Sans", "Noto Color Emoji", sans-serif');
  const normal = 'Olá! ção ãé 123 😀\nsegunda linha';
  assert.equal(sanitize(normal), normal);
  assert.equal(sanitize('oi \u{50000} mundo \uE000'), 'oi mundo');
  assert.equal(sanitize('\u{50000}'), '');
});
