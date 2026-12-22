import test from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../src/core/router.js';
import { GameManager } from '../src/core/gameManager.js';
import { createDatabase } from '../src/db/database.js';

const GROUP = 'ai-router-test@g.us';
const SENDER = '5511999999999@s.whatsapp.net';
const SENDER_2 = '5511999999998@s.whatsapp.net';
const SENDER_3 = '5511999999997@s.whatsapp.net';

test('router envia menção/reply com contexto citado sem bloquear e ignora comandos e jogos ativos', async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key';
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const sent = [];
  let requestBody;
  let fetchCalls = 0;
  const quotedMessage = { key: { id: 'quoted-message' }, message: { conversation: 'E você?' } };
  globalThis.fetch = async (_url, options) => {
    fetchCalls++;
    requestBody = JSON.parse(options.body);
    return {
      ok: true,
      async json() {
        return { candidates: [{ content: { parts: [{ text: 'Tudo certo!' }] } }] };
      },
    };
  };
  const router = createRouter({ games: [], gameManager, db, cooldownMs: 0 });
  const baseContext = {
    transport: {
      sendText: async (_jid, text, _mentions, quoted) => sent.push({ text, quoted }),
    },
    groupJid: GROUP,
    senderJid: SENDER,
    msg: quotedMessage,
    text: 'E você?',
    isGroup: true,
  };

  try {
    await router.handle({
      ...baseContext,
      isReplyToBot: true,
      quotedText: 'Como você está?',
    });
    await new Promise(setImmediate);
    assert.equal(requestBody.contents[0].parts[0].text, 'Mensagem citada: Como você está?\nMensagem atual: E você?');
    assert.deepEqual(sent, [{ text: 'Tudo certo!', quoted: quotedMessage }]);

    await router.handle({ ...baseContext, text: '!ajuda', isBotMentioned: true, senderJid: SENDER_2 });
    assert.equal(fetchCalls, 1);
    await router.handle({ ...baseContext, isBotMentioned: true, senderJid: SENDER_2 });
    await new Promise(setImmediate);
    assert.equal(fetchCalls, 2);
    gameManager.create(GROUP, 'termo');
    await router.handle({ ...baseContext, isBotMentioned: true, senderJid: SENDER_3 });
    assert.equal(fetchCalls, 2);
  } finally {
    gameManager.endAll();
    db.close();
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalApiKey;
  }
});
