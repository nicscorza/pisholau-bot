import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/db/database.js';

const G = 'g@g.us';
const LID = '1@lid';
const PN = '5511@s.whatsapp.net';

test('com dados só de um lado, os dois IDs passam a ver o mesmo perfil', () => {
  const db = createDatabase(':memory:');
  db.addRewards(G, PN, { coins: 10 });
  db.linkIdentity([LID, PN]);
  db.addRewards(G, LID, { coins: 5 });
  assert.equal(db.getProfile(G, LID).coins, 15);
  assert.equal(db.getProfile(G, PN).coins, 15);
  db.close();
});

test('com dados dos dois lados, só mescla quando solicitado e sem perder nada', () => {
  const db = createDatabase(':memory:');
  for (const [id, coins] of [[LID, 200], [PN, 300]]) {
    db.addRewards(G, id, { coins, xp: 7 });
    db.addWin(G, 'forca', id, 'Ana');
    db.purchaseItem(G, id, 'oceano', 140);
  }
  db.addVip(PN);
  db.linkIdentity([LID, PN]);
  assert.equal(db.getProfile(G, PN).coins, 160);
  assert.equal(db.pendingLinks().length, 1);

  const { merged } = db.mergeLinkedProfiles();
  assert.deepEqual(merged[0].duplicateItems, ['oceano']);
  const profile = db.getProfile(G, PN);
  assert.equal(profile.coins, 220);
  assert.equal(profile.xp, 14);
  assert.equal(profile.wins.forca, 2);
  assert.equal(db.isVip(LID), true);
  assert.equal(db.listUserItems(G, PN).length, 1);
  assert.equal(db.mergeLinkedProfiles().merged.length, 0);
  db.close();
});
