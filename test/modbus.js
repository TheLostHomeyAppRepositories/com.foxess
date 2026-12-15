/*
Copyright 2025 - 2026, Robin de Gruijter (rmdegruijter@gmail.com)

This file is part of com.foxess.

com.foxess is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

com.foxess is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with com.foxess.  If not, see <http://www.gnu.org/licenses/>.
*/

'use strict';

/*
 * The local Modbus drivers outside Homey: manifests against the point map, Flow card filters, and
 * per driver pairing from the mDNS list, a first start and poll, and the Flow card controls, against
 * a fake Modbus TCP server with synthetic registers.
 */

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
const en = JSON.parse(fs.readFileSync(path.join(ROOT, 'locales', 'en.json'), 'utf8'));
const DRIVERS = ['inverter_modbus', 'battery_modbus', 'meter_modbus', 'charger_modbus'];

const failures = [];
const check = (condition, message) => {
  if (!condition) failures.push(message);
};

// --- a stubbed homey -----------------------------------------------------------------------

const discoveryResults = {};
const ModbusPool = require('../lib/ModbusPool');

const homey = {
  manifest,
  __: (key, tokens = {}) => {
    const text = key.split('.').reduce((node, part) => node?.[part], en) ?? key;
    return String(text).replace(/__(\w+)__/g, (match, token) => String(tokens[token] ?? match));
  },
  i18n: { getLanguage: () => 'en' },
  // timers are driven by the test itself
  setTimeout: () => ({}),
  clearTimeout() {},
  setInterval: () => ({}),
  clearInterval() {},
  on() {},
  removeListener() {},
  emit() {},
  settings: { get: () => undefined, set() {} },
  notifications: { createNotification: async () => {} },
  flow: {
    getActionCard: () => ({
      registerRunListener() {
        return this;
      },
    }),
    getDeviceTriggerCard: () => ({ trigger: async () => {} }),
  },
  cloud: { getLocalAddress: async () => '10.255.255.1:80' },
  app: { pool: new ModbusPool() },
};

class SimpleClass {

  log() {}

}

class Device extends SimpleClass {

  constructor({ driver, offer }) {
    super();
    this.homey = homey;
    this.driver = driver;
    this.data = offer.data;
    this.settings = { ...offer.settings };
    this.store = structuredClone(offer.store || {});
    this.values = Object.fromEntries((offer.capabilities || driver.manifest.capabilities).map((id) => [id, null]));
    this.energy = driver.manifest.energy ?? null;
    this.available = true;
    this.migrations = [];
    this.problems = [];
  }

  getName() {
    return this.driver.id;
  }

  getData() {
    return this.data;
  }

  getSettings() {
    return this.settings;
  }

  getSetting(key) {
    return this.settings[key];
  }

  async setSettings(settings) {
    Object.assign(this.settings, settings);
  }

  hasCapability(id) {
    return id in this.values;
  }

  getCapabilities() {
    return Object.keys(this.values);
  }

  getCapabilityValue(id) {
    return this.values[id] ?? null;
  }

  async addCapability(id) {
    this.migrations.push(`+${id}`);
    this.values[id] = null;
  }

  async removeCapability(id) {
    this.migrations.push(`-${id}`);
    delete this.values[id];
  }

  // throws without options of its own, as Homey does (homey-app-development skill, section 18)
  getCapabilityOptions(id) {
    if (!this.options?.[id]) throw new Error(`Invalid Capability: ${id}`);
    return this.options[id];
  }

  async setCapabilityOptions(id, options) {
    this.options = { ...this.options, [id]: options };
  }

  getEnergy() {
    return this.energy;
  }

  async setEnergy(energy) {
    this.energy = energy;
  }

  async setCapabilityValue(id, value) {
    if (!(id in this.values)) throw new Error(`Invalid Capability: ${id}`);
    this.values[id] = value;
  }

  getStoreValue(key) {
    return this.store[key] ?? null;
  }

  async setStoreValue(key, value) {
    this.store[key] = value;
  }

  getAvailable() {
    return this.available;
  }

  async setAvailable() {
    this.available = true;
  }

  async setUnavailable(message) {
    this.available = false;
    this.problems.push(`unavailable: ${message}`);
  }

  async setWarning(message) {
    this.warning = message;
  }

  registerMultipleCapabilityListener(capabilities, listener) {
    this.listeners = [...(this.listeners || []), { capabilities, listener }];
  }

  registerCapabilityListener() {}

  error(...args) {
    this.problems.push(`error: ${args.map((arg) => arg?.message ?? arg).join(' ')}`);
  }

}

class Driver extends SimpleClass {

  error() {}

}

