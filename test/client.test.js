'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { VeluxClient } = require('../lib/velux-client');
const { parseHomesData, parseHomeStatus, isWindowModule } = require('../lib/topology');

function fakeResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

function makeClient(fetchImpl, tokens) {
  let stored = tokens || {
    accessToken: 'tok', refreshToken: 'ref', expiresAt: Math.floor(Date.now() / 1000) + 3600,
  };
  return new VeluxClient({
    getCredentials: () => ({ username: 'a@b.dk', password: 'pw' }),
    getTokens: () => stored,
    setTokens: (t) => { stored = t; },
    getTimezone: () => 'Europe/Copenhagen',
    fetchImpl,
  });
}

test('signed open command posts syncapi setstate with hash and force', async () => {
  const calls = [];
  const client = makeClient(async (url, opts) => {
    calls.push({ url, opts });
    return fakeResponse(200, { status: 'ok', body: {} });
  });
  await client.setCoverPosition({
    homeId: 'home1', moduleId: 'win1', bridgeId: 'gw1', position: 40, isWindow: true,
    signing: { hashSignKey: 'AAAAAAAAAAAAAAAAAAAAAA==', signKeyId: 'kid', gatewayId: 'gw1' },
  });
  assert.strictEqual(calls.length, 1);
  assert.ok(calls[0].url.endsWith('/syncapi/v1/setstate'));
  const payload = JSON.parse(calls[0].opts.body);
  assert.strictEqual(payload.home.id, 'home1');
  const mod = payload.home.modules[0];
  assert.strictEqual(mod.target_position, 40);
  assert.strictEqual(mod.force, true);
  assert.strictEqual(mod.sign_key_id, 'kid');
  assert.ok(mod.hash_target_position && !mod.hash_target_position.includes('+'));
});

test('opening without pairing is refused before any request', async () => {
  let called = false;
  const client = makeClient(async () => { called = true; return fakeResponse(200, {}); });
  await assert.rejects(
    client.setCoverPosition({
      homeId: 'h', moduleId: 'w', bridgeId: 'g', position: 10, isWindow: true, signing: null,
    }),
    /requires gateway pairing/,
  );
  assert.strictEqual(called, false);
});

test('unsigned close works without pairing', async () => {
  const calls = [];
  const client = makeClient(async (url, opts) => {
    calls.push(JSON.parse(opts.body));
    return fakeResponse(200, { status: 'ok', body: {} });
  });
  await client.setCoverPosition({
    homeId: 'h', moduleId: 'w', bridgeId: 'g', position: 0, isWindow: true, signing: null,
  });
  assert.strictEqual(calls[0].home.modules[0].target_position, 0);
  assert.strictEqual(calls[0].home.modules[0].hash_target_position, undefined);
});

test('retrieve_key trigger uses /api/setstate with raw JSON body', async () => {
  // pyatmo sends {"json": {...}} params as a raw JSON body, not a form
  // field; the form variant got HTTP 400 from a real KIX 300.
  const calls = [];
  const client = makeClient(async (url, opts) => {
    calls.push({ url, body: opts.body, headers: opts.headers });
    return fakeResponse(200, { status: 'ok', body: {} });
  });
  await client.triggerRetrieveKey('home1', 'gw1');
  assert.ok(calls[0].url.endsWith('/api/setstate'));
  assert.strictEqual(calls[0].headers['Content-Type'], 'application/json');
  const payload = JSON.parse(calls[0].body);
  assert.deepStrictEqual(payload, { home: { id: 'home1', modules: [{ id: 'gw1', retrieve_key: true }] } });
});

test('body.errors in 200 response is an error; 429 backs off', async () => {
  const client = makeClient(async () => fakeResponse(200, { status: 'ok', body: { errors: [{ code: 9 }] } }));
  await assert.rejects(client.getHomes(), /errors/);
  const client2 = makeClient(async () => fakeResponse(429, { error: 'rate' }));
  await assert.rejects(client2.getHomes(), /rate limit/);
  await assert.rejects(client2.getHomes(), /rate limit/);
});

