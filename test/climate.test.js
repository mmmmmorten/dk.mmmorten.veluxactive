'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { parseHomesData, parseClimateStatus } = require('../lib/topology');

// Fixture shapes follow Niek/ha-velux-active tests/test_api_climate_status.py.
const homesRaw = {
  body: {
    homes: [{
      id: 'home1', name: 'Hjem', timezone: 'Europe/Copenhagen',
      rooms: [{ id: 'room1', name: 'Bathroom' }, { id: 'room2', name: 'Bedroom' }],
      modules: [
        { id: 'gw1', type: 'NXG', name: 'Gateway' },
        { id: 'nxs1', type: 'NXS', name: 'Indoor sensor', bridge: 'gw1', room_id: 'room1' },
        { id: 'nxd1', type: 'NXD', name: 'Departure switch', bridge: 'gw1' },
        { id: 'w1', type: 'NXO', name: 'Roof window', bridge: 'gw1', velux_type: 'window', room_id: 'room1' },
      ],
    }],
  },
};

const statusRaw = {
  body: {
    home: {
      rooms: [
        {
          id: 'room1', temperature: 275, co2: 523, humidity: 71, lux: 10, air_quality: 4,
        },
        { id: 'room2', temperature: 261, co2: 612 },
      ],
      modules: [
        {
          id: 'nxs1', type: 'NXS', battery_level: 3908, battery_percent: 59,
          battery_state: 'medium', reachable: true,
        },
        {
          id: 'nxs2', type: 'NXS', battery_percent: 12, battery_state: 'low', reachable: false,
        },
      ],
    },
  },
};

test('homesdata lists NXS sensors with room, not NXD/NXO', () => {
  const homes = parseHomesData(homesRaw);
  assert.strictEqual(homes[0].sensors.length, 1);
  assert.deepStrictEqual(homes[0].sensors[0], {
    id: 'nxs1', name: 'Indoor sensor', bridge: 'gw1', roomId: 'room1', roomName: 'Bathroom',
  });
  assert.strictEqual(homes[0].covers.length, 1);
});

test('climate status converts temperature tenths and foot-candles to lux', () => {
  const { rooms, modules } = parseClimateStatus(statusRaw);
  const room = rooms.get('room1');
  assert.strictEqual(room.temperature, 27.5);
  assert.strictEqual(room.co2, 523);
  assert.strictEqual(room.humidity, 71);
  assert.strictEqual(room.luminance, 108); // 10 fc * 10.764, rounded
  assert.strictEqual(room.airQuality, 4);
  // Missing fields stay null instead of breaking the device update.
  assert.strictEqual(rooms.get('room2').humidity, null);
  assert.strictEqual(rooms.get('room2').luminance, null);

  assert.strictEqual(modules.get('nxs1').batteryPercent, 59);
  assert.strictEqual(modules.get('nxs1').batteryAlarm, false);
  assert.strictEqual(modules.get('nxs1').reachable, true);
  assert.strictEqual(modules.get('nxs2').batteryAlarm, true);
  assert.strictEqual(modules.get('nxs2').reachable, false);
});

test('climate status tolerates empty payloads', () => {
  const { rooms, modules } = parseClimateStatus({});
  assert.strictEqual(rooms.size, 0);
  assert.strictEqual(modules.size, 0);
});