// require('homey') in app code gets the stub
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function resolve(request, ...rest) {
  if (request === 'homey') return 'homey-stub';
  return originalResolve.call(this, request, ...rest);
};
require.cache['homey-stub'] = {
  id: 'homey-stub',
  filename: 'homey-stub',
  loaded: true,
  exports: {
    App: SimpleClass, Device, Driver, SimpleClass,
  },
};

const brand = require('../lib/modbusBrand');

// --- a fake Modbus TCP server --------------------------------------------------------------

/** Synthetic registers: small numbers, a connected meter (38801), a valid SoC window (46609-46611). */
const FIXED = {
  38801: 1, 46609: 10, 46610: 100, 46611: 15,
};
const word = (address) => FIXED[address] ?? (address * 37) % 400;

/**
 * Answers 0x03 from `holding` (else word()); 0x06 and 0x10 write into it and are logged in `writes`.
 * A read starting at an address in `refused` gets exception 0x02, as does one at
 * `staleAddress` on the connection numbered `staleConnection`.
 */
const serve = () => new Promise((resolve) => {
  const holding = {
    writes: [], refused: new Set(), connections: 0, staleConnection: 0, staleAddress: null,
  };
  const server = net.createServer((socket) => {
    holding.connections += 1;
    const connection = holding.connections;
    socket.on('error', () => {});
    socket.on('data', (frame) => {
      // `onlyUnit`: another unit id gets no answer, as an H1 that answers 247 alone (assumed)
      if (holding.onlyUnit && frame.readUInt8(6) !== holding.onlyUnit) return;
      const fc = frame.readUInt8(7);
      const address = frame.readUInt16BE(8);
      if (fc === 0x06 || fc === 0x10) {
        const words = fc === 0x06 ? [frame.readUInt16BE(10)]
          : Array.from({ length: frame.readUInt16BE(10) }, (_, i) => frame.readUInt16BE(13 + i * 2));
        words.forEach((value, i) => {
          holding[address + i] = value;
        });
        holding.writes.push([address, ...words]);
        const reply = Buffer.from(frame.subarray(0, 12));
        reply.writeUInt16BE(6, 4);
        socket.write(reply);
        return;
      }
      if (holding.refused.has(address) || (connection === holding.staleConnection && address === holding.staleAddress)) {
        const reply = Buffer.from(frame.subarray(0, 9));
        reply.writeUInt16BE(3, 4);
        reply.writeUInt8(0x83, 7);
        reply.writeUInt8(0x02, 8);
        socket.write(reply);
        return;
      }
      const count = frame.readUInt16BE(10);
      const reply = Buffer.alloc(9 + count * 2);
      frame.copy(reply, 0, 0, 4);
      reply.writeUInt16BE(3 + count * 2, 4);
      reply.writeUInt8(frame.readUInt8(6), 6);
      reply.writeUInt8(0x03, 7);
      reply.writeUInt8(count * 2, 8);
      for (let i = 0; i < count; i += 1) reply.writeUInt16BE(holding[address + i] ?? word(address + i), 9 + i * 2);
      socket.write(reply);
    });
  });
  server.listen(0, '127.0.0.1', () => resolve({ server, holding, port: server.address().port }));
});

const loadDriver = (id) => {
  const DriverClass = require(path.join(ROOT, 'drivers', id, 'driver.js')); // eslint-disable-line import/no-dynamic-require, global-require
  const driver = new DriverClass();
  driver.homey = homey;
  driver.id = id;
  driver.manifest = manifest.drivers.find((item) => item.id === id);
  driver.getDevices = () => [];
  driver.getDiscoveryStrategy = () => ({ getDiscoveryResults: () => discoveryResults[id] || {} });
  return driver;
};

// --- checks without a server ---------------------------------------------------------------

/** Every Modbus driver manifest lists exactly the point map's capabilities, in its order. */
const manifests = () => {
  for (const id of DRIVERS) {
    const listed = manifest.drivers.find((item) => item.id === id).capabilities;
    const mapped = Object.keys(brand.pointMap[id].capabilities);
    check(JSON.stringify(listed) === JSON.stringify(mapped), `${id}: manifest and point map disagree\n  manifest: ${listed}\n  map:      ${mapped}`);
  }
};

/**
 * A Flow card's device filter only names drivers that exist, and Modbus drivers that carry its
 * capability (the cloud drivers add theirs at pairing).
 */
const flowFilters = () => {
  const drivers = new Map(manifest.drivers.map((driver) => [driver.id, driver.capabilities]));
  for (const [kind, cards] of Object.entries(manifest.flow)) {
    for (const card of cards) {
      for (const arg of (card.args || []).filter((item) => item.type === 'device' && item.filter)) {
        const params = new URLSearchParams(arg.filter);
        const capability = params.get('capabilities');
        for (const id of (params.get('driver_id') || '').split('|').filter(Boolean)) {
          check(drivers.has(id), `${kind}.${card.id}: no driver ${id}`);
          if (capability && DRIVERS.includes(id)) check(drivers.get(id).includes(capability), `${kind}.${card.id}: ${id} has no ${capability}`);
        }
      }
    }
  }
};

