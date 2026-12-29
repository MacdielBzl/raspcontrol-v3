import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { writeMcpPin } from '../mcp23017.js';
import { isScheduleActiveAt } from '../schedule.js';

test('MCP write preserves unrelated OLAT bits and returns false on failed register read', async () => {
  const writes = [];
  const bus = {
    readByteSync: (_address, register) => ({ 0x14: 0b10100101, 0x00: 0xfe }[register]),
    writeByteSync: (_address, register, value) => writes.push([register, value])
  };
  assert.equal(writeMcpPin(bus, 0x20, 0, 0, { olatA: 0x14, iodirA: 0x00 }), true);
  assert.deepEqual(writes, [[0x14, 0b10100100]]);
  assert.equal(writeMcpPin({ ...bus, readByteSync: () => { throw new Error('i2c'); } }, 0x20, 0, 1, { olatA: 0x14, iodirA: 0x00 }), false);
  const inputWrites = [];
  const inputBus = { readByteSync: (_address, register) => register === 0x14 ? 0xff : 0xff, writeByteSync: (_address, register, value) => inputWrites.push([register, value]) };
  assert.equal(writeMcpPin(inputBus, 0x20, 0, 0, { olatA: 0x14, iodirA: 0x00 }), true);
  assert.deepEqual(inputWrites, [[0x14, 0xfe], [0x00, 0xfe]]);
  assert.equal(writeMcpPin(inputBus, 0x20, 16, 0, { olatA: 0x14, iodirA: 0x00 }), false);
});

test('MCP rejects invalid register reads before writing either register', () => {
  for (const invalid of [undefined, null, -1, 256, 1.5, NaN]) {
    for (const invalidRegister of ['olat', 'iodir']) {
      const writes = [];
      const bus = {
        readByteSync: (_address, register) => register === (invalidRegister === 'olat' ? 0x14 : 0x00) ? invalid : 0xff,
        writeByteSync: (...args) => writes.push(args),
      };
      assert.equal(writeMcpPin(bus, 0x20, 0, 0, { olatA: 0x14, iodirA: 0x00 }), false);
      assert.deepEqual(writes, [], `${invalidRegister}=${invalid} must not trigger a write`);
    }
  }
});

test('explicit 24h duration spans into next day, legacy equal endpoints do not', () => {
  assert.equal(isScheduleActiveAt({ days: ['1'], startTime: '08:00:00', endTime: '08:00:00', durationMinutes: 1440 }, new Date('2026-10-12T12:00:00Z'), 'UTC'), true);
  assert.equal(isScheduleActiveAt({ days: ['1'], startTime: '08:00:00', endTime: '08:00:00', durationMinutes: 1440 }, new Date('2026-10-13T07:59:00Z'), 'UTC'), true);
  assert.equal(isScheduleActiveAt({ days: ['1'], startTime: '08:00:00', endTime: '08:00:00', durationMinutes: 1440 }, new Date('2026-10-13T08:00:00Z'), 'UTC'), false);
  assert.equal(isScheduleActiveAt({ days: ['1'], startTime: '08:00:00', endTime: '08:00:00' }, new Date('2026-10-12T12:00:00Z'), 'UTC'), false);
  assert.equal(isScheduleActiveAt({ days: ['7'], startTime: '22:00:00', endTime: '06:00:00' }, new Date('2026-10-12T05:00:00Z'), 'UTC'), true);
  assert.equal(isScheduleActiveAt({ days: ['1'], startTime: '08:00:00', endTime: '08:00:00', durationMinutes: 1441 }, new Date('2026-10-12T12:00:00Z'), 'UTC'), false);
  assert.equal(isScheduleActiveAt({ days: ['1'], startTime: '08:00:00', endTime: '08:00:00', durationMinutes: 1.5 }, new Date('2026-10-12T08:00:30Z'), 'UTC'), false);
});

