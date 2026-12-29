'use strict';

/*
 * VELUX ACTIVE cloud API client, ported from Niek/ha-velux-active
 * (MIT License, Copyright (c) 2026 Niek van der Maas), api.py.
 * See LICENSE / NOTICE in the app root.
 *
 * Endpoints (same reverse-engineered API the official app uses):
 *   POST /oauth2/token            OAuth password / refresh grant
 *   POST /api/homesdata           topology (form encoded)
 *   POST /api/homestatus          status, form field home_id
 *   POST /api/setstate            JSON body {home:{id,modules}}
 *                                 (used for the retrieve_key trigger)
 *   POST /syncapi/v1/setstate     JSON body, signed window commands
 */

const {
  VELUX_APP_VERSION,
  buildSetstatePayload,
  buildSignedModules,
  allocateNonces,
  retrieveKeyError,
} = require('./signing');
const { parseHomesData, parseHomeStatus, parseClimateStatus } = require('./topology');

const API_URL = 'https://app.velux-active.com';
// OAuth client credentials embedded in the official VELUX app, as used by
// the reference integration. Not user credentials.
const CLIENT_ID = '5931426da127d981e76bdd3f';
const CLIENT_SECRET = '6ae2d89d15e767ae5c56b456b452d319';
const SCOPE = 'velux_scopes';
const USER_PREFIX = 'velux';
const DEFAULT_TIMEOUT_MS = 15000;

class VeluxError extends Error {}
class VeluxInvalidAuth extends VeluxError {}
class VeluxRateLimit extends VeluxError {}

/** Plain-language version of an error, for showing to the user. */
function friendlyError(err) {
  if (err instanceof VeluxRateLimit) {
    return 'VELUX is rate-limiting requests right now. Wait a few minutes and try again.';
  }
  if (err instanceof VeluxInvalidAuth) {
    return 'VELUX login failed. Check the e-mail and password in the app settings.';
  }
  const message = String((err && err.message) || err || 'Unknown error');
  if (/could not reach/i.test(message)) {
    return 'Could not reach the VELUX service. Check that Homey and the gateway are online.';
  }
  if (/errors:/.test(message)) {
    return 'The gateway rejected the command. It may be offline, or the window may be '
      + 'blocked or in departure mode. Check the VELUX app, then try again.';
  }
  return message;
}

class VeluxClient {
  /**
   * @param {object} opts
   * @param {() => {username?:string,password?:string}} opts.getCredentials
   * @param {() => object|null} opts.getTokens
   * @param {(tokens:object) => void} opts.setTokens
   * @param {() => string} [opts.getTimezone]
   * @param {Function} [opts.fetchImpl] injectable for tests
   */
  constructor(opts) {
    this.getCredentials = opts.getCredentials;
    this.getTokens = opts.getTokens;
    this.setTokens = opts.setTokens;
    this.getTimezone = opts.getTimezone || (() => 'Europe/Copenhagen');
    this.fetchImpl = opts.fetchImpl || ((...args) => fetch(...args));
    this._tokenPromise = null;
    this._lastTs = 0;
    this._lastNonce = -1;
    this._rateLimitedUntil = 0;
  }

  async _fetch(url, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
    try {
      return await this.fetchImpl(url, { ...options, signal: controller.signal });
    } catch (err) {
      throw new VeluxError(`Could not reach VELUX service (${url.split('/').slice(3).join('/')}): ${err.message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async _requestTokens(payload) {
    const data = new URLSearchParams({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      app_version: VELUX_APP_VERSION,
      ...payload,
    });
    const res = await this._fetch(`${API_URL}/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: data.toString(),
    });
    const text = await res.text();
    let raw = null;
    try { raw = JSON.parse(text); } catch (e) { /* handled below */ }
    if (!res.ok) {
      const error = raw && (raw.error || raw.message) ? String(raw.error || raw.message) : '';
      if (res.status === 400 || res.status === 401 || error === 'invalid_grant') {
        throw new VeluxInvalidAuth(error || 'Invalid VELUX credentials');
      }
      throw new VeluxError(`VELUX authentication failed with status ${res.status}`);
    }
    if (!raw || !raw.access_token) throw new VeluxError('Unexpected token response from VELUX');
    const expiresIn = raw.expires_in != null ? raw.expires_in : raw.expire_in;
    const tokens = {
      accessToken: raw.access_token,
      refreshToken: raw.refresh_token || null,
      expiresAt: expiresIn != null ? Math.floor(Date.now() / 1000) + Number(expiresIn) : null,
    };
    this.setTokens(tokens);
    return tokens;
  }

