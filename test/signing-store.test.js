'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const {
  migrateSigning, signingForGateway, withSigning,
} = require('../lib/signing-store');

const legacy = {
  signKeyId: 1, hashSignKey: 'a2V5', gatewayId: 'gw1', gatewayHost: '192.168.1.10',
};

test('legacy single-key signing migrates into per-gateway map', () => {
  const map = migrateSigning(legacy, null);
  assert.deepStrictEqual(signingForGateway(map, 'gw1'), legacy);
  assert.strictEqual(signingForGateway(map, 'gw2'), null);
});

test('per-gateway map wins over legacy and keeps other gateways', () => {
  const newer = { ...legacy, signKeyId: 2 };
  const other = {
    signKeyId: 3, hashSignKey: 'b3RoZXI=', gatewayId: 'gw2', gatewayHost: '192.168.1.11',
  };
  const map = migrateSigning(legacy, { gw1: newer, gw2: other });
  assert.strictEqual(signingForGateway(map, 'gw1').signKeyId, 2);
  assert.strictEqual(signingForGateway(map, 'gw2').signKeyId, 3);
});

test('invalid entries are dropped, withSigning adds without mutating', () => {
  const map = migrateSigning({ gatewayId: 'gwX' }, { gwY: { gatewayId: 'gwY' } });
  assert.deepStrictEqual(map, {});
  const next = withSigning(map, legacy);
  assert.deepStrictEqual(map, {});
  assert.deepStrictEqual(signingForGateway(next, 'gw1'), legacy);
  assert.throws(() => withSigning(map, { gatewayId: 'gw1' }), /Invalid signing/);
});