// --- pairing, first start and controls -----------------------------------------------------

/** What a Flow card does per driver, and the registers it should write. */
const CONTROLS = {
  inverter_modbus: { run: (device) => device.setExportLimit(150), writes: [[46616, 0, 150]] },
  battery_modbus: { run: (device) => device.setSocLimits({ min: 20, ongrid: 30 }), writes: [[46609, 20], [46611, 30]] },
};

/** Let the poll that startPolling() began finish. */
const settle = async (device) => {
  while (device.polling) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
};

const devices = async () => {
  const { server, holding, port } = await serve();
  try {
    for (const id of DRIVERS) {
      discoveryResults[id] = { [`mdns-${id}`]: { id: `mdns-${id}`, address: '127.0.0.1', port: String(port) } };
      const driver = loadDriver(id);
      await driver.onInit(); // eslint-disable-line no-await-in-loop
      const offers = await driver.onPairListDevices(); // eslint-disable-line no-await-in-loop
      check(offers.length === 1, `${id}: ${offers.length} unit(s) offered`);
      const [offer] = offers;
      if (!offer) continue;
      if (driver.definition.detect) check(Array.isArray(offer.capabilities) && offer.store.detected, `${id}: paired without its detected capabilities`);
      check(offer.settings.deviceSn, `${id}: paired without a serial number`);

      const DeviceClass = require(path.join(ROOT, 'drivers', id, 'device.js')); // eslint-disable-line import/no-dynamic-require, global-require
      const device = new DeviceClass({ driver, offer });
      await device.onInit(); // eslint-disable-line no-await-in-loop
      await settle(device); // eslint-disable-line no-await-in-loop
      check(!device.migrations.length, `${id}: migrated right after pairing (${device.migrations.join(' ')})`);
      check(device.available && !device.problems.length, `${id}: ${device.problems.join('; ')}`);
      const read = device.getCapabilities().filter((capability) => device.getCapabilityValue(capability) !== null);
      check(read.length > 0, `${id}: no capability got a value`);

      const control = CONTROLS[id];
      if (control) {
        holding.writes.length = 0;
        const error = await control.run(device).then(() => null, (thrown) => thrown.message); // eslint-disable-line no-await-in-loop
        check(error === null, `${id}: control refused (${error})`);
        for (const expected of control.writes) {
          check(holding.writes.some((written) => JSON.stringify(written) === JSON.stringify(expected)),
            `${id}: no write ${expected} (${JSON.stringify(holding.writes)})`);
        }
      }
      device.stopPolling();
      device.release();
    }
  } finally {
    server.close();
  }
};

// --- review fixes --------------------------------------------------------------------------

/** A device of `id` paired from the mDNS list and started, as in devices(). */
const pairDevice = async (id, port, { txt, paired = [] } = {}) => {
  discoveryResults[id] = {
    [`mdns-${id}`]: {
      id: `mdns-${id}`, address: '127.0.0.1', port: String(port), ...(txt ? { txt } : {}),
    },
  };
  const driver = loadDriver(id);
  driver.getDevices = () => paired;
  await driver.onInit();
  const [offer] = await driver.onPairListDevices();
  if (!offer) return { driver };
  const DeviceClass = require(path.join(ROOT, 'drivers', id, 'device.js')); // eslint-disable-line import/no-dynamic-require, global-require
  const device = new DeviceClass({ driver, offer });
  await device.onInit();
  await settle(device);
  return { driver, device, offer };
};

const done = (device) => {
  device.stopPolling();
  device.release();
};

const remoteWrites = (holding) => holding.writes.filter(([address]) => [46001, 46002, 46003].includes(address));

/** A force mode the inverter runs by itself (49203 = 6) is shown, not taken over. */
const externalForceMode = async (port, holding) => {
  const { device } = await pairDevice('battery_modbus', port);
  holding[49203] = 6;
  await device.poll();
  check(device.getCapabilityValue('target_power_mode') === 'force_charge', `battery_modbus: 49203 = 6 shows ${device.getCapabilityValue('target_power_mode')}`);
  holding.writes.length = 0;
  await device.keepAlive();
  check(remoteWrites(holding).length === 0, `battery_modbus: keep-alive took over the inverter's force mode (${JSON.stringify(holding.writes)})`);

  // the user's force mode is kept alive, and ends with the user's next mode
  await device.setControl({ target_power_mode: 'force_charge' });
  check(device.getStoreValue('remoteMode') === 'force_charge', 'battery_modbus: the user\'s force mode is not noted');
  holding.writes.length = 0;
  await device.keepAlive();
  check(remoteWrites(holding).some(([address, value]) => address === 46001 && value === 7), 'battery_modbus: the user\'s force mode is not kept alive');
  await device.setControl({ target_power_mode: 'self_use' });
  holding.writes.length = 0;
  await device.keepAlive();
  check(remoteWrites(holding).length === 0, 'battery_modbus: keep-alive after the user left the force mode');
  delete holding[49203];
  done(device);
};

