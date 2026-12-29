'use strict';

/*
 * Ported from Niek/ha-velux-active (MIT License, Copyright (c) 2026
 * Niek van der Maas), custom_components/velux_active/signing.py.
 * See LICENSE / NOTICE in the app root.
 */

const crypto = require('crypto');

const VELUX_APP_TYPE = 'app_velux';
const VELUX_APP_VERSION = '791304000';

function buildSetstatePayload(homeId, timezone, modules) {
  return {
    app_type: VELUX_APP_TYPE,
    app_version: VELUX_APP_VERSION,
    home: { id: homeId, timezone, modules },
  };
}

function decodeHashSignKey(hashSignKeyB64) {
  let value = String(hashSignKeyB64).trim().replace(/-/g, '+').replace(/_/g, '/');
  while (value.length % 4 !== 0) value += '=';
  const buf = Buffer.from(value, 'base64');
  // Buffer.from is lenient; re-encode to validate like Python's validate=True.
  if (buf.length === 0 || buf.toString('base64').replace(/=+$/, '') !== value.replace(/=+$/, '')) {
    throw new Error('Invalid Hash Sign Key (not valid base64)');
  }
  return buf;
}

function signMessage(hashSignKeyB64, message) {
  const key = decodeHashSignKey(hashSignKeyB64);
  const digest = crypto.createHmac('sha512', key).update(message, 'utf8').digest();
  return digest.toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
}

function computeHash(hashSignKeyB64, position, timestamp, nonce, deviceId) {
  return signMessage(hashSignKeyB64, `target_position${position}${timestamp}${nonce}${deviceId}`);
}

function computeScenarioHash(hashSignKeyB64, scenario, timestamp, nonce, bridgeId) {
  return signMessage(hashSignKeyB64, `scenario${scenario}${timestamp}${nonce}${bridgeId}`);
}

/** Pick (timestamp, baseNonce) never reusing a pair. Returns [ts, nonce]. */
function allocateNonces(nowTs, lastTs, lastNonce) {
  if (nowTs <= lastTs) return [lastTs, lastNonce + 1];
  return [nowTs, 0];
}

function resolveBridgeId(moduleBridge, nxgIds) {
  if (moduleBridge && nxgIds.includes(moduleBridge)) return moduleBridge;
  if (nxgIds.length === 1) return nxgIds[0];
  return null;
}

/**
 * Build signed per-window module payloads. commands: [{id, position}].
 * Signed window commands always use the rain override (force: true)
 * because the gateway's reported rain state can be stale. Note the
 * physical rain sensor still caps opening in hardware.
 */
function buildSignedModules(commands, timestamp, baseNonce, bridgeId, signKeyId, hashSignKey) {
  return commands.map((cmd, offset) => {
    const nonce = baseNonce + offset;
    return {
      id: cmd.id,
      nonce,
      bridge: bridgeId,
      sign_key_id: signKeyId,
      target_position: cmd.position,
      force: true,
      hash_target_position: computeHash(hashSignKey, cmd.position, timestamp, nonce, cmd.id),
      timestamp,
    };
  });
}

function retrieveKeyError(ok, status, raw) {
  if (!ok) return `retrieve_key request failed with status ${status}`;
  const body = raw && typeof raw === 'object' ? raw.body : null;
  const errors = body && typeof body === 'object' ? body.errors : null;
  if (errors && errors.length) return `gateway rejected key retrieval: ${JSON.stringify(errors)}`;
  return null;
}

module.exports = {
  VELUX_APP_TYPE,
  VELUX_APP_VERSION,
  buildSetstatePayload,
  decodeHashSignKey,
  computeHash,
  computeScenarioHash,
  allocateNonces,
  resolveBridgeId,
  buildSignedModules,
  retrieveKeyError,
};
