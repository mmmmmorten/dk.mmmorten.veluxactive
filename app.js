'use strict';

const Homey = require('homey');
const { VeluxClient, friendlyError } = require('./lib/velux-client');
const {
  migrateSigning, signingForGateway, withSigning,
} = require('./lib/signing-store');
const { resolveBridgeId } = require('./lib/signing');
const { retrieveSigningKey, NETCOM_PORT } = require('./lib/pairing');

const POLL_INTERVAL_MS = 60 * 1000;
const FAST_POLL_INTERVAL_MS = 5 * 1000;
const FAST_POLL_COUNT = 6;

class VeluxActiveApp extends Homey.App {
  async onInit() {
    this.devices = new Set();
    this.homes = [];
    this._pollTimer = null;
    this._fastPollsLeft = 0;
    this._polling = false;
    this._pairing = false;
    this._pairingError = null;

    this.client = new VeluxClient({
      getCredentials: () => ({
        username: this.homey.settings.get('username') || '',
        password: this.homey.settings.get('password') || '',
      }),
      getTokens: () => this.homey.settings.get('tokens') || null,
      setTokens: (tokens) => this.homey.settings.set('tokens', tokens),
      getTimezone: () => {
        try { return this.homey.clock.getTimezone(); } catch (e) { return 'Europe/Copenhagen'; }
      },
    });

    this.log('VELUX ACTIVE app initialized');
    this._schedulePoll(2000);
  }

  async onUninit() {
    if (this._pollTimer) clearTimeout(this._pollTimer);
  }

  registerDevice(device) {
    this.devices.add(device);
    this._schedulePoll(1000);
  }

  unregisterDevice(device) {
    this.devices.delete(device);
  }

  /** Legacy single-gateway signing entry (kept for compatibility). */
  getSigning() {
    return this.homey.settings.get('signing') || null;
  }

  /** All paired gateways: { [gatewayId]: signingEntry }, migrated. */
  getSigningByGateway() {
    return migrateSigning(
      this.homey.settings.get('signing') || null,
      this.homey.settings.get('signingByGateway') || null,
    );
  }

  getSigningForGateway(gatewayId) {
    return signingForGateway(this.getSigningByGateway(), gatewayId);
  }

  isConfigured() {
    return Boolean(this.homey.settings.get('username'));
  }

  async login(username, password) {
    await this.client.login(username, password);
    this.homey.settings.set('username', username);
    this.homey.settings.set('password', password);
    this.homes = await this.client.getHomes();
    this._schedulePoll(1000);
    return this.getStatus();
  }

  async getStatus() {
    const signingByGateway = this.getSigningByGateway();
    const pairedGatewayIds = Object.keys(signingByGateway);
    const signing = this.getSigning();
    let homes = this.homes;
    if (this.isConfigured() && homes.length === 0) {
      try { homes = await this.client.getHomes(); this.homes = homes; } catch (err) {
        return {
          configured: true,
          paired: pairedGatewayIds.length > 0,
          pairedGatewayIds,
          pairing: Boolean(this._pairing),
          pairingError: this._pairingError || null,
          error: friendlyError(err),
          homes: [],
        };
      }
    }
    return {
      configured: this.isConfigured(),
      username: this.homey.settings.get('username') || '',
      paired: pairedGatewayIds.length > 0,
      pairedGatewayIds,
      pairing: Boolean(this._pairing),
      pairingError: this._pairingError || null,
      pairedGatewayId: signing ? signing.gatewayId : null,
      gatewayHost: signing ? signing.gatewayHost : (this.homey.settings.get('gatewayHost') || ''),
      homes: homes.map((h) => ({
        id: h.id,
        name: h.name,
        gateways: h.gateways.map((g) => ({
          id: g.id, name: g.name, paired: pairedGatewayIds.includes(g.id),
        })),
        covers: h.covers.map((c) => ({ id: c.id, name: c.name, isWindow: c.isWindow })),
        sensors: (h.sensors || []).map((sensor) => ({
          id: sensor.id, name: sensor.name, roomName: sensor.roomName,
        })),
      })),
    };
  }

