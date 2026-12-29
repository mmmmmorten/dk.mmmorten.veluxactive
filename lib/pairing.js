'use strict';

/*
 * Local Netcom pairing with a VELUX gateway, ported from
 * Niek/ha-velux-active (MIT License, Copyright (c) 2026 Niek van der Maas),
 * custom_components/velux_active/pairing.py. See LICENSE / NOTICE.
 *
 * Protocol: TCP 25050, little-endian <uint16 type, uint16 length> frames.
 * Ping/pong, X25519 ECDH, then ChaCha20-Poly1305 secure frames
 * (key = SHA512(sharedSecret)[0:32], nonce = 4 zero bytes + uint64 BE
 * counter) to request the end-to-end signing key and answer a challenge.
 */

const net = require('net');
const crypto = require('crypto');

const FRAME = {
  PING: 0x0000,
  PONG: 0x0001,
  CLOSE: 0x0008,
  CLOSE_ACK: 0x0009,
  SECURE: 0x0200,
  ECDH_REQUEST: 0x0201,
  ECDH_RESPONSE: 0x0202,
  SECURE_FRAG: 0x0203,
  E2E_NONCE_REQUEST: 0x020a,
  E2E_NONCE_RESPONSE: 0x020b,
  E2E_CHALLENGE_REQUEST: 0x020c,
  E2E_CHALLENGE_RESPONSE: 0x020d,
  E2E_KEY_REQUEST: 0x020e,
  E2E_KEY_RESPONSE: 0x020f,
};
const NETCOM_PORT = 25050;

class VeluxPairingError extends Error {}

function packFrame(frameType, payload = Buffer.alloc(0)) {
  const header = Buffer.alloc(4);
  header.writeUInt16LE(frameType, 0);
  header.writeUInt16LE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function nonceBuffer(counter) {
  const buf = Buffer.alloc(12);
  buf.writeBigUInt64BE(BigInt(counter), 4);
  return buf;
}

function b64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
}

/** Minimal buffered socket reader. */
class SocketReader {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.waiters = [];
    this.error = null;
    socket.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this._pump();
    });
    socket.on('error', (err) => { this.error = err; this._pump(); });
    socket.on('close', () => {
      if (!this.error) this.error = new VeluxPairingError('Connection closed by gateway');
      this._pump();
    });
  }

  _pump() {
    while (this.waiters.length) {
      const waiter = this.waiters[0];
      if (this.buffer.length >= waiter.count) {
        const out = this.buffer.subarray(0, waiter.count);
        this.buffer = this.buffer.subarray(waiter.count);
        this.waiters.shift();
        waiter.resolve(Buffer.from(out));
      } else if (this.error) {
        this.waiters.shift();
        waiter.reject(this.error instanceof VeluxPairingError
          ? this.error
          : new VeluxPairingError(this.error.message));
      } else {
        break;
      }
    }
  }

  readExact(count) {
    if (count === 0) return Promise.resolve(Buffer.alloc(0));
    return new Promise((resolve, reject) => {
      this.waiters.push({ count, resolve, reject });
      this._pump();
    });
  }
}

class NetcomSession {
  constructor(socket) {
    this.socket = socket;
    this.reader = new SocketReader(socket);
    this.key = null;
    this.tx = 0;
    this.rx = 0;
  }

  enableEncryption(sharedKey) {
    this.key = sharedKey;
    this.tx = 0;
    this.rx = 0;
  }

  _encrypt(plaintext) {
    const cipher = crypto.createCipheriv('chacha20-poly1305', this.key, nonceBuffer(this.tx), { authTagLength: 16 });
    this.tx += 1;
    return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  }

  _decrypt(ciphertext) {
    const tag = ciphertext.subarray(ciphertext.length - 16);
    const data = ciphertext.subarray(0, ciphertext.length - 16);
    const decipher = crypto.createDecipheriv('chacha20-poly1305', this.key, nonceBuffer(this.rx), { authTagLength: 16 });
    decipher.setAuthTag(tag);
    this.rx += 1;
    return Buffer.concat([decipher.update(data), decipher.final()]);
  }

  sendFrame(frameType, payload = Buffer.alloc(0), secure = false) {
    let raw = packFrame(frameType, payload);
    if (secure) raw = packFrame(FRAME.SECURE, this._encrypt(raw));
    this.socket.write(raw);
  }

  async recvFrame(expectedTypes, label) {
    const header = await this.reader.readExact(4);
    const frameType = header.readUInt16LE(0);
    const size = header.readUInt16LE(2);
    const payload = await this.reader.readExact(size);
    if (!expectedTypes.includes(frameType)) {
      throw new VeluxPairingError(`Expected ${label}, got frame 0x${frameType.toString(16).padStart(4, '0')}`);
    }
    return payload;
  }

  async recvSecure(expectedType, label) {
    let buf = Buffer.alloc(0);
    let innerType = null;
    let expectedTotal = null;
    for (;;) {
      const enc = await this.recvFrame([FRAME.SECURE, FRAME.SECURE_FRAG], `secure ${label}`);
      buf = Buffer.concat([buf, this._decrypt(enc)]);
      if (expectedTotal === null) {
        if (buf.length < 4) throw new VeluxPairingError(`Decrypted ${label} was too short`);
        innerType = buf.readUInt16LE(0);
        expectedTotal = 4 + buf.readUInt16LE(2);
      }
      if (buf.length > expectedTotal) throw new VeluxPairingError(`Decrypted ${label} size mismatch`);
      if (buf.length === expectedTotal) break;
    }
    if (innerType !== expectedType) {
      throw new VeluxPairingError(`Gateway returned unexpected ${label} frame 0x${innerType.toString(16).padStart(4, '0')}`);
    }
    return buf.subarray(4);
  }

