'use strict';
const CoverDriver = require('../../lib/cover-driver');
class RoofWindowDriver extends CoverDriver {
  get isWindow() { return true; }
}
module.exports = RoofWindowDriver;