  /** Find gateway IP via Homey mDNS discovery (_netcom._tcp), if available. */
  discoverGatewayHost(gatewayId) {
    try {
      const strategy = this.homey.discovery.getStrategy('velux-netcom');
      const results = Object.values(strategy.getDiscoveryResults() || {});
      const target = String(gatewayId).toLowerCase();
      for (const result of results) {
        const txt = result.txt || {};
        const mac = String(txt.mac_address || '').toLowerCase();
        if (mac === target && String(txt.auth_version || '') !== '2' && result.address) {
          return { host: result.address, port: result.port || NETCOM_PORT };
        }
      }
    } catch (err) {
      this.log('mDNS discovery unavailable:', err.message);
    }
    return null;
  }

  /**
   * Full gateway pairing: cloud retrieve_key trigger, then local Netcom
   * key retrieval. The user must press the gateway button when its LED
   * blinks green; retrieveSigningKey waits for the listener to appear.
   */
  /**
   * Start pairing in the background and return immediately. Pairing can
   * take up to ~90 s (button press + local key retrieval), which exceeds
   * the Homey settings-page API timeout and surfaced as
   * "Network request failed" even though pairing continued. The settings
   * page polls getStatus() for pairing/pairingError/paired instead.
   */
  async pairGateway({ host, gatewayId } = {}) {
    if (this._pairing) return this.getStatus();
    this._pairing = true;
    this._pairingError = null;
    this._pairGatewayInternal({ host, gatewayId })
      .catch((err) => {
        this._pairingError = err.message;
        this.log('Gateway pairing failed:', err.message);
      })
      .finally(() => { this._pairing = false; });
    // Give the cloud trigger a moment so early errors (login, HTTP 400)
    // still surface synchronously in the settings page.
    await new Promise((r) => setTimeout(r, 3000));
    if (this._pairingError) throw new Error(this._pairingError);
    return this.getStatus();
  }

  async _pairGatewayInternal({ host, gatewayId } = {}) {
    if (!this.isConfigured()) throw new Error('Log in with your VELUX account first');
    if (this.homes.length === 0) this.homes = await this.client.getHomes();
    let home = null;
    let gateway = null;
    for (const h of this.homes) {
      const match = gatewayId
        ? h.gateways.find((g) => g.id === gatewayId)
        : h.gateways[0];
      if (match) { home = h; gateway = match; break; }
    }
    if (!gateway) {
      throw new Error(gatewayId
        ? 'The selected gateway was not found on this VELUX account. Log in again and retry.'
        : 'No VELUX gateway found on this account. Check that the gateway is set up in the VELUX app.');
    }

    let target = null;
    const storedSigning = this.getSigningForGateway(gateway.id);
    const manualHost = (host
      || (storedSigning && storedSigning.gatewayHost)
      || (!gatewayId ? this.homey.settings.get('gatewayHost') : '')
      || '').trim();
    if (manualHost) target = { host: manualHost, port: NETCOM_PORT };
    else target = this.discoverGatewayHost(gateway.id);

    await this.client.triggerRetrieveKey(home.id, gateway.id);
    this.log('retrieve_key triggered; waiting for gateway button press / listener');

    if (!target) {
      // Give mDNS a few seconds after the trigger, then fail with guidance.
      for (let i = 0; i < 5 && !target; i += 1) {
        await new Promise((r) => setTimeout(r, 2000)); // eslint-disable-line no-await-in-loop
        target = this.discoverGatewayHost(gateway.id);
      }
    }
    if (!target) {
      throw new Error(
        'Could not find the gateway on the local network via mDNS. '
        + 'Enter the gateway IP address manually and try again '
        + '(press the gateway button when the LED blinks green).',
      );
    }

    const keys = await retrieveSigningKey({
      host: target.host,
      port: target.port,
      timeoutMs: 90000,
    });
    // Store keys per gateway; never log them. The legacy single-key
    // setting is kept in sync for rollback compatibility.
    const entry = {
      signKeyId: keys.signKeyId,
      hashSignKey: keys.hashSignKey,
      gatewayId: gateway.id,
      gatewayHost: target.host,
    };
    this.homey.settings.set('signingByGateway', withSigning(this.getSigningByGateway(), entry));
    this.homey.settings.set('signing', entry);
    this.homey.settings.set('gatewayHost', target.host);
    this.log('Gateway pairing succeeded');
    return this.getStatus();
  }

  async forget() {
    this.homey.settings.set('tokens', null);
    this.homey.settings.set('signing', null);
    this.homey.settings.set('signingByGateway', null);
    this.homey.settings.set('gatewayHost', '');
    this.homey.settings.set('password', '');
    this.homes = [];
    return this.getStatus();
  }

