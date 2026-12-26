import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { prepareGarticImage, loadWords } from '../src/games/gartic/index.js';

test('prepareGarticImage amplia o desenho para 1024px mantendo a proporção', async () => {
  const entry = loadWords()[0];
  const prepared = await prepareGarticImage(entry);
  assert.equal(Buffer.isBuffer(prepared), true);
  const metadata = await sharp(prepared).metadata();
  assert.equal(metadata.width, 1024);
  assert.equal(metadata.height, 1024);
  assert.equal(metadata.format, 'jpeg');
});