/** No write for longer than the watchdog: a changed value is the device's own reset, not an override. */
const watchdogLapse = async (port, holding) => {
  const { device } = await pairDevice('battery_modbus', port);
  await device.setControl({ target_power_mode: 'homey', target_power: 1000 });
  device.controlEndedAt = 0;
  // as after a restart, or keep-alives that failed for longer than the watchdog
  device.writeTimes = {};
  holding[46001] = 0;
  await device.poll();
  check(!device.getStoreValue('controlOverridden'), 'battery_modbus: a lapsed remote control latched the override');
  holding.writes.length = 0;
  await device.keepAlive();
  check(remoteWrites(holding).some(([address, value]) => address === 46001 && value === 7), 'battery_modbus: no rewrite after a lapse');

  // within the watchdog, another value is another writer
  device.controlEndedAt = 0;
  holding[46001] = 1;
  await device.poll();
  check(device.getStoreValue('controlOverridden') === true, 'battery_modbus: another writer within the watchdog not seen');
  delete holding[46001];
  await device.setControl({ target_power_mode: 'self_use' });
  done(device);
};

/** A user write during a keep-alive comes after it, so remote control stays off. */
const keepAliveQueue = async (port, holding) => {
  const { device } = await pairDevice('battery_modbus', port);
  await device.setControl({ target_power_mode: 'force_discharge' });
  holding.writes.length = 0;
  await Promise.all([device.keepAlive(), device.setControl({ target_power_mode: 'self_use' })]);
  const enables = holding.writes.filter(([address]) => address === 46001).map(([, value]) => value);
  check(enables[enables.length - 1] === 0, `battery_modbus: remote control left on by a keep-alive (${JSON.stringify(holding.writes)})`);
  done(device);
};

/** The solar side stays at a restart's detection, and a repair that changes it continues the counter. */
const solarSide = async (port, holding) => {
  const { device } = await pairDevice('inverter_modbus', port);
  const side = device.detected.solarSide;
  check(side === 'dc', `inverter_modbus: paired with solar side ${side}`);
  const before = device.getCapabilityValue('meter_power');
  // dropping the battery's tiles waits on homey.setTimeout, which the stub never runs
  device.migrate = async () => false;
  // no battery (any more): only a repair may move the counter to the AC side
  Object.assign(holding, { 37002: 0 });
  for (let address = 39605; address < 39613; address += 1) holding[address] = 0;
  device.detectionDone = false;
  await device.runDetection();
  check(device.detected.solarSide === 'dc', `inverter_modbus: a restart moved the solar side to ${device.detected.solarSide}`);
  await device.adoptUnit('');
  await device.runDetection();
  check(device.detected.solarSide === 'ac', `inverter_modbus: a repair kept the solar side ${device.detected.solarSide}`);
  await device.poll();
  const after = device.getCapabilityValue('meter_power');
  check(typeof before === 'number' && Math.abs(after - before) < 0.01, `inverter_modbus: meter_power jumped from ${before} to ${after} on the side change`);
  for (let address = 37002; address < 39613; address += 1) delete holding[address];
  done(device);
};

/** A repair to a unit that does not answer opens the address form with the reason, not "done". */
const repairFailure = async (port) => {
  const { driver, device } = await pairDevice('battery_modbus', port);
  const handlers = {};
  const shown = [];
  const session = {
    setHandler: (event, handler) => {
      handlers[event] = handler;
    },
    showView: async (view) => {
      shown.push(view);
    },
  };
  driver.onRepair(session, device);
  handlers.list_devices_selection([{ data: { id: 'repair:gone', discoveryId: null }, settings: { host: '127.0.0.1', port: 1, unitId: 1 } }]);
  await handlers.showView('route');
  check(shown.join() === 'repair_manual', `repair: showed ${shown.join()} after a failed unit`);
  const fields = await handlers.manual_fields();
  check(fields.error && fields.endpoint?.port === 1, `repair: the address form got ${JSON.stringify(fields)}`);
  done(device);
};

/** A unit paired under another id (manual entry) is not offered again when mDNS sees it. */
const pairedBySerial = async (port) => {
  const { device } = await pairDevice('meter_modbus', port);
  const { offer } = await pairDevice('meter_modbus', port, { paired: [device] });
  check(!offer, 'meter_modbus: a paired unit was offered again under its mDNS id');
  done(device);
};

