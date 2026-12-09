import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTelegramKeychain } from '../lib/telegram-keychain.mjs';

test('credential storage validates input, passes the token only to stdin adapter, and returns status only', async () => {
  const calls = [];
  const store = createTelegramKeychain('/tmp/root', async (...args) => { calls.push(args); return args[1] === 'status' ? 'configured' : 'saved'; });
  assert.equal(await store.status(), true);
  await assert.rejects(store.save('not-a-token'), /형식/);
  const token = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';
  await store.save(token);
  assert.deepEqual(calls.map(call => call[1]), ['status', 'save']);
  assert.equal(calls[1][2], token);
});
