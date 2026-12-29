'use strict';

const Homey = require('homey');

/**
 * Shared device logic for roof windows and blinds/shutters.
 * Homey windowcoverings_set is 0..1 where 1 = fully open, matching
 * VELUX target_position 0..100 where 100 = fully open.
 */
class CoverDevice extends Homey.Device {
  async onInit() {
    this.registerCapabilityListener('windowcoverings_set', async (value) => {
      const position = Math.round(value * 100);
      await this.homey.app.setCoverPosition(this, position);
      await this.setCapabilityValue('windowcoverings_state',
        position === 0 ? 'idle' : 'up').catch(() => {});
    });
    this.registerCapabilityListener('windowcoverings_state', async (value) => {
      if (value === 'up') await this.homey.app.setCoverPosition(this, 100);
      else if (value === 'down') await this.homey.app.setCoverPosition(this, 0);
      else if (value === 'idle') await this.homey.app.stopCover(this);
    });
    this.homey.app.registerDevice(this);
    this.log('Device initialized:', this.getName());
  }

  async onDeleted() {
    this.homey.app.unregisterDevice(this);
  }

  updateFromStatus(status) {
    if (status.currentPosition != null) {
      this.setCapabilityValue('windowcoverings_set', status.currentPosition / 100)
        .catch((err) => this.error(err));
    }
    let state = 'idle';
    if (status.currentPosition != null && status.targetPosition != null
      && status.currentPosition !== status.targetPosition) {
      state = status.targetPosition > status.currentPosition ? 'up' : 'down';
    }
    this.setCapabilityValue('windowcoverings_state', state).catch((err) => this.error(err));
    if (status.reachable === false) {
      this.setUnavailable('VELUX device unreachable').catch(() => {});
    } else {
      this.setAvailable().catch(() => {});
    }
  }
}

module.exports = CoverDevice;
