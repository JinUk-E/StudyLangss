import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { readFile } from 'node:fs/promises';
import { AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS } from '../lib/network-defaults.mjs';

test('outbound connections wait long enough for slow IPv4 before trying IPv6', () => {
  assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS);
  assert.ok(AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS >= 1000);
});

test('chat and portfolio servers load the network defaults first', async () => {
  for (const file of ['chat-server.mjs', 'portfolio-server.mjs']) {
    const first = (await readFile(new URL(`../${file}`, import.meta.url), 'utf8')).split('\n')[0];
    assert.equal(first, "import './lib/network-defaults.mjs';", file);
  }
});