test('Mexico City Sunday 24h schedule includes midnight and ends Monday at its boundary', () => {
  const schedule = { days: ['7'], startTime: '00:00:00', endTime: '00:00:00', durationMinutes: 1440 };
  assert.equal(isScheduleActiveAt(schedule, new Date('2026-10-18T06:00:00Z'), 'America/Mexico_City'), true);
  assert.equal(isScheduleActiveAt(schedule, new Date('2026-10-19T05:59:00Z'), 'America/Mexico_City'), true);
  assert.equal(isScheduleActiveAt(schedule, new Date('2026-10-19T06:00:00Z'), 'America/Mexico_City'), false);
  assert.equal(isScheduleActiveAt({ ...schedule, durationMinutes: NaN }, new Date('2026-10-19T06:00:00Z'), 'America/Mexico_City'), false);
});

async function importHardwareWithFixture({ writeResults }) {
  const writes = [];
  const busWrites = [];
  const registerValues = { 0x14: 0xff, 0x00: 0x00 };
  const context = vm.createContext({ process: { platform: 'linux' }, console });
  const synthetic = (exports) => new vm.SyntheticModule(Object.keys(exports), function () {
    for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
  }, { context });
  let writeIndex = 0;
  class Gpio {
    constructor(pin, direction) { this.pin = pin; this.direction = direction; }
    writeSync(level) {
      writes.push([this.pin, level]);
      const result = writeResults[writeIndex++];
      if (result instanceof Error) throw result;
    }
  }
  const modules = {
    fs: synthetic({ default: {} }),
    child_process: synthetic({ exec() {}, execSync() { throw new Error('no CLI driver'); } }),
    './config.js': synthetic({ default: { HARDWARE_MODE: 'NATIVE', ONEWIRE_SAMPLES: 1, ONEWIRE_MAX_ATTEMPTS: 1 } }),
    './logger.js': synthetic({ default: { info() {}, warn() {}, error() {}, debug() {}, success() {}, hw() {} } }),
    './mcp23017.js': synthetic({ writeMcpPin: () => true }),
    onoff: synthetic({ Gpio }),
    'i2c-bus': synthetic({ openSync: () => ({ readByteSync: (_address, register) => registerValues[register], writeByteSync: (...args) => busWrites.push(args) }) }),
  };
  const source = await readFile(new URL('../hardware.js', import.meta.url), 'utf8');
  const module = new vm.SourceTextModule(source, {
    context,
    importModuleDynamically: async (specifier) => {
      const dependency = modules[specifier];
      if (dependency.status === 'unlinked') await dependency.link(() => {});
      if (dependency.status === 'linked') await dependency.evaluate();
      return dependency;
    },
  });
  await module.link((specifier) => modules[specifier]);
  await module.evaluate();
  return { hardware: module.namespace, writes, busWrites };
}

test('real hardware module imports without touching MCP registers and tracks GPIO write outcomes', async () => {
  const { hardware, writes, busWrites } = await importHardwareWithFixture({ writeResults: [new Error('GPIO failure'), undefined] });
  assert.deepEqual(busWrites, [], 'hardware import must observe the bus without changing MCP registers');
  const relay = new hardware.GpioRelay(23, 'vm-test');
  assert.equal(relay.hasBeenWritten, false);
  assert.equal(await relay.write(0), false);
  assert.equal(relay.hasBeenWritten, false);
  assert.equal(relay.lastWrittenLevel, null);
  relay.gpio = { writeSync: (level) => writes.push([relay.pin, level]) };
  assert.equal(await relay.write(0), true);
  assert.equal(relay.hasBeenWritten, true);
  assert.equal(relay.lastWrittenLevel, 0);
  assert.deepEqual(writes, [[23, 0], [23, 0]]);
});