/** The unit id an mDNS announcement names. */
const announcedUnitId = () => {
  const driver = loadDriver('charger_modbus');
  check(driver.endpointOf({ address: '10.0.0.2', port: '502', txt: { MODBUS_ID: '3' } }).unitId === 3, 'charger_modbus: TXT MODBUS_ID ignored');
  check(driver.endpointOf({ address: '10.0.0.2', port: '502' }).unitId === 1, 'charger_modbus: no default unit id');
};

/** A refused setting puts the ones already written back. */
const settingsRollback = async (port, holding) => {
  const { device } = await pairDevice('charger_modbus', port);
  device.values.evcharger_charging_state = 'plugged_in';
  holding.writes.length = 0;
  const error = await device.onSettings({
    oldSettings: { phaseSwitching: false, workMode: '0' },
    newSettings: { phaseSwitching: true, workMode: '1' },
    changedKeys: ['phaseSwitching', 'workMode'],
  }).then(() => null, (thrown) => thrown);
  check(error, 'charger_modbus: workMode written with a cable plugged in');
  check(JSON.stringify(holding.writes) === JSON.stringify([[0x300a, 1], [0x300a, 0]]), `charger_modbus: phaseSwitching not restored (${JSON.stringify(holding.writes)})`);
  done(device);
};

/** A failed identity read is not retried every poll. */
const identityBackoff = async (port) => {
  const { device } = await pairDevice('meter_modbus', port);
  let reads = 0;
  device.identityRead = false;
  device.identityRetryAt = Date.now() + 60000;
  device.readIdentity = async () => {
    reads += 1;
  };
  await device.poll();
  check(reads === 0, 'meter_modbus: identity read again before its retry time');
  done(device);
};

/** rebase() without a counted reading continues from the capability as shown. */
const rebaseFromShown = async () => {
  const { rebase } = require('../lib/deviceHelpers'); // eslint-disable-line global-require
  const store = {};
  const device = {
    log() {},
    getName: () => 'test',
    hasCapability: () => true,
    getCapabilityValue: () => 100,
    getStoreValue: (key) => store[key],
    setStoreValue: async (key, value) => {
      store[key] = value;
    },
  };
  await rebase(device, 'meter_power', 40);
  check(store.meter_powerOffset === 60 && store.meter_powerLast === 40, `rebase: ${JSON.stringify(store)} without a counted reading`);
};

/** A required block refused while the rest answers: a warning, gone once it reads again. */
const refusedBlockWarning = async (port, holding) => {
  const { device } = await pairDevice('charger_modbus', port);
  holding.refused.add(0x1000);
  for (let i = 0; i < 3; i += 1) await device.poll(); // eslint-disable-line no-await-in-loop
  check(device.getAvailable() && device.warning === en.errors.modbusPartial, `charger_modbus: refused block warning ${device.warning}`);
  holding.refused.delete(0x1000);
  await device.poll();
  check(device.warning === null, `charger_modbus: warning ${device.warning} after the block reads again`);
  done(device);
};

/** A block that read before and is now refused on this connection only: read again on a new one (A011KS1, fw 1.04). */
const refusedOnConnection = async (port, holding) => {
  const { device } = await pairDevice('charger_modbus', port);
  holding.staleConnection = holding.connections;
  holding.staleAddress = 0x1000;
  await device.poll();
  await device.poll();
  check(holding.connections > holding.staleConnection, 'charger_modbus: no new connection after a refused block');
  check(device.blocks.find((block) => block.start === 0x1000).failures === 0, 'charger_modbus: block at 4096 not read on the new connection');
  holding.staleConnection = 0;
  done(device);
};

/** Registers of an H1-5.0-E-G2 with a battery discharging 1000 W and 500 W export; 37002 never answers. */
const H1_REGISTERS = {
  31006: 2300,
  31008: 2000,
  31009: 5000,
  31014: 500,
  31016: 1500,
  31018: 350,
  31020: 2000,
  31021: 50,
  31022: 1000,
  31023: 250,
  31024: 55,
  32000: 0,
  32001: 12345,
  32002: 87,
  32003: 0,
  32004: 500,
  32006: 0,
  32007: 400,
  32009: 0,
  32010: 900,
  32012: 0,
  32013: 700,
  41000: 0,
  41009: 10,
  41010: 100,
  41011: 15,
  39063: 4,
  39064: 0,
  39065: 0,
  39066: 0,
  39067: 0,
  39068: 0,
  39069: 0,
  39280: 1500,
  39282: 0,
  37619: 33,
  37620: 32,
};
const h1Model = (holding, model) => {
  const text = model.padEnd(32, '\0');
  for (let i = 0; i < 16; i += 1) holding[30000 + i] = text.charCodeAt(2 * i) * 256 + text.charCodeAt(2 * i + 1); // eslint-disable-line no-param-reassign
};

