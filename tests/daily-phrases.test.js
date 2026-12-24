import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDailyPhraseScheduler } from '../src/services/dailyPhrases.js';

test('frases diárias rodam sem repetição, são persistidas por grupo e reiniciam o ciclo', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pisholau-daily-phrases-'));
  const phrasesPath = path.join(directory, 'frases.json');
  const statePath = path.join(directory, 'state.json');
  await writeFile(phrasesPath, JSON.stringify(['frase 1', 'frase 2', 'frase 3']));
  let currentDate = new Date('2026-12-23T10:00:00');
  const sent = [];
  const createScheduler = () => createDailyPhraseScheduler({
    phrasesPath,
    statePath,
    now: () => currentDate,
    random: () => 0,
    getActiveGroups: async () => ['grupo-1@g.us', 'grupo-2@g.us'],
    sendText: async (jid, phrase) => (sent.push({ jid, phrase }), true),
  });

  try {
    await createScheduler().sendToday();
    await createScheduler().sendToday();
    assert.deepEqual(sent, [
      { jid: 'grupo-1@g.us', phrase: 'frase 1' },
      { jid: 'grupo-2@g.us', phrase: 'frase 1' },
    ]);

    currentDate = new Date('2026-12-24T10:00:00');
    await createScheduler().sendToday();
    currentDate = new Date('2026-12-25T10:00:00');
    await createScheduler().sendToday();
    currentDate = new Date('2026-12-26T10:00:00');
    await createScheduler().sendToday();

    assert.deepEqual(
      [...new Set(sent.map(({ phrase }) => phrase))],
      ['frase 1', 'frase 2', 'frase 3'],
    );
    assert.equal(sent.length, 8);
    assert.equal(sent.at(-1).phrase, 'frase 1');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('arquivo de frases vazio não envia mensagens', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pisholau-empty-phrases-'));
  const phrasesPath = path.join(directory, 'frases.json');
  let sends = 0;
  await writeFile(phrasesPath, '[]');
  const scheduler = createDailyPhraseScheduler({
    phrasesPath,
    statePath: path.join(directory, 'state.json'),
    getActiveGroups: async () => ['grupo@g.us'],
    sendText: async () => (sends++, true),
  });
  try {
    await scheduler.sendToday();
    assert.equal(sends, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
