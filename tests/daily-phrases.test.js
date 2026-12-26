import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

test('frases diárias usam fuso de São Paulo, ciclam por grupo e não duplicam ao reiniciar', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pisholau-daily-groups-'));
  const phrasesPath = path.join(directory, 'frases.json');
  const statePath = path.join(directory, 'state.json');
  await writeFile(phrasesPath, JSON.stringify(['frase a', 'frase b', 'frase c']));
  // 01:00 UTC de 24/12 ainda é 22:00 de 23/12 em São Paulo.
  let currentDate = new Date('2026-12-24T01:00:00Z');
  const sent = [];
  let randomValue = 0;
  const createScheduler = () => createDailyPhraseScheduler({
    phrasesPath,
    statePath,
    now: () => currentDate,
    random: () => randomValue,
    getActiveGroups: async () => ['grupo-1@g.us', 'grupo-2@g.us'],
    sendText: async (jid, phrase) => (sent.push({ date: currentDate.toISOString(), jid, phrase }), true),
  });

  try {
    await createScheduler().sendToday();
    assert.equal(sent.length, 2);
    // Reinício no mesmo dia não reenvia.
    await createScheduler().sendToday();
    assert.equal(sent.length, 2);
    const state = JSON.parse(await readFile(statePath, 'utf8'));
    assert.equal(state.date, '2026-12-23');
    assert.equal(state.groups['grupo-1@g.us'].lastSentDate, '2026-12-23');
    assert.equal(state.groups['grupo-2@g.us'].lastSentDate, '2026-12-23');

    // Cada grupo percorre as três frases antes de repetir, mesmo com sorteios diferentes.
    for (const randomPerDay of [0.9, 0.4, 0.7]) {
      currentDate = new Date(currentDate.getTime() + 24 * 60 * 60 * 1_000);
      randomValue = randomPerDay;
      await createScheduler().sendToday();
      assert.equal(sent.filter((entry) => entry.date === currentDate.toISOString()).length, 2);
    }
    for (const jid of ['grupo-1@g.us', 'grupo-2@g.us']) {
      const groupPhrases = sent
        .filter((entry) => entry.jid === jid)
        .map((entry) => entry.phrase);
      assert.equal(groupPhrases.length, 4);
      assert.equal(new Set(groupPhrases.slice(0, 3)).size, 3);
      assert.ok(['frase a', 'frase b', 'frase c'].includes(groupPhrases[3]));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
