'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const {
  computeHash, computeScenarioHash, allocateNonces, resolveBridgeId,
  buildSignedModules, buildSetstatePayload, retrieveKeyError,
} = require('../lib/signing');

// 16 zero bytes, base64 — same test key as reference tests/test_signing.py
const KEY = 'AAAAAAAAAAAAAAAAAAAAAA==';

test('hash matches Python reference vectors', () => {
  assert.strictEqual(
    computeHash(KEY, 100, 12345, 0, 'dev1'),
    '-nbcDeCpoWCMvhCw9fXcwhp1ZiiFOatnU6FwlPXQ6Hbt4BeoHn9On8KwjXy1mCYSLBKIy-_wnJ1M4YBOPKtuew==',
  );
  assert.strictEqual(
    computeHash(KEY, 50, 1700000000, 3, '70:ee:50:12:34:56'),
    'JkQr3d7MAxgWouJP0Yf_qaHkzIsrr3UFYcsmBGpx2uaRywtK0cKpSjiaUq-SiopPO_Gjb4E3sbTRObCCtaIl3A==',
  );
  assert.strictEqual(
    computeScenarioHash(KEY, 'home', 12345, 0, 'bridge1'),
    '_s9XsIK_TvYOOrBtfWvkHxsUS3BEnLDJz7gTlbShtHKXpFfujl36mvu8_mgMK_-JQXT_M-aQYORWUdDtrRxpCQ==',
  );
});

test('hash is url-safe and field-sensitive', () => {
  const base = computeHash(KEY, 100, 12345, 0, 'dev1');
  assert.ok(!base.includes('+') && !base.includes('/'));
  assert.notStrictEqual(computeHash(KEY, 50, 12345, 0, 'dev1'), base);
  assert.notStrictEqual(computeHash(KEY, 100, 99999, 0, 'dev1'), base);
  assert.notStrictEqual(computeHash(KEY, 100, 12345, 1, 'dev1'), base);
  assert.notStrictEqual(computeHash(KEY, 100, 12345, 0, 'dev2'), base);
});

test('nonce allocation never reuses a pair', () => {
  let lastTs = 0; let lastNonce = -1; const pairs = [];
  for (const [now, count] of [[100, 1], [100, 1], [100, 2]]) {
    const [ts, base] = allocateNonces(now, lastTs, lastNonce);
    for (let i = 0; i < count; i += 1) pairs.push([ts, base + i]);
    lastTs = ts; lastNonce = base + count - 1;
  }
  assert.deepStrictEqual(pairs, [[100, 0], [100, 1], [100, 2], [100, 3]]);
  assert.deepStrictEqual(allocateNonces(200, 100, 5), [200, 0]);
  assert.deepStrictEqual(allocateNonces(99, 100, 5), [100, 6]);
});

test('resolveBridgeId never guesses between gateways', () => {
  assert.strictEqual(resolveBridgeId('gwA', ['gwA', 'gwB']), 'gwA');
  assert.strictEqual(resolveBridgeId(null, ['gwA']), 'gwA');
  assert.strictEqual(resolveBridgeId(null, ['gwA', 'gwB']), null);
  assert.strictEqual(resolveBridgeId('stale', ['gwA', 'gwB']), null);
  assert.strictEqual(resolveBridgeId(null, []), null);
});

test('buildSignedModules signs, forces rain override, sequential nonces', () => {
  const mods = buildSignedModules(
    [{ id: 'm1', position: 100 }, { id: 'm2', position: 50 }],
    12345, 3, 'bridgeX', 'kid', KEY,
  );
  assert.deepStrictEqual(mods.map((m) => m.nonce), [3, 4]);
  assert.strictEqual(mods[0].bridge, 'bridgeX');
  assert.strictEqual(mods[0].sign_key_id, 'kid');
  assert.strictEqual(mods[0].target_position, 100);
  assert.strictEqual(mods[0].hash_target_position, computeHash(KEY, 100, 12345, 3, 'm1'));
  assert.strictEqual(mods[0].force, true);
  assert.strictEqual(mods[1].force, true);
});

test('setstate payload and retrieve_key error parsing', () => {
  const payload = buildSetstatePayload('home1', 'Europe/Copenhagen', [{ id: 'm1' }]);
  assert.strictEqual(payload.app_type, 'app_velux');
  assert.strictEqual(payload.home.timezone, 'Europe/Copenhagen');
  assert.strictEqual(retrieveKeyError(true, 200, { body: {} }), null);
  assert.ok(retrieveKeyError(false, 500, {}));
  assert.ok(retrieveKeyError(true, 200, { body: { errors: [1] } }));
  assert.strictEqual(retrieveKeyError(true, 200, 'garbage'), null);
});
