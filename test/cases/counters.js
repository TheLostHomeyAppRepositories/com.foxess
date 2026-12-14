'use strict';

/*
Lifetime counters kept from falling for Homey Energy, the device's stale state, and the Modbus
battery's BMS limits under remote control.
*/

const fixtures = require('../fixtures');

const HOUR = 60 * 60 * 1000;

// a device as far as the counters and markStale need one
const makeDevice = (Device, { store = {}, shown = {} } = {}) => {
  const dev = Object.create(Device.prototype);
  const unavailable = [];
  Object.assign(dev, {
    log: () => {},
    error: () => {},
    getName: () => 'test',
    hasCapability: (cap) => cap in shown,
    getCapabilities: () => Object.keys(shown),
    getCapabilityValue: (cap) => shown[cap],
    setCapabilityValue: async (cap, value) => {
      shown[cap] = value; // eslint-disable-line no-param-reassign
    },
    getStoreValue: (key) => store[key],
    setStoreValue: async (key, value) => {
      store[key] = value;
    },
    unsetStoreValue: async (key) => {
      delete store[key];
    },
    setUnavailable: async (message) => {
      unavailable.push(message);
    },
    homey: { __: (key) => key },
  });
  return { dev, store, unavailable };
};

module.exports = async (t) => {
  const { monotonic } = fixtures.app('lib/deviceHelpers.js');
  const Battery = fixtures.app('drivers/battery/device.js');
  const CHARGED = 'meter_power.charged';

  // --- monotonic() across a restart ---
  const before = makeDevice(Battery);
  t.eq(await monotonic(before.dev, CHARGED, 100), 100, 'a first reading is shown as is');
  t.eq(await monotonic(before.dev, CHARGED, 0), 100, 'a 0 is no reading');
  t.eq(await monotonic(before.dev, CHARGED, 0), 100, 'nor is a second one');
  t.eq(await monotonic(before.dev, CHARGED, 90), 100, 'a low reading is held');
  t.eq(await monotonic(before.dev, CHARGED, 90), 100, 'a second one moves the offset');
  t.eq(before.store[`${CHARGED}Offset`], 10, 'by the fall');
  const restarted = makeDevice(Battery, { store: before.store, shown: { [CHARGED]: 100 } });
  t.eq(await monotonic(restarted.dev, CHARGED, 95), 105, 'after a restart the counter goes on from the stored offset');
  t.eq(await monotonic(makeDevice(Battery).dev, CHARGED, 0), 0, 'a counter that starts at 0 shows 0');

  // --- a repeated cloud snapshot is no second reading ---
  const cloud = makeDevice(Battery, { shown: { [CHARGED]: 5000 } });
  const hold = async (reading, snapshot) => {
    const values = { [CHARGED]: reading };
    await cloud.dev.holdLifetimeCounters(values, snapshot);
    return values[CHARGED];
  };
  t.eq(await hold(5000, 'T0'), 5000, 'the cloud counter as reported');
  t.eq(await hold(4980, 'T1'), 5000, 'one low snapshot is held');
  t.eq(await hold(4980, 'T1'), undefined, 'the same snapshot again is skipped');
  t.eq(await hold(0, 'T2'), undefined, 'a 0 leaves what is shown');
  t.eq(await hold(5010, 'T3'), 5010, 'so the dip leaves no offset');
  t.eq(cloud.store[`${CHARGED}Offset`], undefined, 'nothing stored as offset');

  // --- markStale ---
  const stale = makeDevice(Battery);
  stale.dev.lastPoll = Date.now() - 2 * HOUR;
  const offline = Object.assign(new TypeError('fetch failed'), { cause: { code: 'EAI_AGAIN' } });
  stale.dev.markStale(offline);
  stale.dev.markStale(new Error('Fox ESS HTTP 502 Bad Gateway'));
  stale.dev.markStale();
  t.eq(stale.unavailable.join(), 'errors.noConnection,errors.noUpdates,errors.noUpdates',
    'a network error says the cloud is unreachable, anything else no updates');
  const fresh = makeDevice(Battery);
  fresh.dev.lastPoll = Date.now() - 10 * 60 * 1000;
  fresh.dev.markStale(offline);
  t.eq(fresh.unavailable.length, 0, 'within the hour the device stays available');

  // an inverter gone silent at (next to) 0 W is asleep: available for up to a day
  const Inverter = fixtures.app('drivers/inverter/device.js');
  const shown = {
    measure_power: 10, 'measure_power.pv1': 12, 'measure_voltage.pv1': 80, meter_power: 100, running_state: 'on_grid',
  };
  const asleep = makeDevice(Inverter, { shown });
  asleep.dev.lastPoll = Date.now() - 2 * HOUR;
  asleep.dev.markStale(Object.assign(new Error('Fox ESS API error (errno 41203)'), { errno: 41203 }));
  t.eq(asleep.unavailable.length, 0, 'an inverter silent at 10 W stays available');
  t.eq(JSON.stringify(shown), JSON.stringify({
    measure_power: 0, 'measure_power.pv1': 0, 'measure_voltage.pv1': null, meter_power: 100, running_state: 'standby',
  }), 'asleep: power 0, live readings cleared, counters kept, standby');
  const hybrid = makeDevice(Inverter, { shown: { measure_power: 10 }, store: { hasBattery: true } });
  hybrid.dev.lastPoll = Date.now() - 2 * HOUR;
  hybrid.dev.markStale();
  t.eq(hybrid.unavailable.join(), 'errors.noUpdates', 'an inverter with a battery is not asleep');
  asleep.dev.markStale(offline);
  t.eq(asleep.unavailable.join(), 'errors.noConnection', 'an unreachable cloud is not sleep');
  asleep.dev.lastPoll = Date.now() - 25 * HOUR;
  asleep.dev.markStale();
  t.eq(asleep.unavailable.length, 2, 'asleep for over a day: unavailable');
  for (const [error, label] of [
    [new Error('Fox ESS HTTP 401 Unauthorized'), 'an HTTP error'],
    [Object.assign(new Error('timed out'), { name: 'TimeoutError' }), 'a timeout'],
    [new Error('Fox ESS rate limit reached'), 'the rate limit'],
    [Object.assign(new Error('illegal signature (errno 40256)'), { errno: 40256 }), 'a 40xxx errno'],
  ]) {
    const quiet = makeDevice(Inverter, { shown: { measure_power: 10 } });
    quiet.dev.lastPoll = Date.now() - 2 * HOUR;
    quiet.dev.markStale(error);
    t.eq(quiet.unavailable.join(), 'errors.noUpdates', `${label} at 10 W is not sleep`);
  }
  const faulty = makeDevice(Inverter, { shown: { measure_power: 0, alarm_problem: true, running_state: 'fault' } });
  faulty.dev.lastPoll = Date.now() - 2 * HOUR;
  faulty.dev.markStale();
  t.eq(faulty.unavailable.join(), 'errors.noUpdates', 'an inverter with a fault is not asleep');
  const producing = makeDevice(Inverter, { shown: { measure_power: 2000 } });
  producing.dev.lastPoll = Date.now() - 2 * HOUR;
  producing.dev.markStale();
  t.eq(producing.unavailable.join(), 'errors.noUpdates', 'silent while producing: unavailable');

  // --- Modbus battery: 46018/46020 swap under remote control with bit 1 ---
  const { battery } = fixtures.app('lib/foxEssModbusPointMap.js');
  const regs = (control) => new Map([
    [46001, control], [46018, 0], [46019, 3000], [46020, 0], [46021, 500],
  ]);
  const limits = (control) => [
    battery.capabilities['measure_power.charge_limit'](regs(control)),
    battery.capabilities['measure_power.discharge_limit'](regs(control)),
  ].join('/');
  t.eq(limits(0), '500/3000', 'without remote control: 46020 charge, 46018 discharge');
  t.eq(limits(0b01), '500/3000', 'remote control without bit 1: not swapped');
  t.eq(limits(0b11), '3000/500', 'remote control with bit 1: swapped');
};
