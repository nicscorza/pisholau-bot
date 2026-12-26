import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createScheduledMessageScheduler,
  parseScheduledTimestamp,
} from '../src/services/scheduledMessages.js';

test('interpreta data/hora de São Paulo e sendAt ISO', () => {
  assert.equal(
    parseScheduledTimestamp({ data: '2026-12-25', hora: '09:00' }),
    Date.parse('2026-12-25T12:00:00Z'),
  );
  assert.equal(
    parseScheduledTimestamp({ sendAt: '2026-12-25T09:00:00' }),
    Date.parse('2026-12-25T12:00:00Z'),
  );
  assert.equal(
    parseScheduledTimestamp({ sendAt: '2026-12-25T09:00:00-03:00' }),
    Date.parse('2026-12-25T12:00:00Z'),
  );
});

test('mensagens programadas enviam uma vez com/sem imagem, respeitam bot desativado e persistem enviada', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pisholau-scheduled-'));
  const messagesPath = path.join(directory, 'mensagens.json');
  await writeFile(messagesPath, JSON.stringify([
    {
      id: 'texto-devido',
      data: '2026-12-25',
      hora: '09:00',
      texto: 'mensagem de texto',
      enviada: false,
    },
    {
      id: 'imagem-devida',
      sendAt: '2026-12-25T08:30:00-03:00',
      texto: 'mensagem com imagem',
      imagem: 'assets/exemplo.png',
      enviada: false,
    },
    {
      id: 'futura',
      sendAt: '2026-12-25T12:00:00-03:00',
      texto: 'ainda não',
      enviada: false,
    },
    {
      id: 'ja-enviada',
      data: '2026-12-25',
      hora: '08:00',
      texto: 'não repetir',
      enviada: true,
    },
  ], null, 2));

  const current = new Date('2026-12-25T12:00:00Z');
  const sentText = [];
  const sentImage = [];
  const createScheduler = () => createScheduledMessageScheduler({
    messagesPath,
    now: () => current,
    getActiveGroups: async () => ['ativo@g.us', 'desligado@g.us', 'outro@g.us'],
    shouldSendToGroup: (jid) => jid !== 'desligado@g.us',
    sendText: async (jid, text) => (sentText.push({ jid, text }), true),
    sendImage: async (jid, imagePath, caption) => {
      sentImage.push({ jid, imagePath, caption });
      return true;
    },
  });

  try {
    const scheduler = createScheduler();
    assert.equal(await scheduler.processDue(), 2);
    assert.deepEqual(sentText, [
      { jid: 'ativo@g.us', text: 'mensagem de texto' },
      { jid: 'outro@g.us', text: 'mensagem de texto' },
    ]);
    assert.deepEqual(sentImage, [
      {
        jid: 'ativo@g.us',
        imagePath: path.resolve('assets/exemplo.png'),
        caption: 'mensagem com imagem',
      },
      {
        jid: 'outro@g.us',
        imagePath: path.resolve('assets/exemplo.png'),
        caption: 'mensagem com imagem',
      },
    ]);
    const saved = JSON.parse(await readFile(messagesPath, 'utf8'));
    assert.equal(saved.find((item) => item.id === 'texto-devido').enviada, true);
    assert.equal(saved.find((item) => item.id === 'imagem-devida').enviada, true);
    assert.ok(saved.find((item) => item.id === 'texto-devido').enviadaEm);
    assert.equal(saved.find((item) => item.id === 'futura').enviada, false);

    // Reinício: não reenvia o que já foi marcado como enviado.
    const restarted = createScheduler();
    assert.equal(await restarted.processDue(), 0);
    assert.equal(sentText.length, 2);
    assert.equal(sentImage.length, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