  async closeGracefully() {
    try {
      this.sendFrame(FRAME.CLOSE, Buffer.alloc(0), true);
      await Promise.race([
        this.recvSecure(FRAME.CLOSE_ACK, 'close ack'),
        new Promise((resolve) => setTimeout(resolve, 2000)),
      ]);
    } catch (err) { /* ignore, as in reference */ }
  }
}

function connectOnce(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new VeluxPairingError(`Timed out connecting to ${host}:${port}`));
    }, timeoutMs);
    socket.once('connect', () => { clearTimeout(timer); resolve(socket); });
    socket.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

async function connectWithRetry(host, port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      // eslint-disable-next-line no-await-in-loop
      return await connectOnce(host, port, Math.min(2000, Math.max(1, deadline - Date.now())));
    } catch (err) {
      lastError = err;
      const sleepFor = Math.min(1000, deadline - Date.now());
      if (sleepFor > 0) await new Promise((r) => setTimeout(r, sleepFor)); // eslint-disable-line no-await-in-loop
    }
  }
  throw new VeluxPairingError(lastError ? lastError.message : `Local Netcom listener did not appear on ${host}:${port}`);
}

const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

async function performEcdh(session) {
  session.sendFrame(FRAME.PING);
  const pong = await session.recvFrame([FRAME.PONG], 'pong');
  if (pong.length !== 0) throw new VeluxPairingError('Pong had unexpected payload');

  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const rawPublic = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  session.sendFrame(FRAME.ECDH_REQUEST, Buffer.concat([Buffer.from([1]), rawPublic]));
  let gatewayPub = await session.recvFrame([FRAME.ECDH_RESPONSE], 'ECDH response');
  if (gatewayPub.length === 33 && (gatewayPub[0] === 0 || gatewayPub[0] === 1)) {
    gatewayPub = gatewayPub.subarray(1);
  }
  if (gatewayPub.length !== 32) {
    throw new VeluxPairingError('ECDH response did not contain a 32-byte public key');
  }
  const gatewayKeyObject = crypto.createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, gatewayPub]),
    format: 'der',
    type: 'spki',
  });
  const secret = crypto.diffieHellman({ privateKey, publicKey: gatewayKeyObject });
  const sharedKey = crypto.createHash('sha512').update(secret).digest().subarray(0, 32);
  session.enableEncryption(sharedKey);
}

async function exchangeEndToEndKey(session, keyId) {
  session.sendFrame(FRAME.E2E_KEY_REQUEST, Buffer.concat([Buffer.from([0]), keyId]), true);
  const keyResp = await session.recvSecure(FRAME.E2E_KEY_RESPONSE, 'key response');
  if (keyResp.length === 0) throw new VeluxPairingError('Gateway returned an empty key response');
  if (keyResp[0] !== 0) {
    const meanings = { 1: 'NOK', 2: 'bad key id', 3: 'key table full' };
    throw new VeluxPairingError(`Gateway rejected key request: ${meanings[keyResp[0]] || `code ${keyResp[0]}`}`);
  }
  if (keyResp.length !== 33) throw new VeluxPairingError('Gateway returned an unexpected key length');
  const gatewayKey = keyResp.subarray(1);

  session.sendFrame(FRAME.E2E_NONCE_REQUEST, Buffer.from([0]), true);
  const nonce = await session.recvSecure(FRAME.E2E_NONCE_RESPONSE, 'nonce response');
  if (nonce.length !== 16) {
    throw new VeluxPairingError(`Gateway returned unexpected nonce length (${nonce.length})`);
  }

  const challenge = crypto.createHash('sha512')
    .update(Buffer.concat([keyId, gatewayKey, nonce])).digest();
  session.sendFrame(FRAME.E2E_CHALLENGE_REQUEST, Buffer.concat([keyId, challenge]), true);
  const resp = await session.recvSecure(FRAME.E2E_CHALLENGE_RESPONSE, 'challenge response');
  if (resp.length === 0) throw new VeluxPairingError('Gateway returned an empty challenge response');
  if (resp[0] !== 0) {
    const meanings = { 1: 'NOK', 2: 'bad key id' };
    throw new VeluxPairingError(`Gateway rejected key challenge: ${meanings[resp[0]] || `code ${resp[0]}`}`);
  }
  return gatewayKey;
}

/**
 * Wait for the gateway's local Netcom listener (opened after the cloud
 * retrieve_key trigger + physical button press) and retrieve signing keys.
 * Returns { signKeyId, hashSignKey } (base64url). Never log these.
 */
async function retrieveSigningKey({ host, port = NETCOM_PORT, timeoutMs = 60000, socketTimeoutMs = 10000 }) {
  const socket = await connectWithRetry(host, port, timeoutMs);
  socket.setTimeout(socketTimeoutMs, () => socket.destroy(new VeluxPairingError('Gateway socket timed out')));
  const keyId = crypto.randomUUID ? Buffer.from(crypto.randomUUID().replace(/-/g, ''), 'hex') : crypto.randomBytes(16);
  try {
    const session = new NetcomSession(socket);
    await performEcdh(session);
    const gatewayKey = await exchangeEndToEndKey(session, keyId);
    await session.closeGracefully();
    return { signKeyId: b64url(keyId), hashSignKey: b64url(gatewayKey) };
  } catch (err) {
    if (err instanceof VeluxPairingError) throw err;
    throw new VeluxPairingError(err.message || String(err));
  } finally {
    socket.destroy();
  }
}

module.exports = {
  FRAME,
  NETCOM_PORT,
  VeluxPairingError,
  packFrame,
  nonceBuffer,
  retrieveSigningKey,
  // exported for tests
  _NetcomSession: NetcomSession,
};