/**
 * Work mode at 41000 in H1 codes, the SoC window at 41009-41011, only the H1's modes offered.
 * Remote control: 44002 = PV (1500) - target + correction toward the battery (1000 W discharging).
 */
const h1BatteryControls = async (device, holding) => {
  const offered = (device.options?.target_power_mode || device.driver.manifest.capabilitiesOptions.target_power_mode).values.map(({ id }) => id);
  check(JSON.stringify(offered) === JSON.stringify(['homey', 'self_use', 'feed_in', 'backup', 'peak_shaving', 'force_charge', 'force_discharge']), `battery_modbus: H1 modes offered ${offered}`);
  const range = device.options?.target_power;
  check(range?.min === -5000 && range?.max === 5000, `battery_modbus: H1 target_power range ${JSON.stringify(range)}`);
  holding.writes.length = 0; // eslint-disable-line no-param-reassign
  await device.setControl({ target_power: 1000 });
  await device.keepAlive();
  // correction 0.5 x (-1000 - 1000), capped at -1000: 1500 - 1000 - 1000
  const steered = [[44002, 0x10000 - 500], [44001, 30], [44000, 1]];
  check(JSON.stringify(holding.writes) === JSON.stringify([...steered, ...steered]), `battery_modbus: H1 homey writes ${JSON.stringify(holding.writes)}`);
  check(device.getCapabilityValue('target_power_mode') === 'homey', `battery_modbus: H1 mode ${device.getCapabilityValue('target_power_mode')}`);
  await device.poll();
  check(device.getCapabilityValue('measure_power.target') === 1000, `battery_modbus: H1 own target ${device.getCapabilityValue('measure_power.target')}`);
  holding.writes.length = 0; // eslint-disable-line no-param-reassign
  await device.setControl({ target_power_mode: 'force_discharge' });
  // -5000 W: 1500 + 5000 - 1000, capped at the rated 5000
  check(JSON.stringify(holding.writes[0]) === JSON.stringify([44002, 5000]), `battery_modbus: H1 force discharge ${JSON.stringify(holding.writes)}`);
  holding.writes.length = 0; // eslint-disable-line no-param-reassign
  await device.setControl({ target_power_mode: 'feed_in' });
  check(JSON.stringify(holding.writes.splice(0, 1)) === JSON.stringify([[44000, 0]]), `battery_modbus: H1 remote control off ${JSON.stringify(holding.writes)}`);
  await device.poll();
  check(device.getCapabilityValue('measure_power.target') === null, `battery_modbus: H1 target while off ${device.getCapabilityValue('measure_power.target')}`);
  // another writer importing 1000 W with 1500 W PV: the battery takes 2500 W
  Object.assign(holding, { 44000: 1, 44002: 0x10000 - 1000 });
  await device.poll();
  check(device.getCapabilityValue('measure_power.target') === 2500, `battery_modbus: H1 other writer's target ${device.getCapabilityValue('measure_power.target')}`);
  Object.assign(holding, { 44000: 0 });
  await device.keepAlive();
  await device.setControl({ battery_min_soc: 0.2, battery_min_soc_ongrid: 0.3 });
  const written = JSON.stringify(holding.writes);
  check(written === JSON.stringify([[41000, 1], [41010, 100], [41011, 30], [41009, 20]]), `battery_modbus: H1 writes ${written}`);
};

/** The server answers as an H1 G2 at unit id 247. */
const serveH1 = (holding) => {
  h1Model(holding, 'H1-5.0-E-G2');
  Object.assign(holding, H1_REGISTERS);
  holding.refused.add(37002);
  holding.onlyUnit = 247; // eslint-disable-line no-param-reassign
};

/** The server answers as the vision again. */
const serveVision = (holding) => {
  for (const address of [...Object.keys(H1_REGISTERS), ...Array.from({ length: 16 }, (_, i) => 30000 + i)]) delete holding[address]; // eslint-disable-line no-param-reassign
  holding.refused.delete(37002);
  holding.onlyUnit = 0; // eslint-disable-line no-param-reassign
};

