import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createMessageRetryCounterCache,
  createSentMessageStore,
  createWhatsAppTransport,
  resolveGroupPrefix,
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
  const sound = Buffer.from('audio');
  let sentMessage;
  const transport = createWhatsAppTransport(() => ({
    async sendMessage(_jid, message) {
      sentMessage = message;
    },
  }));

  assert.equal(await transport.sendSticker('group', sticker, sound), true);
  assert.deepEqual(sentMessage, { sticker, sound });
});

test('transporte retorna a chave enviada e edita a mensagem', async () => {
  const key = { id: 'ping-message', fromMe: true };
  const sentMessages = [];
  const transport = createWhatsAppTransport(() => ({
    async sendMessage(_jid, message) {
      sentMessages.push(message);
      return { key };
    },
  }));

  assert.equal(await transport.sendTextAndGetKey('group', '🏓 Calculando ping...'), key);
  assert.equal(await transport.editText('group', key, '🏓 Pong!'), true);
  assert.deepEqual(sentMessages, [
    { text: '🏓 Calculando ping...' },
    { text: '🏓 Pong!', edit: key },
  ]);
});

test('transporte retorna a chave da imagem sem alterar o contrato booleano existente', async () => {
  const key = { id: 'gartic-image', fromMe: true };
  const transport = createWhatsAppTransport(() => ({
    async sendMessage() {
      return { key };
    },
  }));

  assert.equal(await transport.sendImage('group', Buffer.from('image'), 'caption'), true);
  assert.equal(await transport.sendImageAndGetKey('group', Buffer.from('image'), 'caption'), key);
});

test('cache de mensagens só devolve conteúdo quando fromMe corresponde à chave', () => {
  const store = createSentMessageStore();
  const message = { text: 'sent' };
  store.remember({ key: { id: 'id', fromMe: true }, message });

  assert.equal(store.get({ id: 'id', fromMe: true }), message);
  assert.equal(store.get({ id: 'id', fromMe: false }), undefined);
});

test('transporte espera o evento de reconexão antes de repetir erro Connection Closed', async () => {
  let connected = true;
  let attempts = 0;
  let waitCalls = 0;
  let resolveConnection;
  const transport = createWhatsAppTransport(
    () => ({
      async sendMessage() {
        attempts++;
        if (attempts === 1) {
          connected = false;
          const error = new Error('Connection Closed');
          error.code = 1006;
          error.output = { statusCode: 428 };
          throw error;
        }
        assert.equal(connected, true);
      },
    }),
    () => connected,
    null,
    (timeoutMs) => {
      waitCalls++;
      assert.ok(timeoutMs > 0 && timeoutMs <= 20_000);
      return new Promise((resolve) => {
        resolveConnection = () => {
          connected = true;
          resolve(true);
        };
      });
    },
  );

  const sending = transport.sendText('group', 'hello');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 1);
  assert.equal(waitCalls, 1);
  resolveConnection();
  assert.equal(await sending, true);
  assert.equal(attempts, 2);
});

test('transporte não repete envio se a reconexão não acontecer no prazo', async () => {
  let attempts = 0;
  const transport = createWhatsAppTransport(
    () => ({
      async sendMessage() {
        attempts++;
        const error = new Error('Connection Closed');
        error.output = { statusCode: 408 };
        throw error;
      },
    }),
    () => false,
    null,
    async () => false,
  );

  assert.equal(await transport.sendText('group', 'hello'), false);
  assert.equal(attempts, 1);
});


test('prefixo de boas-vindas usa o do grupo e cai para ! quando não configurado', () => {
  assert.equal(resolveGroupPrefix(() => null, 'novo@g.us'), '!');
  assert.equal(resolveGroupPrefix(() => '', 'novo@g.us'), '!');
  assert.equal(resolveGroupPrefix(() => '/', 'antigo@g.us'), '/');
  assert.equal(resolveGroupPrefix(() => '?', 'outro@g.us'), '?');
  assert.equal(resolveGroupPrefix(() => { throw new Error('db off'); }, 'novo@g.us'), '!');
  assert.equal(resolveGroupPrefix(null, 'novo@g.us'), '!');
});
