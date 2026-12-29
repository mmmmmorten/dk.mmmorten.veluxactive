'use strict';

module.exports = {
  async getStatus({ homey }) {
    return homey.app.getStatus();
  },
  async login({ homey, body }) {
    const { username, password } = body || {};
    if (!username || !password) throw new Error('Email and password are required');
    return homey.app.login(username.trim(), password);
  },
  async pairGateway({ homey, body }) {
    return homey.app.pairGateway({
      host: body && body.host ? String(body.host).trim() : '',
      gatewayId: body && body.gatewayId ? String(body.gatewayId) : '',
    });
  },
  async forget({ homey }) {
    return homey.app.forget();
  },
};
