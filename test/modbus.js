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

  registerMultipleCapabilityListener() {}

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

/** Answers 0x03 from `holding` (else word()); 0x06 and 0x10 write into it and are logged in `writes`. */
const serve = () => new Promise((resolve) => {
  const holding = { writes: [] };
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.on('data', (frame) => {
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

(async () => {
  manifests();
  flowFilters();
  await devices();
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