  async login(username, password) {
    return this._requestTokens({
      grant_type: 'password',
      username,
      password,
      scope: SCOPE,
      user_prefix: USER_PREFIX,
    });
  }

  _tokenValid(tokens) {
    return tokens && tokens.accessToken
      && (tokens.expiresAt == null || Math.floor(Date.now() / 1000) < tokens.expiresAt - 60);
  }

  async getAccessToken() {
    const tokens = this.getTokens();
    if (this._tokenValid(tokens)) return tokens.accessToken;
    if (!this._tokenPromise) {
      this._tokenPromise = (async () => {
        const current = this.getTokens();
        if (this._tokenValid(current)) return current.accessToken;
        if (current && current.refreshToken) {
          try {
            const refreshed = await this._requestTokens({
              grant_type: 'refresh_token',
              refresh_token: current.refreshToken,
            });
            return refreshed.accessToken;
          } catch (err) {
            if (!(err instanceof VeluxInvalidAuth)) throw err;
          }
        }
        const { username, password } = this.getCredentials() || {};
        if (!username || !password) {
          throw new VeluxInvalidAuth('VELUX account is not configured in the app settings');
        }
        const fresh = await this.login(username, password);
        return fresh.accessToken;
      })().finally(() => { this._tokenPromise = null; });
    }
    return this._tokenPromise;
  }

  _checkRateLimit() {
    if (Date.now() < this._rateLimitedUntil) {
      throw new VeluxRateLimit('VELUX API rate limit reached; waiting before retrying');
    }
  }

  _invalidateTokens() {
    try { this.setTokens(null); } catch (e) { /* settings unavailable */ }
  }

