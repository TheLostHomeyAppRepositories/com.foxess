'use strict';

/*
SoC limits, the export limit and 'control overridden' (lib/foxEssSettings.js).
*/

const fixtures = require('../fixtures');

module.exports = async (t) => {
  const s = fixtures.app('lib/foxEssSettings.js');

  // --- SoC limits: 10-100, min <= on grid ---
  t.ok(s.socLimitsValid({ minSoc: 10, minSocOnGrid: 20 }), 'a normal pair is valid');
  t.ok(s.socLimitsValid({ minSoc: 20, minSocOnGrid: 20 }), 'equal floors are valid');
  t.ok(!s.socLimitsValid({ minSoc: 15, minSocOnGrid: 12 }), 'off-grid floor above the on-grid one is refused (De Brik half-applied it)');
  t.ok(!s.socLimitsValid({ minSoc: 5, minSocOnGrid: 20 }), 'below 10% is refused (battery/soc/set minimum)');
  t.ok(!s.socLimitsValid({ minSoc: 10, minSocOnGrid: 20.5 }), 'whole percents only');
  t.ok(!s.socLimitsValid({ minSoc: 10, minSocOnGrid: null }), 'an unknown value is refused');

  // --- overridden: only Homey's own, settled writes count ---
  const written = s.noteWrites({}, { mode: 'homey', exportLimit: 3000 }, 1000);
  const grace = 60000;
  t.eq(s.overriddenKeys(written, { mode: 'self_use' }, 1000 + grace + 1, grace).join(), 'mode', 'another mode after the grace is an override');
  t.eq(s.overriddenKeys(written, { mode: 'self_use' }, 1000 + 10, grace).join(), '', 'a read right after the write is not');
  t.eq(s.overriddenKeys(written, { mode: 'homey', exportLimit: 3000 }, 1e9, grace).join(), '', 'the same values are not');
  t.eq(s.overriddenKeys(written, { mode: undefined, minSoc: 20 }, 1e9, grace).join(), '', 'unread and never-written keys are not');
  t.eq(s.noteWrites(written, { exportLimit: 0 }, 5).exportLimit.value, 0, 'a written 0 is remembered');

  // --- SoC limit capabilities hold 0-1 (Homey's '%' slider shows x100), the API 0-100 ---
  fixtures.installHomeyStub();
  const Battery = fixtures.app('drivers/battery/device.js');
  const values = { battery_min_soc: 15, battery_min_soc_ongrid: 20, battery_max_soc: 90 }; // as stored up to v1.1.1 / v1.1.2
  const sent = [];
  const dev = Object.create(Battery.prototype);
  Object.assign(dev, {
    log: () => {},
    error: () => {},
    homey: { __: (key) => key },
    deviceSn: 'SN',
    hasCapability: (cap) => cap in values,
    getCapabilityValue: (cap) => values[cap],
    setCapabilityValue: async (cap, value) => {
      values[cap] = value;
    },
    clearControlOverridden: async () => {},
    noteWrites: async () => {},
    client: {
      setBatterySoc: async (body) => {
        sent.push(body);
      },
    },
  });
  await dev.migrateSocScale();
  t.eq(`${values.battery_min_soc} ${values.battery_min_soc_ongrid} ${values.battery_max_soc}`, '0.15 0.2 0.9', 'values stored as 0-100 become 0-1');
  await dev.migrateSocScale();
  t.eq(values.battery_min_soc, 0.15, 'and only once');
  await dev.showSocLimits({ minSoc: 12, minSocOnGrid: 30 });
  t.eq(`${values.battery_min_soc} ${values.battery_min_soc_ongrid}`, '0.12 0.3', 'read limits are shown as 0-1');
  await dev.onSocLimits({ battery_min_soc: 0.29 });
  t.eq(JSON.stringify(sent.pop()), '{"sn":"SN","minSoc":29,"minSocOnGrid":30}', 'a slider value is written as whole percents');
  await dev.setSocLimits({ min: 25, ongrid: 40 });
  t.eq(JSON.stringify(sent.pop()), '{"sn":"SN","minSoc":25,"minSocOnGrid":40}', 'the flow card\'s 0-100 arguments are written as is');
  t.eq(`${values.battery_min_soc} ${values.battery_min_soc_ongrid}`, '0.25 0.4', 'and shown as 0-1');
};