/** An H1 G2 pairs on the H1 map (store `variant`) and reads its own registers, read only. */
const h1Variant = async (port, holding) => {
  serveH1(holding);
  try {
    const expected = {
      battery_modbus: {
        measure_power: -1000,
        measure_battery: 55,
        measure_voltage: 200,
        target_power_mode: 'self_use',
        battery_min_soc: 0.1,
        battery_max_soc: 1,
        'measure_voltage.cell_min': 3.2,
        'measure_voltage.cell_max': 3.3,
      },
      meter_modbus: { measure_power: -500, 'meter_power.imported': 70, 'meter_power.exported': 90 },
      inverter_modbus: { 'measure_power.dc_solar': 1500, 'measure_power.load': 1500, meter_power: 1234.5 },
    };
    for (const [id, values] of Object.entries(expected)) {
      const { device } = await pairDevice(id, port); // eslint-disable-line no-await-in-loop
      check(device?.getStoreValue('variant') === 'h1', `${id}: H1 paired as ${device?.getStoreValue('variant')}`);
      if (!device) continue;
      check(device.getSetting('unitId') === 247, `${id}: H1 paired at unit id ${device.getSetting('unitId')}`);
      await device.poll(); // eslint-disable-line no-await-in-loop
      for (const [capability, value] of Object.entries(values)) {
        check(device.getCapabilityValue(capability) === value, `${id}: H1 ${capability} ${device.getCapabilityValue(capability)}, expected ${value}`);
      }
      check(device.hasCapability('target_power') === (id === 'battery_modbus'), `${id}: H1 target_power ${device.hasCapability('target_power')}`);
      if (id === 'battery_modbus') await h1BatteryControls(device, holding); // eslint-disable-line no-await-in-loop
      if (id === 'meter_modbus') check(device.detectionDone && device.detected.phases === '1', `meter_modbus: H1 detection ${device.detectionDone} ${JSON.stringify(device.detected)}`);
      done(device);
    }
  } finally {
    serveVision(holding);
  }
};

/** A repair onto an H1 rebuilds the capabilities and options; the listeners run the H1's controls. */
const repairToH1 = async (port, holding) => {
  const { driver, device } = await pairDevice('battery_modbus', port);
  check(device.hasCapability('target_power'), 'battery_modbus: vision paired without target_power');
  serveH1(holding);
  try {
    // the migration's settle pauses
    const { setTimeout: stub } = homey;
    homey.setTimeout = (fn) => setImmediate(fn);
    await driver.moveDevice(device, { host: '127.0.0.1', port, unitId: 1 }, null).finally(() => {
      homey.setTimeout = stub;
    });
    check(device.getStoreValue('variant') === 'h1', `battery_modbus: repaired as ${device.getStoreValue('variant')}`);
    check(device.hasCapability('target_power'), 'battery_modbus: target_power dropped after a repair onto an H1');
    const offered = (device.options?.target_power_mode || device.driver.manifest.capabilitiesOptions.target_power_mode).values.map(({ id }) => id);
    const modes = ['homey', 'self_use', 'feed_in', 'backup', 'peak_shaving', 'force_charge', 'force_discharge'];
    check(JSON.stringify(offered) === JSON.stringify(modes), `battery_modbus: modes after a repair onto an H1 ${offered}`);
    const { listener } = device.listeners.find(({ capabilities }) => capabilities.includes('target_power_mode'));
    holding.writes.length = 0; // eslint-disable-line no-param-reassign
    await listener({ target_power_mode: 'feed_in' }, {});
    check(JSON.stringify(holding.writes) === JSON.stringify([[41000, 1]]), `battery_modbus: mode after a repair onto an H1 wrote ${JSON.stringify(holding.writes)}`);
  } finally {
    serveVision(holding);
    done(device);
  }
};

/** Polls that read nothing, as a unit that is off. */
const failPolls = async (device, count) => {
  const read = device.readBlocks;
  device.readBlocks = async () => new Map(); // eslint-disable-line no-param-reassign
  for (let i = 0; i < count; i += 1) await device.poll(); // eslint-disable-line no-await-in-loop
  device.readBlocks = read; // eslint-disable-line no-param-reassign
};

/** A good poll, then the values the unit showed before it went quiet. */
const wake = async (device, values, detected = {}) => {
  await device.poll();
  Object.assign(device.values, values);
  device.store.detected = { ...device.detected, ...detected }; // eslint-disable-line no-param-reassign
  device.problems.length = 0; // eslint-disable-line no-param-reassign
};

