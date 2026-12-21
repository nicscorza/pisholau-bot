import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createMessageRetryCounterCache,
  createWhatsAppTransport,
} from '../src/core/connection.js';

test('cache de retries mantém contadores e permite limpar chaves', () => {
  const cache = createMessageRetryCounterCache();

  assert.equal(cache.get('message:participant'), undefined);
  assert.equal(cache.set('message:participant', 2), true);
  assert.equal(cache.get('message:participant'), 2);
  assert.equal(cache.del('message:participant'), 1);
  assert.equal(cache.get('message:participant'), undefined);
});

test('transporte repete uma vez erros temporários de texto, imagem e reação', async () => {
  const attempts = { text: 0, image: 0, reaction: 0 };
  const transport = createWhatsAppTransport(() => ({
    async sendMessage(_jid, message) {
      const kind = message.react ? 'reaction' : message.image ? 'image' : 'text';
      attempts[kind]++;
      if (attempts[kind] === 1) {
        const error = new Error('Timed Out');
        error.output = { statusCode: 408 };
        throw error;
      }
    },
  }));

  const results = await Promise.all([
    transport.sendText('group', 'hello'),
    transport.sendImage('group', Buffer.from('image'), 'caption'),
    transport.react('group', { id: 'message' }, '🔥'),
  ]);

  assert.deepEqual(results, [true, true, true]);
  assert.deepEqual(attempts, { text: 2, image: 2, reaction: 2 });
});

test('transporte absorve bad-request sem retry nem rejeição', async () => {
  const attempts = { text: 0, image: 0, reaction: 0 };
  const transport = createWhatsAppTransport(() => ({
    async sendMessage(_jid, message) {
      const kind = message.react ? 'reaction' : message.image ? 'image' : 'text';
      attempts[kind]++;
      const error = new Error('bad-request');
      error.output = { statusCode: 400 };
      throw error;
    },
  }));

  const results = await Promise.all([
    transport.sendText('group', 'hello'),
    transport.sendImage('group', Buffer.from('image'), 'caption'),
    transport.react('group', { id: 'message' }, '🔥'),
  ]);

  assert.deepEqual(results, [false, false, false]);
  assert.deepEqual(attempts, { text: 1, image: 1, reaction: 1 });
});

test('transporte envia figurinha como mídia sticker do Baileys', async () => {
  const sticker = Buffer.from('webp');
  let sentMessage;
  const transport = createWhatsAppTransport(() => ({
    async sendMessage(_jid, message) {
      sentMessage = message;
    },
  }));

  assert.equal(await transport.sendSticker('group', sticker), true);
  assert.deepEqual(sentMessage, { sticker });
});

test('transporte aguarda a reconexão em erros 428/1006 antes de repetir', async () => {
  let connected = true;
  let attempts = 0;
  const transport = createWhatsAppTransport(
    () => ({
      async sendMessage() {
        attempts++;
        if (attempts === 1) {
          connected = false;
          setTimeout(() => {
            connected = true;
          }, 50);
          const error = new Error('Connection Closed');
          error.code = 1006;
          error.output = { statusCode: 428 };
          throw error;
        }
        assert.equal(connected, true);
      },
    }),
    () => connected,
  );

  assert.equal(await transport.sendText('group', 'hello'), true);
  assert.equal(attempts, 2);
});
