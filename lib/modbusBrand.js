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
 * What the shared Modbus layer (modbus_device.js, modbus_driver.js, registerCapture.js) differs in
 * per app: the point map of each Modbus driver, optional register families (variants), the "Get
 * status update" event and the capture tag.
 */

const foxEss = require('./foxEssModbusPointMap');

module.exports = {
  // driver id -> point map definition
  pointMap: {
    inverter_modbus: foxEss.inverter,
    battery_modbus: foxEss.battery,
    meter_modbus: foxEss.meter,
    charger_modbus: foxEss.charger,
  },
  // another register family per device, found at pairing from these registers (ModbusDriver.variantAt)
  variantBlocks: [{ start: 30000, count: 16 }], // model name
  variantOf: foxEss.variantOf,
  variants: {
    h1: { inverter_modbus: foxEss.inverterH1, battery_modbus: foxEss.batteryH1, meter_modbus: foxEss.meterH1 },
  },
  // emitted by the app's force_poll Flow card; the cloud devices have their own POLL_EVENT
  pollEvent: 'modbusPoll',
  captureTag: 'FOXESS-MODBUS',
};
