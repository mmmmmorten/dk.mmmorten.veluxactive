'use strict';
/*
 * Fake Netcom gateway implementing the pairing protocol, mirroring
 * tests/test_pairing.py in the reference repo, to verify the Node port
 * end-to-end over loopback TCP.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const net = require('net');
const crypto = require('crypto');
const { FRAME, packFrame, nonceBuffer, retrieveSigningKey } = require('../lib/pairing');

const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

function startFakeGateway({ gatewayKey = Buffer.from([...Array(32).keys()]), fragment = false, ecdhPrefix = false, keyResult = 0 } = {}) {
  const state = { receivedKeyId: null, receivedClose: false, errors: [] };
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    const waiters = [];
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (waiters.length && buffer.length >= waiters[0].count) {
        const w = waiters.shift();
        const out = buffer.subarray(0, w.count);
        buffer = buffer.subarray(w.count);
        w.resolve(Buffer.from(out));
      }
    });
    const readExact = (count) => new Promise((resolve) => {
      if (buffer.length >= count) {
        const out = buffer.subarray(0, count);
        buffer = buffer.subarray(count);
        resolve(Buffer.from(out));
      } else waiters.push({ count, resolve });
    });
    const recvFrame = async () => {
      const header = await readExact(4);
      const payload = await readExact(header.readUInt16LE(2));
      return [header.readUInt16LE(0), payload];
    };

    (async () => {
      const [ft0, p0] = await recvFrame();
      assert.strictEqual(ft0, FRAME.PING);
      assert.strictEqual(p0.length, 0);
      socket.write(packFrame(FRAME.PONG));

      const [ft1, p1] = await recvFrame();
      assert.strictEqual(ft1, FRAME.ECDH_REQUEST);
      assert.strictEqual(p1.length, 33);
      assert.strictEqual(p1[0], 1);
      const clientPub = crypto.createPublicKey({
        key: Buffer.concat([X25519_SPKI_PREFIX, p1.subarray(1)]), format: 'der', type: 'spki',
      });
      const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
      const gwPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
      socket.write(packFrame(FRAME.ECDH_RESPONSE,
        ecdhPrefix ? Buffer.concat([Buffer.from([1]), gwPub]) : gwPub));
      const secret = crypto.diffieHellman({ privateKey, publicKey: clientPub });
      const key = crypto.createHash('sha512').update(secret).digest().subarray(0, 32);
      let tx = 0; let rx = 0;
      const sendSec = (inner, outer = FRAME.SECURE) => {
        const cipher = crypto.createCipheriv('chacha20-poly1305', key, nonceBuffer(tx), { authTagLength: 16 });
        tx += 1;
        const enc = Buffer.concat([cipher.update(inner), cipher.final(), cipher.getAuthTag()]);
        socket.write(packFrame(outer, enc));
      };
      const recvSec = async () => {
        const [outerFt, enc] = await recvFrame();
        assert.strictEqual(outerFt, FRAME.SECURE);
        const decipher = crypto.createDecipheriv('chacha20-poly1305', key, nonceBuffer(rx), { authTagLength: 16 });
        rx += 1;
        decipher.setAuthTag(enc.subarray(enc.length - 16));
        const dec = Buffer.concat([decipher.update(enc.subarray(0, enc.length - 16)), decipher.final()]);
        return [dec.readUInt16LE(0), dec.subarray(4)];
      };

      const [ft2, p2] = await recvSec();
      assert.strictEqual(ft2, FRAME.E2E_KEY_REQUEST);
      assert.strictEqual(p2.length, 17);
      assert.strictEqual(p2[0], 0);
      const keyId = p2.subarray(1);
      state.receivedKeyId = Buffer.from(keyId);

      if (keyResult !== 0) {
        sendSec(packFrame(FRAME.E2E_KEY_RESPONSE, Buffer.from([keyResult])));
        return;
      }
      const keyResp = packFrame(FRAME.E2E_KEY_RESPONSE, Buffer.concat([Buffer.from([0]), gatewayKey]));
      if (fragment) {
        sendSec(keyResp.subarray(0, 10), FRAME.SECURE);
        sendSec(keyResp.subarray(10), FRAME.SECURE_FRAG);
      } else sendSec(keyResp);

      const [ft3, p3] = await recvSec();
      assert.strictEqual(ft3, FRAME.E2E_NONCE_REQUEST);
      assert.deepStrictEqual([...p3], [0]);
      const gwNonce = Buffer.from([...Array(16).keys()].map((i) => i + 16));
      sendSec(packFrame(FRAME.E2E_NONCE_RESPONSE, gwNonce));

      const [ft4, p4] = await recvSec();
      assert.strictEqual(ft4, FRAME.E2E_CHALLENGE_REQUEST);
      const expected = Buffer.concat([
        keyId,
        crypto.createHash('sha512').update(Buffer.concat([keyId, gatewayKey, gwNonce])).digest(),
      ]);
      assert.ok(p4.equals(expected), 'challenge payload mismatch');
      sendSec(packFrame(FRAME.E2E_CHALLENGE_RESPONSE, Buffer.from([0])));

      const [ft5] = await recvSec();
      assert.strictEqual(ft5, FRAME.CLOSE);
      state.receivedClose = true;
      sendSec(packFrame(FRAME.CLOSE_ACK));
    })().catch((err) => state.errors.push(err));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, state }));
  });
}

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_');

test('retrieveSigningKey against fake gateway (plain)', async () => {
  const gatewayKey = Buffer.from([...Array(32).keys()].map((i) => i + 32));
  const { server, port, state } = await startFakeGateway({ gatewayKey });
  try {
    const result = await retrieveSigningKey({ host: '127.0.0.1', port, timeoutMs: 5000 });
    assert.deepStrictEqual(state.errors, []);
    assert.strictEqual(result.hashSignKey, b64url(gatewayKey));
    assert.strictEqual(result.signKeyId, b64url(state.receivedKeyId));
    assert.ok(state.receivedClose);
  } finally { server.close(); }
});

test('retrieveSigningKey with fragmented response and ECDH prefix', async () => {
  const { server, port, state } = await startFakeGateway({ fragment: true, ecdhPrefix: true });
  try {
    const result = await retrieveSigningKey({ host: '127.0.0.1', port, timeoutMs: 5000 });
    assert.deepStrictEqual(state.errors, []);
    assert.ok(result.hashSignKey.length > 0);
  } finally { server.close(); }
});

test('key table full error is surfaced, no retry after connect', async () => {
  const { server, port } = await startFakeGateway({ keyResult: 3 });
  try {
    await assert.rejects(
      retrieveSigningKey({ host: '127.0.0.1', port, timeoutMs: 5000 }),
      /key table full/,
    );
  } finally { server.close(); }
});

test('frame packing is little-endian type+length', () => {
  const frame = packFrame(0x0201, Buffer.from([1, 2, 3]));
  assert.deepStrictEqual([...frame], [0x01, 0x02, 0x03, 0x00, 1, 2, 3]);
  assert.deepStrictEqual([...nonceBuffer(1)], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
});
