import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/db/database.js';
import { GameManager } from '../src/core/gameManager.js';
import { createRouter } from '../src/core/router.js';

const GROUP = 'id-test@g.us';
const SENDER = '5511999999999@s.whatsapp.net';
const MENTIONED = '5521888888888@s.whatsapp.net';
const REPLIED = '5531777777777@s.whatsapp.net';

function createHarness() {
  const db = createDatabase(':memory:');
  const sent = [];
  const router = createRouter({ games: [], gameManager: new GameManager(), db, cooldownMs: 0 });

  async function send({ mentionedJids = [], repliedJid, senderJid = SENDER } = {}) {
    await router.handle({
      transport: { sendText: async (_jid, message) => sent.push(message) },
      groupJid: GROUP,
      senderJid,
      mentionedJids,
      repliedJid,
      text: '!id',
      isGroup: true,
    });
  }

  return { db, sent, send };
}

test('id exibe o ID do chat e do remetente quando não há menção nem resposta', async () => {
  const { db, sent, send } = createHarness();
  try {
    await send();
    assert.equal(sent[0], `🆔 ID do chat: \`${GROUP}\`\n👤 ID do usuário: \`${SENDER}\``);
  } finally {
    db.close();
  }
});

test('id exibe o JID da pessoa mencionada', async () => {
  const { db, sent, send } = createHarness();
  try {
    await send({ mentionedJids: [MENTIONED] });
    assert.equal(sent[0], `🆔 ID do chat: \`${GROUP}\`\n👤 ID do usuário: \`${MENTIONED}\``);
  } finally {
    db.close();
  }
});

test('id exibe o JID da pessoa respondida quando não há menção', async () => {
  const { db, sent, send } = createHarness();
  try {
    await send({ repliedJid: REPLIED });
    assert.equal(sent[0], `🆔 ID do chat: \`${GROUP}\`\n👤 ID do usuário: \`${REPLIED}\``);
  } finally {
    db.close();
  }
});