  async listCovers(isWindow) {
    if (!this.isConfigured()) {
      throw new Error('Log in with your VELUX account first (app settings: Apps → VELUX ACTIVE → Configure).');
    }
    if (this.homes.length === 0) this.homes = await this.client.getHomes();
    const devices = [];
    for (const home of this.homes) {
      const gatewayIds = home.gateways.map((g) => g.id);
      for (const cover of home.covers) {
        if (cover.isWindow !== isWindow) continue;
        devices.push({
          name: cover.name,
          data: { id: cover.id },
          store: {
            homeId: home.id,
            moduleId: cover.id,
            bridgeId: resolveBridgeId(cover.bridge, gatewayIds),
            gatewayIds,
            isWindow: cover.isWindow,
          },
        });
      }
    }
    return devices;
  }

  async listSensors() {
    if (!this.isConfigured()) {
      throw new Error('Log in with your VELUX account first (app settings: Apps → VELUX ACTIVE → Configure).');
    }
    if (this.homes.length === 0) this.homes = await this.client.getHomes();
    const devices = [];
    for (const home of this.homes) {
      const gatewayIds = home.gateways.map((g) => g.id);
      for (const sensor of home.sensors || []) {
        devices.push({
          name: sensor.roomName ? `${sensor.name} (${sensor.roomName})` : sensor.name,
          data: { id: sensor.id },
          store: {
            homeId: home.id,
            moduleId: sensor.id,
            roomId: sensor.roomId,
            bridgeId: resolveBridgeId(sensor.bridge, gatewayIds),
            gatewayIds,
            isSensor: true,
          },
        });
      }
    }
    return devices;
  }

  async setCoverPosition(device, position) {
    const store = device.getStore();
    const bridgeId = store.bridgeId
      || resolveBridgeId(null, store.gatewayIds || []);
    await this.client.setCoverPosition({
      homeId: store.homeId,
      moduleId: store.moduleId,
      bridgeId,
      position,
      isWindow: store.isWindow,
      signing: this.getSigningForGateway(bridgeId),
    });
    this._fastPollsLeft = FAST_POLL_COUNT;
    this._schedulePoll(FAST_POLL_INTERVAL_MS);
  }

  async stopCover(device) {
    const store = device.getStore();
    const bridgeId = store.bridgeId || resolveBridgeId(null, store.gatewayIds || []);
    if (!bridgeId) throw new Error('Could not determine which gateway this device belongs to.');
    await this.client.stopMovements({ homeId: store.homeId, bridgeId });
    this._fastPollsLeft = FAST_POLL_COUNT;
    this._schedulePoll(FAST_POLL_INTERVAL_MS);
  }

  _schedulePoll(delayMs) {
    if (this._pollTimer) clearTimeout(this._pollTimer);
    this._pollTimer = setTimeout(() => {
      this._poll().catch((err) => this.error('Poll failed:', err.message));
    }, delayMs);
  }

  async _poll() {
    if (this._polling) return;
    this._polling = true;
    try {
      if (this.isConfigured() && this.devices.size > 0) {
        if (this.homes.length === 0) this.homes = await this.client.getHomes();
        const homeIds = [...new Set([...this.devices].map((d) => d.getStore().homeId))];
        for (const homeId of homeIds) {
          try {
            const bundle = await this.client.getStatusBundle(homeId); // eslint-disable-line no-await-in-loop
            for (const device of this.devices) {
              const store = device.getStore();
              if (store.homeId !== homeId) continue;
              if (store.isSensor) {
                device.updateFromClimate(
                  store.roomId ? bundle.climate.rooms.get(store.roomId) : null,
                  bundle.climate.modules.get(store.moduleId),
                );
              } else {
                const moduleStatus = bundle.modules.get(store.moduleId);
                if (moduleStatus) device.updateFromStatus(moduleStatus);
              }
            }
          } catch (err) {
            // One unreachable home/gateway must not block the others;
            // the next poll retries. Devices keep their last state.
            this.log('Status poll failed for one home:', friendlyError(err));
          }
        }
      }
    } finally {
      this._polling = false;
      if (this._fastPollsLeft > 0) {
        this._fastPollsLeft -= 1;
        this._schedulePoll(FAST_POLL_INTERVAL_MS);
      } else {
        this._schedulePoll(POLL_INTERVAL_MS);
      }
    }
  }
}

module.exports = VeluxActiveApp;
