'use strict';

/*
 * Signing-key storage helpers.
 *
 * v0.1.x stored a single key set in the `signing` setting:
 *   { signKeyId, hashSignKey, gatewayId, gatewayHost }
 * v1.0.0 adds `signingByGateway`: { [gatewayId]: { signKeyId,
 * hashSignKey, gatewayId, gatewayHost } } so accounts with several
 * gateways/homes can pair each gateway. The legacy `signing` setting is
 * still read (migration) and still written for the most recently paired
 * gateway, so upgrading — or rolling back to v0.1.2 — never loses the
 * pairing Morten already has. Keys are never logged.
 */

function isValidSigning(entry) {
  return Boolean(entry && entry.hashSignKey && entry.signKeyId && entry.gatewayId);
}

/** Merge legacy single-key setting into the per-gateway map. Pure. */
function migrateSigning(legacy, byGateway) {
  const map = {};
  if (byGateway && typeof byGateway === 'object') {
    for (const [gatewayId, entry] of Object.entries(byGateway)) {
      if (isValidSigning(entry)) map[gatewayId] = { ...entry, gatewayId };
    }
  }
  if (isValidSigning(legacy) && !map[legacy.gatewayId]) {
    map[legacy.gatewayId] = { ...legacy };
  }
  return map;
}

/** Signing entry for a bridge/gateway id, or null. Pure. */
function signingForGateway(map, gatewayId) {
  if (!map || !gatewayId) return null;
  const entry = map[gatewayId];
  return isValidSigning(entry) ? entry : null;
}

/** Return a new map with `entry` stored under its gatewayId. Pure. */
function withSigning(map, entry) {
  if (!isValidSigning(entry)) throw new Error('Invalid signing entry');
  return { ...(map || {}), [entry.gatewayId]: { ...entry } };
}

module.exports = { isValidSigning, migrateSigning, signingForGateway, withSigning };