  /**
   * Run an authenticated request; on an auth failure (expired/revoked
   * token) drop the stored tokens and retry exactly once, which forces
   * a refresh or a fresh password login via getAccessToken().
   */
  async _withAuthRetry(fn) {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof VeluxInvalidAuth)) throw err;
      this._invalidateTokens();
      return fn();
    }
  }

  async _postForm(endpoint, fields) {
    return this._withAuthRetry(async () => {
      this._checkRateLimit();
      const token = await this.getAccessToken();
      const res = await this._fetch(`${API_URL}${endpoint}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams(fields).toString(),
      });
      return this._parseResponse(res, endpoint);
    });
  }

  async _parseResponse(res, endpoint) {
    const text = await res.text();
    if (res.status === 429) {
      // Netatmo/Velux throttling (error 26) usually clears in 30-60 min;
      // back off 5 minutes locally to avoid making it worse.
      this._rateLimitedUntil = Date.now() + 5 * 60 * 1000;
      throw new VeluxRateLimit(`VELUX API rate limit reached (${endpoint})`);
    }
    let raw = null;
    try { raw = JSON.parse(text); } catch (e) { /* below */ }
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        throw new VeluxInvalidAuth(`VELUX authentication failed (${endpoint}, HTTP ${res.status})`);
      }
      throw new VeluxError(`${endpoint} failed with status ${res.status}`);
    }
    if (!raw || typeof raw !== 'object') throw new VeluxError(`${endpoint} returned an invalid response`);
    const errors = raw.body && raw.body.errors;
    if (errors && errors.length) {
      throw new VeluxError(`${endpoint} errors: ${JSON.stringify(errors)}`);
    }
    return raw;
  }

  async getHomes() {
    const raw = await this._postForm('/api/homesdata', {});
    return parseHomesData(raw);
  }

  async getHomeStatus(homeId) {
    const raw = await this._postForm('/api/homestatus', { home_id: homeId });
    return parseHomeStatus(raw);
  }

  /** One homestatus call parsed for both covers and climate sensors. */
  async getStatusBundle(homeId) {
    const raw = await this._postForm('/api/homestatus', { home_id: homeId });
    return { modules: parseHomeStatus(raw), climate: parseClimateStatus(raw) };
  }

  /** Ask the gateway to open its local key-retrieval listener. */
  async triggerRetrieveKey(homeId, gatewayId) {
    this._checkRateLimit();
    const token = await this.getAccessToken();
    const payload = { home: { id: homeId, modules: [{ id: gatewayId, retrieve_key: true }] } };
    // NOTE: pyatmo turns a {"json": {...}} param into a raw JSON request
    // body (aiohttp json=), NOT a form field named "json". Sending it as
    // form data makes VELUX answer HTTP 400 (seen on a real KIX 300).
    const res = await this._fetch(`${API_URL}/api/setstate`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    let raw = null;
    try { raw = JSON.parse(text); } catch (e) { /* below */ }
    if (res.status === 429) {
      this._rateLimitedUntil = Date.now() + 5 * 60 * 1000;
      throw new VeluxRateLimit('VELUX API rate limit reached (retrieve_key)');
    }
    const message = retrieveKeyError(res.ok, res.status, raw);
    if (message) {
      const detail = raw && raw.error
        ? `: ${typeof raw.error === 'string' ? raw.error : JSON.stringify(raw.error)}`
        : '';
      throw new VeluxError(`VELUX ${message}${detail}`);
    }
  }

  async _sendSyncSetstate(homeId, modules, action) {
    try {
      return await this._withAuthRetry(async () => {
        this._checkRateLimit();
        const token = await this.getAccessToken();
        const payload = buildSetstatePayload(homeId, this.getTimezone(), modules);
        const res = await this._fetch(`${API_URL}/syncapi/v1/setstate`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        });
        return this._parseResponse(res, '/syncapi/v1/setstate');
      });
    } catch (err) {
      err.message = `${action} failed: ${friendlyError(err)}`;
      throw err;
    }
  }

  /**
   * Move a cover. For roof windows with signing keys the command is
   * signed (required for position > 0, harmless for 0, and includes the
   * rain override `force`). Without keys only unsigned commands are
   * sent, which Velux rejects for opening windows.
   */
  async setCoverPosition({ homeId, moduleId, bridgeId, position, isWindow, signing }) {
    const pos = Math.max(0, Math.min(100, Math.round(position)));
    if (isWindow && signing && signing.hashSignKey && signing.signKeyId) {
      if (signing.gatewayId && bridgeId && bridgeId !== signing.gatewayId) {
        throw new VeluxError(
          'This window belongs to a gateway that is not paired yet. '
          + 'Pair that gateway in the app settings (Apps → VELUX ACTIVE → Configure).',
        );
      }
      const [timestamp, baseNonce] = allocateNonces(
        Math.floor(Date.now() / 1000), this._lastTs, this._lastNonce,
      );
      this._lastTs = timestamp;
      this._lastNonce = baseNonce;
      const modules = buildSignedModules(
        [{ id: moduleId, position: pos }],
        timestamp, baseNonce, bridgeId, signing.signKeyId, signing.hashSignKey,
      );
      return this._sendSyncSetstate(homeId, modules, `Set window position to ${pos}%`);
    }
    if (isWindow && pos > 0) {
      throw new VeluxError(
        'Opening a roof window requires gateway pairing first (app settings → Pair gateway)',
      );
    }
    return this._sendSyncSetstate(
      homeId,
      [{ id: moduleId, bridge: bridgeId, target_position: pos }],
      `Set position to ${pos}%`,
    );
  }

  /** Stop all movements on a gateway (unsigned, as in reference). */
  async stopMovements({ homeId, bridgeId }) {
    return this._sendSyncSetstate(
      homeId,
      [{ id: bridgeId, stop_movements: 'all' }],
      'Stop command',
    );
  }
}

module.exports = {
  VeluxClient, VeluxError, VeluxInvalidAuth, VeluxRateLimit, API_URL, friendlyError,
};
