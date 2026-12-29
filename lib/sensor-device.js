'use strict';

const Homey = require('homey');

/**
 * VELUX indoor climate sensor (NXS). Measurements are reported per room
 * in homestatus; battery/reachable per module. Values are polled by the
 * app (about once a minute) and pushed here via updateFromClimate().
 */
class SensorDevice extends Homey.Device {
  async onInit() {
    this.homey.app.registerDevice(this);
    this.log('Climate sensor initialized:', this.getName());
  }

  async onDeleted() {
    this.homey.app.unregisterDevice(this);
  }

  _set(capability, value) {
    if (value == null || !this.hasCapability(capability)) return;
    this.setCapabilityValue(capability, value).catch((err) => this.error(err));
  }

  updateFromClimate(room, moduleStatus) {
    if (room) {
      this._set('measure_temperature', room.temperature);
      this._set('measure_humidity', room.humidity);
      this._set('measure_co2', room.co2);
      this._set('measure_luminance', room.luminance);
      this._set('measure_air_quality', room.airQuality);
    }
    if (moduleStatus) {
      this._set('measure_battery', moduleStatus.batteryPercent);
      this._set('alarm_battery', moduleStatus.batteryAlarm);
      if (moduleStatus.reachable === false) {
        this.setUnavailable('VELUX climate sensor unreachable').catch(() => {});
      } else {
        this.setAvailable().catch(() => {});
      }
    }
  }
}

module.exports = SensorDevice;
