'use strict';
const CoverDriver = require('../../lib/cover-driver');
class BlindsDriver extends CoverDriver {
  get isWindow() { return false; }
}
module.exports = BlindsDriver;