/** An inverter gone quiet at (next to) 0 W stays available for a day, also across a restart; not with power, a fault or a battery. */
const sleepingInverter = async (port) => {
  const { device } = await pairDevice('inverter_modbus', port);
  const quiet = { measure_power: 10, alarm_problem: false };
  await wake(device, quiet, { hasBattery: false });
  await failPolls(device, 3);
  check(device.getAvailable(), `inverter_modbus: asleep went unavailable (${device.problems.join('; ')})`);
  check(device.getCapabilityValue('measure_power') === 0, `inverter_modbus: asleep shows ${device.getCapabilityValue('measure_power')} W`);
  const { since } = device.getStoreValue('outage') || {};
  check(device.getStoreValue('outage')?.asleep, 'inverter_modbus: night not stored');

  // a restart: the stored night goes on, not a new one
  device.failures = 0;
  device.outage = undefined;
  await failPolls(device, 3);
  check(device.getAvailable() && device.outage?.since === since, `inverter_modbus: night after a restart ${JSON.stringify(device.outage)}, was ${since}`);

  device.outage.since = Date.now() - 25 * 60 * 60 * 1000;
  await failPolls(device, 1);
  check(!device.getAvailable(), 'inverter_modbus: asleep over a day stays available');
  await wake(device, quiet);
  check(device.getAvailable() && !device.getStoreValue('outage'), 'inverter_modbus: not back after a good poll');

  for (const [values, detected, label] of [
    [{ measure_power: 2000 }, {}, 'producing'],
    [{ alarm_problem: true }, {}, 'with a fault'],
    [{}, { hasBattery: true }, 'with a battery'],
  ]) {
    await wake(device, { ...quiet, ...values }, { hasBattery: false, ...detected }); // eslint-disable-line no-await-in-loop
    await failPolls(device, 3); // eslint-disable-line no-await-in-loop
    check(!device.getAvailable(), `inverter_modbus: gone ${label} stays available`);
  }
  done(device);
};

/** An H1's meter, read through its inverter, sleeps with it. */
const meterSleepsWithInverter = async (port, holding) => {
  serveH1(holding);
  const { device: inverter } = await pairDevice('inverter_modbus', port);
  const { device: meter } = await pairDevice('meter_modbus', port);
  homey.drivers = { getDriver: (id) => ({ getDevices: () => ({ inverter_modbus: [inverter], meter_modbus: [meter] })[id] || [] }) };
  try {
    await wake(inverter, { measure_power: 0, alarm_problem: false }, { hasBattery: false });
    await wake(meter, {});
    await failPolls(meter, 3);
    check(meter.getAvailable(), `meter_modbus: unavailable while its inverter sleeps (${meter.problems.join('; ')})`);
    check(meter.getCapabilityValue('measure_power') === null, `meter_modbus: asleep shows ${meter.getCapabilityValue('measure_power')} W`);
    await wake(inverter, {}, { hasBattery: true });
    await wake(meter, {});
    await failPolls(meter, 3);
    check(!meter.getAvailable(), 'meter_modbus: available while its inverter (with a battery) is gone');
  } finally {
    delete homey.drivers;
    serveVision(holding);
    done(inverter);
    done(meter);
  }
};

/** An optional block is dropped when refused, only paused when it times out. */
const optionalBlockPause = async (port) => {
  const { device } = await pairDevice('battery_modbus', port);
  const ModbusException = require('../lib/ModbusException'); // eslint-disable-line global-require
  const blocks = [{ start: 1, count: 1 }, { start: 2, count: 1, optional: true }, { start: 3, count: 1, optional: true }]
    .map((block) => ({ ...block, failures: 0 }));
  const { client } = device;
  device.client = {
    readRegisters: async (start, count) => {
      if (start === 2) throw new ModbusException(2);
      if (start === 3) throw Error('Timeout');
      return Buffer.alloc(count * 2);
    },
  };
  for (let i = 0; i < 3; i += 1) await device.readBlocks(blocks); // eslint-disable-line no-await-in-loop
  device.client = client;
  check(blocks[1].disabled, 'battery_modbus: a refused optional block is still read');
  check(!blocks[2].disabled && blocks[2].pausedUntil > Date.now(), `battery_modbus: a timed-out optional block ${JSON.stringify(blocks[2])}`);
  done(device);
};

const reviewFixes = async () => {
  const { server, holding, port } = await serve();
  const scenarios = [externalForceMode, watchdogLapse, keepAliveQueue, solarSide, repairFailure, pairedBySerial,
    announcedUnitId, settingsRollback, identityBackoff, rebaseFromShown, refusedBlockWarning, refusedOnConnection, h1Variant,
    repairToH1, sleepingInverter, meterSleepsWithInverter, optionalBlockPause];
  try {
    for (const scenario of scenarios) {
      // eslint-disable-next-line no-await-in-loop
      await Promise.resolve(scenario(port, holding)).catch((error) => check(false, `${scenario.name}: ${error.message}`));
    }
  } finally {
    server.close();
  }
};

(async () => {
  manifests();
  flowFilters();
  await devices();
  await reviewFixes();
  if (failures.length) {
    console.error(`FAIL - modbus:\n${failures.map((failure) => `  ${failure}`).join('\n')}`);
    process.exit(1);
  }
  console.log(`OK - modbus: ${DRIVERS.length} drivers paired, started and polled; manifests and Flow filters checked`);
  process.exit(0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
