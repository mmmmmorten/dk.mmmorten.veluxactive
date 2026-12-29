'use strict';

/*
 * Parsing of VELUX homesdata / homestatus payloads and roof-window
 * detection, following Niek/ha-velux-active (MIT) cover.py / api.py.
 */

const WINDOW_NAME_KEYWORDS = ['window', 'vindue', 'fenetre', 'fenêtre', 'raam', 'fenster', 'finestra'];

function isWindowModule(mod) {
  const veluxType = String((mod && mod.velux_type) || '').toLowerCase();
  if (veluxType) return veluxType === 'window';
  const name = String((mod && mod.name) || '').toLowerCase();
  return WINDOW_NAME_KEYWORDS.some((kw) => name.includes(kw));
}

/**
 * homesdata raw -> [{ id, name, timezone, gateways:[{id,name}],
 *   covers:[{id,name,bridge,isWindow,veluxType}] }]
 * Covers are NXO modules (windows, blinds, shutters share the type).
 */
function parseHomesData(raw) {
  const homes = (raw && raw.body && Array.isArray(raw.body.homes)) ? raw.body.homes : [];
  return homes.map((home) => {
    const modules = Array.isArray(home.modules) ? home.modules : [];
    const rooms = new Map((home.rooms || []).map((r) => [r.id, r.name]));
    return {
      id: String(home.id),
      name: home.name || String(home.id),
      timezone: home.timezone || null,
      gateways: modules
        .filter((m) => m.type === 'NXG')
        .map((m) => ({ id: String(m.id), name: m.name || 'VELUX gateway' })),
      sensors: modules
        .filter((m) => m.type === 'NXS')
        .map((m) => ({
          id: String(m.id),
          name: m.name || 'VELUX indoor climate sensor',
          bridge: m.bridge ? String(m.bridge) : null,
          roomId: m.room_id ? String(m.room_id) : null,
          roomName: rooms.get(m.room_id) || null,
        })),
      covers: modules
        .filter((m) => m.type === 'NXO')
        .map((m) => ({
          id: String(m.id),
          name: m.name || String(m.id),
          bridge: m.bridge ? String(m.bridge) : null,
          veluxType: m.velux_type || null,
          isWindow: isWindowModule(m),
          roomName: rooms.get(m.room_id) || null,
        })),
    };
  }).filter((h) => h.covers.length > 0 || h.gateways.length > 0 || h.sensors.length > 0);
}

/** homestatus raw -> Map moduleId -> {currentPosition,targetPosition,reachable,veluxType,bridge} */
function parseHomeStatus(raw) {
  const home = raw && raw.body ? raw.body.home : null;
  const modules = home && Array.isArray(home.modules) ? home.modules : [];
  const out = new Map();
  for (const m of modules) {
    out.set(String(m.id), {
      currentPosition: typeof m.current_position === 'number' ? m.current_position : null,
      targetPosition: typeof m.target_position === 'number' ? m.target_position : null,
      reachable: m.reachable !== false,
      veluxType: m.velux_type || null,
      bridge: m.bridge ? String(m.bridge) : null,
      mode: m.mode || null,
    });
  }
  return out;
}

const FOOT_CANDLES_TO_LUX = 10.764;
const BATTERY_ALARM_STATES = ['low', 'very_low'];

function numOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * homestatus raw -> { rooms: Map roomId -> climate values,
 *                     modules: Map moduleId -> battery/reachable }
 * Climate measurements are reported per room (the NXS sensor's room):
 * temperature in tenths of a degree, co2 ppm, humidity %, lux (observed
 * to be foot-candles, converted like the reference), air_quality index.
 */
function parseClimateStatus(raw) {
  const home = raw && raw.body ? raw.body.home : null;
  const rooms = new Map();
  for (const room of (home && Array.isArray(home.rooms) ? home.rooms : [])) {
    if (!room || room.id == null) continue;
    const temperature = numOrNull(room.temperature);
    const lux = numOrNull(room.lux);
    rooms.set(String(room.id), {
      temperature: temperature == null ? null : temperature / 10,
      co2: numOrNull(room.co2),
      humidity: numOrNull(room.humidity),
      luminance: lux == null ? null : Math.round(lux * FOOT_CANDLES_TO_LUX),
      airQuality: numOrNull(room.air_quality),
    });
  }
  const modules = new Map();
  for (const m of (home && Array.isArray(home.modules) ? home.modules : [])) {
    if (!m || m.id == null) continue;
    const batteryPercent = numOrNull(m.battery_percent);
    modules.set(String(m.id), {
      batteryPercent: batteryPercent == null
        ? null : Math.max(0, Math.min(100, Math.round(batteryPercent))),
      batteryAlarm: BATTERY_ALARM_STATES.includes(String(m.battery_state || '').toLowerCase())
        || (batteryPercent != null && batteryPercent <= 20),
      reachable: m.reachable !== false,
    });
  }
  return { rooms, modules };
}

module.exports = {
  isWindowModule,
  parseHomesData,
  parseHomeStatus,
  parseClimateStatus,
  WINDOW_NAME_KEYWORDS,
  FOOT_CANDLES_TO_LUX,
};
