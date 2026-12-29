'use strict';

const Homey = require('homey');

/**
 * Shared driver logic for roof windows and blinds/shutters.
 * Pairing: VELUX account login (skipped automatically when already
 * logged in via the app settings), then the device list. Gateway
 * pairing for opening roof windows happens in the app settings,
 * because it needs the physical gateway button.
 */
class CoverDriver extends Homey.Driver {
  /** Override in subclass: true for roof windows, false for blinds. */
  get isWindow() { return true; }

  /** Devices offered in the pairing list; sensor driver overrides. */
  async listDevices() { return this.homey.app.listCovers(this.isWindow); }

  async onPair(session) {
    session.setHandler('login', async (data) => {
      const username = String((data && data.username) || '').trim();
      const password = String((data && data.password) || '');
      if (!username || !password) {
        throw new Error('Enter your VELUX account e-mail and password.');
      }
      await this.homey.app.login(username, password);
      return true;
    });
    session.setHandler('list_devices', async () => this.listDevices());
    session.setHandler('showView', async (viewId) => {
      // Already logged in (e.g. via app settings): skip the login view.
      if (viewId === 'login_credentials' && this.homey.app.isConfigured()) {
        await session.showView('list_devices');
      }
    });
  }

  async onRepair(session) {
    session.setHandler('login', async (data) => {
      const username = String((data && data.username) || '').trim();
      const password = String((data && data.password) || '');
      if (!username || !password) {
        throw new Error('Enter your VELUX account e-mail and password.');
      }
      await this.homey.app.login(username, password);
      return true;
    });
  }

  async onPairListDevices() {
    return this.listDevices();
  }
}

module.exports = CoverDriver;