test('controller retries a failed compressor-off before releasing the second relay', async () => {
  const source = await readFile(new URL('../controller.js', import.meta.url), 'utf8');
  const context = vm.createContext({ process, Date, Intl, setTimeout: (fn) => { fn(); return 0; }, console });
  const synthetic = (exports) => new vm.SyntheticModule(Object.keys(exports), function () {
    for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
  }, { context });
  const state = { on: true, compressorOn: true, mode: 'auto' };
  const device = { id: 'hvac', name: 'HVAC', type: 'hvac', status: 'disabled', pin: 23, compressorPin: 24 };
  const saves = [];
  const relayWrites = [];
  const relayResults = [false, true, true];
  class GpioRelay {
    constructor(pin) { this.pin = pin; this.hasBeenWritten = false; }
    async write(value) {
      relayWrites.push([this.pin, value]);
      const success = relayResults.shift();
      if (success) this.hasBeenWritten = true;
      return success;
    }
  }
  const db = {
    getDevices: () => [device], getDeviceState: () => state, getSchedulesForDevice: () => [],
    saveDeviceState: (_id, update) => { saves.push(update); Object.assign(state, update); },
    writeDeviceLog() {},
  };
  const modules = {
    'moment-timezone': synthetic({ default: {} }),
    './config.js': synthetic({ default: { TIMEZONE: 'UTC', DATE_TIME_FORMAT: 'YYYY-MM-DD HH:mm:ss' } }),
    './logger.js': synthetic({ default: { info() {}, debug() {}, warn() {}, error() {}, success() {}, sync() {} } }),
    './db.js': synthetic({ default: db }),
    './hardware.js': synthetic({ default: { GpioRelay, async getTemperature() {} } }),
    './websocket.js': synthetic({ default: {} }),
    './schedule.js': synthetic({ isScheduleActiveAt: () => false }),
  };
  const module = new vm.SourceTextModule(source, { context });
  await module.link((specifier) => modules[specifier]);
  await module.evaluate();
  const controller = module.namespace.controller;
  await controller.run();
  assert.deepEqual(relayWrites, [[24, 1]], 'selector/fan must stay energized when compressor-off fails');
  assert.equal(saves.some(update => update.compressorOn === false), false, 'failed physical write must not persist applied state');
  await controller.run();
  assert.deepEqual(relayWrites, [[24, 1], [24, 1], [23, 1]], 'next reconciliation retries compressor then releases selector');
  assert.equal(state.compressorOn, false);
  assert.equal(state.on, false);
});

test('requested NATIVE mode never reports simulated success when native GPIO library is missing', async () => {
  const context = vm.createContext({ process: { platform: 'linux' }, console });
  const synthetic = (exports) => new vm.SyntheticModule(Object.keys(exports), function () {
    for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
  }, { context });
  const modules = {
    fs: synthetic({ default: {} }),
    child_process: synthetic({ exec() {}, execSync() { throw new Error('fixture: no CLI driver'); } }),
    './config.js': synthetic({ default: { HARDWARE_MODE: 'NATIVE' } }),
    './logger.js': synthetic({ default: { info() {}, warn() {}, error() {}, debug() {}, success() {}, hw() {} } }),
    './mcp23017.js': synthetic({ writeMcpPin: () => false }),
    'i2c-bus': synthetic({ openSync: () => { throw new Error('fixture: no I2C bus'); } }),
  };
  const source = await readFile(new URL('../hardware.js', import.meta.url), 'utf8');
  const module = new vm.SourceTextModule(source, {
    context,
    importModuleDynamically: async (specifier) => {
      const dependency = modules[specifier];
      if (!dependency) throw new Error('fixture: native library unavailable');
      if (dependency.status === 'unlinked') await dependency.link(() => {});
      if (dependency.status === 'linked') await dependency.evaluate();
      return dependency;
    },
  });
  await module.link(specifier => modules[specifier]);
  await module.evaluate();
  const hardware = module.namespace.default;
  assert.equal(hardware.isMockHardware, false);
  const relay = new hardware.GpioRelay(23, 'fixture');
  assert.equal(await relay.write(0), false);
  assert.equal(relay.hasBeenWritten, false);
});

test('absent CPU sensor does not generate fake temperature in native mode',async()=>{
  const {hardware}=await importHardwareWithFixture({writeResults:[]});
  const sample=await hardware.default.getTemperature('cpu');
  assert.equal(sample.success,false);assert.equal(sample.temperature,null);assert.equal(sample.status,'UNAVAILABLE');
});
