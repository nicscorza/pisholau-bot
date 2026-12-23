import test from 'node:test';
import assert from 'node:assert/strict';
import {
  claimPrivateIntroduction,
  completePrivateIntroduction,
  getRecentChatMessages,
  releasePrivateIntroduction,
  rememberChatMessage,
} from '../src/services/aiContext.js';
import { createWhatsAppTransport } from '../src/core/connection.js';

test('histórico mantém no máximo dez mensagens em ordem cronológica', () => {
  const group = 'ai-context-limit@g.us';
  for (let index = 1; index <= 12; index++) {
    rememberChatMessage(group, `Pessoa ${index}`, `mensagem ${index}`);
  }

  assert.deepEqual(
    getRecentChatMessages(group),
    Array.from({ length: 10 }, (_, index) => ({
      sender: `Pessoa ${index + 3}`,
      text: `mensagem ${index + 3}`,
    })),
  );
});

test('histórico ignora texto vazio, comandos e duplicatas consecutivas', () => {
  const group = 'ai-context-filter@g.us';
  rememberChatMessage(group, 'Ana', '  Oi  ');
  rememberChatMessage(group, 'Ana', 'Oi');
  rememberChatMessage(group, 'Ana', '!ajuda');
  rememberChatMessage(group, 'Ana', '   ');
  rememberChatMessage('private@s.whatsapp.net', 'Ana', 'privado');

  assert.deepEqual(getRecentChatMessages(group), [{ sender: 'Ana', text: 'Oi' }]);
  assert.deepEqual(getRecentChatMessages('private@s.whatsapp.net'), [
    { sender: 'Ana', text: 'privado' },
  ]);
});

test('apresentação no PV só pode ser reclamada uma vez e pode ser liberada se o envio falhar', () => {
  const user = 'introduction-test@s.whatsapp.net';
  assert.equal(claimPrivateIntroduction(user), true);
  assert.equal(claimPrivateIntroduction(user), false);
  assert.equal(releasePrivateIntroduction(user), true);
  assert.equal(claimPrivateIntroduction(user), true);
  assert.equal(completePrivateIntroduction(user), true);
  assert.equal(claimPrivateIntroduction(user), false);
});

test('transporte registra mensagens de texto do Pisholau no histórico do grupo', async () => {
  const group = 'ai-context-bot@g.us';
  const transport = createWhatsAppTransport(() => ({
    async sendMessage() {
      return { key: { id: 'bot-message', fromMe: true }, message: { conversation: 'Resposta do bot' } };
    },
  }));

  assert.equal(await transport.sendText(group, 'Resposta do bot'), true);
  assert.deepEqual(getRecentChatMessages(group), [
    { sender: 'Pisholau', text: 'Resposta do bot' },
  ]);
});