test('expired token refreshes once', async () => {
  let tokenCalls = 0;
  const client = makeClient(async (url) => {
    if (url.endsWith('/oauth2/token')) {
      tokenCalls += 1;
      return fakeResponse(200, { access_token: 'new', refresh_token: 'r2', expires_in: 3600 });
    }
    return fakeResponse(200, { status: 'ok', body: { homes: [] } });
  }, { accessToken: 'old', refreshToken: 'ref', expiresAt: 1 });
  await client.getHomes();
  assert.strictEqual(tokenCalls, 1);
});

test('topology parsing: windows vs blinds, status map', () => {
  const homes = parseHomesData({
    body: {
      homes: [{
        id: 'home1', name: 'Hjem', timezone: 'Europe/Copenhagen',
        rooms: [{ id: 'r1', name: 'Stue' }],
        modules: [
          { id: 'gw1', type: 'NXG', name: 'Gateway' },
          { id: 'w1', type: 'NXO', name: 'Vindue stue', bridge: 'gw1', velux_type: 'window', room_id: 'r1' },
          { id: 'b1', type: 'NXO', name: 'Gardin', bridge: 'gw1', velux_type: 'shutter' },
          { id: 's1', type: 'NXS', name: 'Sensor' },
        ],
      }],
    },
  });
  assert.strictEqual(homes.length, 1);
  assert.strictEqual(homes[0].gateways[0].id, 'gw1');
  assert.strictEqual(homes[0].covers.length, 2);
  assert.strictEqual(homes[0].covers[0].isWindow, true);
  assert.strictEqual(homes[0].covers[1].isWindow, false);

  const status = parseHomeStatus({
    body: { home: { modules: [{ id: 'w1', current_position: 25, target_position: 100, reachable: true }] } },
  });
  assert.strictEqual(status.get('w1').currentPosition, 25);

  assert.strictEqual(isWindowModule({ name: 'Ovenlysvindue' }), true);
  assert.strictEqual(isWindowModule({ name: 'Rolluik', velux_type: 'shutter' }), false);
});

test('blind/shutter position is unsigned and needs no pairing', async () => {
  const calls = [];
  const client = makeClient(async (url, opts) => {
    calls.push(JSON.parse(opts.body));
    return fakeResponse(200, { status: 'ok', body: {} });
  });
  await client.setCoverPosition({
    homeId: 'h', moduleId: 'b1', bridgeId: 'gw1', position: 60, isWindow: false, signing: null,
  });
  const mod = calls[0].home.modules[0];
  assert.strictEqual(mod.target_position, 60);
  assert.strictEqual(mod.hash_target_position, undefined);
  assert.strictEqual(mod.force, undefined);
});

test('401 from API invalidates tokens and retries once with fresh login', async () => {
  let homesCalls = 0;
  let tokenCalls = 0;
  const client = makeClient(async (url) => {
    if (url.endsWith('/oauth2/token')) {
      tokenCalls += 1;
      return fakeResponse(200, { access_token: 'fresh', refresh_token: 'r2', expires_in: 3600 });
    }
    homesCalls += 1;
    if (homesCalls === 1) return fakeResponse(401, { error: 'invalid_token' });
    return fakeResponse(200, { status: 'ok', body: { homes: [] } });
  });
  const homes = await client.getHomes();
  assert.deepStrictEqual(homes, []);
  assert.strictEqual(homesCalls, 2);
  assert.strictEqual(tokenCalls, 1);
});

test('window on unpaired gateway fails with clear guidance', async () => {
  const client = makeClient(async () => fakeResponse(200, { status: 'ok', body: {} }));
  await assert.rejects(
    client.setCoverPosition({
      homeId: 'h', moduleId: 'w', bridgeId: 'gw2', position: 50, isWindow: true,
      signing: { hashSignKey: 'AAAAAAAAAAAAAAAAAAAAAA==', signKeyId: 'kid', gatewayId: 'gw1' },
    }),
    /not paired yet/,
  );
});
