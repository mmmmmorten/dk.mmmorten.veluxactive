'use strict';
const CoverDriver = require('../../lib/cover-driver');
class ClimateSensorDriver extends CoverDriver {
  async listDevices() { return this.homey.app.listSensors(); }
}
module.exports = ClimateSensorDriver;
