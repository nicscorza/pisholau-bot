import test from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../src/core/router.js';
import { GameManager } from '../src/core/gameManager.js';
import { createDatabase } from '../src/db/database.js';

const GROUP = 'moderation-test@g.us';
const ADMIN = 'admin@s.whatsapp.net';
const MEMBER = 'member@s.whatsapp.net';
const OTHER = 'other@s.whatsapp.net';

function createHarness({ botAdmin = true } = {}) {
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const sent = [];
  const actions = [];
  const participants = [ADMIN, MEMBER, OTHER];
  const transport = {
    async sendText(jid, text, mentions = []) {
      sent.push({ jid, text, mentions });
      return true;
    },
    async isBotAdmin() {
      return botAdmin;
    },
    async updateGroupParticipants(jid, jids, action) {
      actions.push({ type: 'participants', jid, jids, action });
    },
    async setGroupAnnouncement(jid, mode) {
      actions.push({ type: 'announcement', jid, mode });
    },
    async deleteMessage(jid, key) {
      actions.push({ type: 'delete', jid, key });
    },
    async getGroupMetadata() {
      return { participants: participants.map((id) => ({ id })) };
    },
  };
  const router = createRouter({ games: [], gameManager, db, cooldownMs: 0 });
  let id = 0;
  const send = (text, options = {}) => router.handle({
    transport,
    groupJid: GROUP,
    senderJid: ADMIN,
    senderName: 'Admin',
    text,
    key: { id: ++id },
    isGroup: true,
    isAdmin: async () => options.admin ?? true,
    ...options,
  });
  return { db, gameManager, sent, actions, send };
}

test('advertências persistem por grupo, removem no terceiro aviso e podem ser zeradas', async () => {
  const { db, gameManager, sent, actions, send } = createHarness();
  try {
    await send('!advertir @member spam', { mentionedJids: [MEMBER] });
    assert.match(sent.at(-1).text, /1\/3/);
    assert.match(sent.at(-1).text, /Motivo: spam/);

    await send('!advertir @member', { mentionedJids: [MEMBER] });
    assert.match(sent.at(-1).text, /2\/3/);
    await send('!advertir @member repetição', { mentionedJids: [MEMBER] });
    assert.match(sent.at(-1).text, /3\/3/);
    assert.equal(actions.at(-1).action, 'remove');
    assert.deepEqual(actions.at(-1).jids, [MEMBER]);
    assert.equal(db.getWarningCount(GROUP, MEMBER), 3);
    assert.equal(db.getWarningCount(`${GROUP}-other`, MEMBER), 0);

    await send('!limparadv @member', { mentionedJids: [MEMBER] });
    assert.equal(db.getWarningCount(GROUP, MEMBER), 0);
    assert.match(sent.at(-1).text, /zeradas/);
  } finally {
    gameManager.endAll();
    db.close();
  }
});

test('comandos administrativos exigem admin e verificam admin do bot para ações protegidas', async () => {
  const { db, gameManager, sent, actions, send } = createHarness({ botAdmin: false });
  try {
    await send('!ban @member', { admin: false, mentionedJids: [MEMBER] });
    assert.match(sent.at(-1).text, /Apenas administradores/);
    assert.equal(actions.length, 0);

    await send('!ban @member', { mentionedJids: [MEMBER] });
    assert.match(sent.at(-1).text, /bot precisa ser administrador/);
    assert.equal(actions.length, 0);

    await send('!advertir @member', { mentionedJids: [MEMBER] });
    await send('!advertir @member', { mentionedJids: [MEMBER] });
    await send('!advertir @member', { mentionedJids: [MEMBER] });
    assert.equal(db.getWarningCount(GROUP, MEMBER), 3);
    assert.match(sent.at(-1).text, /não consegui remover/i);
  } finally {
    gameManager.endAll();
    db.close();
  }
});

test('ban, controles, promoção, apagar e reply usam a interface do transport', async () => {
  const { db, gameManager, sent, actions, send } = createHarness();
  const quotedKey = { remoteJid: GROUP, id: 'quoted-message', participant: MEMBER, fromMe: false };
  try {
    await send('!ban', { repliedJid: MEMBER });
    await send('!fechar');
    await send('!abrir');
    await send('!adm', { repliedJid: MEMBER });
    await send('!rebaixar @member', { mentionedJids: [MEMBER] });
    await send('!apagar', { quotedKey });
    assert.deepEqual(actions.map(({ action, mode, key }) => action ?? mode ?? key?.id), [
      'remove',
      'announcement',
      'not_announcement',
      'promote',
      'demote',
      'quoted-message',
    ]);
    assert.match(sent.at(-1).text, /apagada para todos/);
  } finally {
    gameManager.endAll();
    db.close();
  }
});

test('regras persistem por grupo, todos menciona participantes e ajuda lista moderação', async () => {
  const { db, gameManager, sent, send } = createHarness();
  try {
    await send('!setregras Respeite o grupo');
    await send('!regras');
    assert.equal(db.getGroupRules(GROUP), 'Respeite o grupo');
    assert.match(sent.at(-1).text, /Respeite o grupo/);

    await send('!todos Reunião às 20h');
    assert.deepEqual(sent.at(-1).mentions, [ADMIN, MEMBER, OTHER]);
    assert.match(sent.at(-1).text, /Reunião às 20h/);

    await send('!ajuda');
    assert.match(sent.at(-1).text, /🛡️ \*Admin\*/);
    assert.match(sent.at(-1).text, /!advertir/);
    assert.match(sent.at(-1).text, /!coop — libera, restringe a admins ou desativa os cooperativos/);
    assert.match(sent.at(-1).text, /!ia — liga ou desliga as respostas da IA/);
  } finally {
    gameManager.endAll();
    db.close();
  }
});
