import fs from 'fs';
import { exec, execSync } from 'child_process';
import config from './config.js';
import logger from './logger.js';
import { writeMcpPin } from './mcp23017.js';

// Physical selectors array (empty by default: all pins and sensors must come dynamically from the manifest)
const READ_PIN_SELECTORS = [];

let Gpio;
let isMockHardware = config.HARDWARE_MODE === 'MOCK';
const selectorGpios = {};

// Attempt to load optional I2C expansions (MCP23017)
let i2c;
let bus;
const MCP23017_ADDRESS = 0x20; // Default address for MCP23017

// MCP23017 Register Constants
const IODIRA = 0x00; // Direction of Port A (0 = output, 1 = input)
const IODIRB = 0x01; // Direction of Port B
const GPIOA = 0x12; // Output state register Port A
const GPIOB = 0x13; // Output state register Port B
const OLATA = 0x14;
const OLATB = 0x15;

// Cache current state (Default to all relays OFF / high active-low state)
let portAState = 0xFF;
let portBState = 0xFF;

// Cache detected working CLI driver to prevent blocking the event loop with repeated failed execSync calls
let detectedCliDriver = null; // 'pinctrl' | 'sudo-pinctrl' | 'gpioset-0' | 'gpioset-4' | 'raspi-gpio' | 'sudo-raspi-gpio' | 'none'

if (process.platform === 'win32') {
  isMockHardware = true;
}

// Initialize native libraries if not in Mock mode
if (!isMockHardware) {
  try {
    const onoff = await import('onoff');
    Gpio = onoff.Gpio;
  } catch (error) {
    logger.warn(`Hardware nativo (onoff/Raspberry Pi) no disponible: ${error.message}. Continuando en modo NATIVE con controladores CLI; las escrituras fallidas se reportarán como error.`, 'HW');
  }
}

if (!isMockHardware) {
  try {
    i2c = await import('i2c-bus');
    bus = i2c.openSync(1); // Open standard I2C bus 1 on Raspberry Pi

    // Abrir el bus no debe cambiar direcciones ni estados de salidas existentes.
    logger.info('Bus I2C abierto; MCP23017 queda en modo de observación hasta una orden explícita.', 'HW');
  } catch (err) {
    logger.warn('No se pudo inicializar el MCP23017 en el bus I2C. Continuando sin el expansor.', 'HW');
  }
}

// Global active relay registry to avoid duplicate Gpio exports and EBUSY collisions
const activeRelayRegistry = new Map();

/**
 * GPIO, MCP23017 & Modbus Honeywell Hybrid Relay Controller
 */
export class GpioRelay {
  constructor(pin, deviceId = null, activeLow = true) {
    this.pin = Number(pin);
    this.deviceId = deviceId; // deviceId acts as Modbus IP if pin >= 200
    this.isI2C = this.pin >= 100 && this.pin < 200;
    this.isModbus = this.pin >= 200;
    this.mcpPin = this.isI2C ? this.pin - 100 : this.pin;
    this.activeLow = activeLow !== false; // Default: Active-Low (0 = ON, 1 = OFF)
    this.gpio = null;
    this.hasBeenWritten = false;
    this.lastWrittenLevel = null;

    const registryKey = `${this.pin}-${this.deviceId || ''}`;
    if (activeRelayRegistry.has(registryKey)) {
      const existing = activeRelayRegistry.get(registryKey);
      this.gpio = existing.gpio;
      this.hasBeenWritten = existing.hasBeenWritten;
      this.lastWrittenLevel = existing.lastWrittenLevel;
    } else {
      if (!isMockHardware && !this.isI2C && !this.isModbus) {
        try {
          if (Gpio) {
            // Safe initial state: 'high' (3.3V) prevents relay glitch for Active-Low relays on startup
            const initialDirection = this.activeLow ? 'high' : 'low';
            this.gpio = new Gpio(this.pin, initialDirection);
          }
        } catch (err) {
          logger.debug(`onoff (sysfs) no disponible para el pin ${this.pin} (${err.message}). Se usará controlador nativo alternativo (pinctrl/gpiod).`, 'HW');
        }
      }
      activeRelayRegistry.set(registryKey, this);
    }
  }

  async write(value) {
    // Normalize logical ON/OFF: 0 = ON, 1 = OFF (or boolean true = ON, false = OFF)
    const isLogicalOn = value === 0 || value === true || value === '0' || value === 'true';
    
    // Calculate physical level (Active-Low: 0V=ON, 3.3V=OFF. Active-High: 3.3V=ON, 0V=OFF)
    const physicalLevel = this.activeLow ? (isLogicalOn ? 0 : 1) : (isLogicalOn ? 1 : 0);

    if (isMockHardware) {
      if (this.isModbus) {
        const isRTU = this.deviceId && (this.deviceId.startsWith('/dev/') || this.deviceId.includes('tty') || this.deviceId.includes('COM'));
        if (isRTU) {
          logger.hw(`[MOCK Modbus RTU] Escribiendo Relevador (valor: ${isLogicalOn ? 'ENCENDIDO' : 'APAGADO'}) en el Termostato Honeywell serie: ${this.deviceId}`, 'HW');
        } else {
          logger.hw(`[MOCK Modbus TCP] Escribiendo Relevador (valor: ${isLogicalOn ? 'ENCENDIDO' : 'APAGADO'}) en el Termostato Honeywell IP: ${this.deviceId}`, 'HW');
        }
      } else {
        logger.hw(`[SIMULACIÓN ${this.isI2C ? 'I2C MCP23017' : 'GPIO'}] Pin ${this.pin} (McpPin: ${this.mcpPin}) establecido en ${physicalLevel} (${isLogicalOn ? 'ENCENDIDO' : 'APAGADO'})`, 'HW');
      }
      this.hasBeenWritten = true;
      this.lastWrittenLevel = physicalLevel;
      return true;
    }

    if (this.isModbus) {
      const isRTU = this.deviceId && (this.deviceId.startsWith('/dev/') || this.deviceId.includes('tty') || this.deviceId.includes('COM'));
      const isTCP = this.deviceId && (this.deviceId.includes('.') || this.deviceId.startsWith('192.'));

      try {
        if (isRTU) {
          const { getModbusRTUClient } = await import('./modbus_honeywell.js');
          const client = getModbusRTUClient(this.deviceId);
        const success = await client.writeSystemMode(isLogicalOn);
        if (success !== true) return false;
        this.hasBeenWritten = true; this.lastWrittenLevel = physicalLevel;
        return true;
        } else if (isTCP) {
          const { getModbusTCPClient } = await import('./modbus_honeywell.js');
          const client = getModbusTCPClient(this.deviceId);
        const success = await client.writeSystemMode(isLogicalOn);
        if (success !== true) return false;
        this.hasBeenWritten = true; this.lastWrittenLevel = physicalLevel;
        return true;
        } else {
          logger.warn(`[Advertencia Modbus] Cadena de conexión Modbus no válida: ${this.deviceId}`, 'HW');
          return false;
        }
      } catch (err) {
        logger.error(`[Error Modbus] Fallo al escribir el modo de sistema en ${this.deviceId}`, err, 'HW');
        return false;
      }
    } else if (this.isI2C && !bus) {
      logger.warn(`[UNAVAILABLE I2C] No se escribe el pin ${this.pin}: MCP23017/bus no disponible.`, 'HW');
      return false;
    } else if (this.isI2C && bus) {
      const success = writeMcpPin(bus, MCP23017_ADDRESS, this.mcpPin, physicalLevel, { olatA: OLATA, olatB: OLATB, iodirA: IODIRA, iodirB: IODIRB });
      if (!success) logger.error(`[Error I2C] Fallo al leer/escribir el pin ${this.pin} en el MCP23017`, null, 'HW');
      if (success) { this.hasBeenWritten = true; this.lastWrittenLevel = physicalLevel; }
      return success;
    } else if (this.gpio) {
      try {
        this.gpio.writeSync(physicalLevel);
        this.hasBeenWritten = true; this.lastWrittenLevel = physicalLevel;
        return true;
      } catch (err) {
        logger.error(`[Error GPIO] Fallo al escribir el pin ${this.pin} con onoff (${err.message}). Recurriendo a controladores CLI...`, null, 'HW');
        this.gpio = null;
        const success = this.writeCli(physicalLevel);
        if (success) { this.hasBeenWritten = true; this.lastWrittenLevel = physicalLevel; }
        return success;
      }
    } else {
      const success = this.writeCli(physicalLevel);
      if (success) { this.hasBeenWritten = true; this.lastWrittenLevel = physicalLevel; }
      return success;
    }
  }

  writeCli(physicalLevel) {
    // Driver CLI alternativo (pinctrl / gpioset / raspi-gpio) optimizado con detección en caché
    const execOpts = { encoding: 'utf-8', timeout: 1000, stdio: ['pipe', 'pipe', 'pipe'] };
    const levelStr = physicalLevel === 0 ? 'dl' : 'dh'; // active low / active high
    const levelBit = physicalLevel === 0 ? 0 : 1;

    // Si ya detectamos un controlador que funciona, usarlo directamente sin probar todos
    if (detectedCliDriver && detectedCliDriver !== 'none') {
      try {
        switch (detectedCliDriver) {
          case 'pinctrl':
            execSync(`pinctrl set ${this.pin} op ${levelStr}`, execOpts); return true;
          case 'sudo-pinctrl':
            execSync(`sudo pinctrl set ${this.pin} op ${levelStr}`, execOpts); return true;
          case 'gpioset-0':
            execSync(`gpioset 0 ${this.pin}=${levelBit}`, execOpts); return true;
          case 'gpioset-4':
            execSync(`gpioset 4 ${this.pin}=${levelBit}`, execOpts); return true;
          case 'sudo-gpioset-0':
            execSync(`sudo gpioset 0 ${this.pin}=${levelBit}`, execOpts); return true;
          case 'sudo-gpioset-4':
            execSync(`sudo gpioset 4 ${this.pin}=${levelBit}`, execOpts); return true;
          case 'raspi-gpio':
            execSync(`raspi-gpio set ${this.pin} op ${levelStr}`, execOpts); return true;
          case 'sudo-raspi-gpio':
            execSync(`sudo raspi-gpio set ${this.pin} op ${levelStr}`, execOpts); return true;
        }
      } catch {
        // Si falló el driver en caché, invalidar y re-escanear
        detectedCliDriver = null;
      }
    }

    // Proceso de autodetección inicial
    const candidates = [
      { name: 'pinctrl', cmd: `pinctrl set ${this.pin} op ${levelStr}` },
      { name: 'sudo-pinctrl', cmd: `sudo pinctrl set ${this.pin} op ${levelStr}` },
      { name: 'gpioset-0', cmd: `gpioset 0 ${this.pin}=${levelBit}` },
      { name: 'gpioset-4', cmd: `gpioset 4 ${this.pin}=${levelBit}` },
      { name: 'sudo-gpioset-0', cmd: `sudo gpioset 0 ${this.pin}=${levelBit}` },
      { name: 'sudo-gpioset-4', cmd: `sudo gpioset 4 ${this.pin}=${levelBit}` },
      { name: 'raspi-gpio', cmd: `raspi-gpio set ${this.pin} op ${levelStr}` },
      { name: 'sudo-raspi-gpio', cmd: `sudo raspi-gpio set ${this.pin} op ${levelStr}` }
    ];

    for (const cand of candidates) {
      try {
        execSync(cand.cmd, execOpts);
        detectedCliDriver = cand.name;
        logger.success(`[GPIO CLI] Controlador detectado y enrutado: ${cand.name}`, 'HW');
        return true;
      } catch { }
    }

    detectedCliDriver = 'none';
    logger.error(`[Error GPIO] No se pudo escribir en el pin ${this.pin} (onoff y herramientas CLI fallaron)`, null, 'HW');
    return false;
  }

  async release() {
    if (!isMockHardware && !this.isI2C && !this.isModbus && this.gpio) {
      try {
        this.gpio.unexport();
      } catch { }
    }
    const registryKey = `${this.pin}-${this.deviceId || ''}`;
    activeRelayRegistry.delete(registryKey);
  }
}

/**
 * Safely releases all active relays and selector pins across the system.
 */
export async function releaseAll() {
  releaseSelectorPins();
  for (const [key, relay] of activeRelayRegistry.entries()) {
    try {
      await relay.release();
    } catch (err) {
      logger.error(`Error al liberar relevador ${key}:`, err, 'HW');
    }
  }
  activeRelayRegistry.clear();
}

/**
 * DS18B20 1-Wire Temperature Reading (Pure JS with Timeout Protection)
 */
async function readDS18B20Raw(sensorId) {
  const devicePath = `/sys/bus/w1/devices/${sensorId}/w1_slave`;
  try {
    const readPromise = async () => {
      try {
        await fs.promises.access(devicePath);
      } catch {
        return { value: null, status: 'DISCONNECTED' };
      }

      const data = await fs.promises.readFile(devicePath, 'utf-8');
      const lines = data.split('\n');

      if (lines.length >= 2) {
        if (!lines[0].includes('YES')) {
          return { value: null, status: 'CRC_ERROR' };
        }
        const tempIndex = lines[1].indexOf('t=');
        if (tempIndex !== -1) {
          const tempString = lines[1].substring(tempIndex + 2).trim();
          const tempC = parseFloat(tempString) / 1000.0;
          if (!isNaN(tempC)) {
            if (tempC === 85.0) {
              return { value: tempC, status: 'FAULT_85C' };
            }
            if (tempC === 127.75) {
              return { value: tempC, status: 'FAULT_127C' };
            }
            if (tempC < -55.0 || tempC > 125.0) {
              return { value: tempC, status: 'INVALID_RANGE' };
            }
            return { value: tempC, status: 'OK' };
          }
        }
      }
      return { value: null, status: 'UNKNOWN_ERROR' };
    };

    const timeoutPromise = new Promise((resolve) => 
      setTimeout(() => resolve({ value: null, status: 'READ_TIMEOUT' }), 2000)
    );

    return await Promise.race([readPromise(), timeoutPromise]);
  } catch (err) {
    logger.error(`Error al leer el sensor ${sensorId}`, err, 'HW');
  }
  return { value: null, status: 'UNKNOWN_ERROR' };
}

function getMedian(arr) {
  if (arr.length === 0) return null;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 !== 0) {
    return sorted[mid];
  }
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

const tempCache = {};
const CACHE_TTL_MS = 15000;
const FAILED_CACHE_TTL_MS = 20000;

/**
 * Reads temperature from CPU, 1-wire DS18B20, or Modbus.
 * Implements adaptive cache for normal and failing sensors.
 */
export async function getTemperature(sensorId) {
  const now = Date.now();
  if (sensorId && tempCache[sensorId]) {
    const cached = tempCache[sensorId];
    const ttl = cached.data?.success ? CACHE_TTL_MS : FAILED_CACHE_TTL_MS;
    if (now - cached.timestamp < ttl) {
      return cached.data;
    }
  }

  if (sensorId) {
    const isRTU = sensorId.startsWith('/dev/') || sensorId.includes('tty') || sensorId.includes('COM');
    const isTCP = sensorId.includes('.') || sensorId.startsWith('192.');

    if (isRTU) {
      try {
        const { getModbusRTUClient } = await import('./modbus_honeywell.js');
        const client = getModbusRTUClient(sensorId);
        const temp = await client.readTemperature();
        const valid = Number.isFinite(temp) && temp !== 999;
        const response = { success: valid, temperature: valid ? temp : null, status: valid ? 'OK' : 'MODBUS_ERROR' };
        tempCache[sensorId] = { timestamp: now, data: response };
        return response;
      } catch (err) {
        logger.error('Fallo al importar o leer el sensor Modbus RTU', err, 'HW');
        const response = {success:false,temperature:null,status:'MODBUS_ERROR'};
        tempCache[sensorId] = {timestamp:now,data:response};
        return response;
      }
    } else if (isTCP) {
      try {
        const { getModbusTCPClient } = await import('./modbus_honeywell.js');
        const client = getModbusTCPClient(sensorId);
        const temp = await client.readTemperature();
        const valid = Number.isFinite(temp) && temp !== 999;
        const response = { success: valid, temperature: valid ? temp : null, status: valid ? 'OK' : 'MODBUS_ERROR' };
        tempCache[sensorId] = { timestamp: now, data: response };
        return response;
      } catch (err) {
        logger.error('Fallo al importar o leer el sensor Modbus TCP', err, 'HW');
        const response = {success:false,temperature:null,status:'MODBUS_ERROR'};
        tempCache[sensorId] = {timestamp:now,data:response};
        return response;
      }
    }
  }

  if (sensorId === 'cpu') {
    let response;
    try {
      const tempPath = '/sys/class/thermal/thermal_zone0/temp';
      if (fs.existsSync(tempPath)) {
        const raw = fs.readFileSync(tempPath, 'utf-8');
        const tempC = parseFloat(raw.trim()) / 1000.0;
        if (!isNaN(tempC)) {
          response = { success: true, temperature: parseFloat(tempC.toFixed(2)), status: 'OK' };
        }
      }
    } catch (err) {
      logger.error('Error al leer la temperatura del CPU', err, 'HW');
    }
    if (!response) {
      response = { success: false, temperature: null, status: 'UNAVAILABLE' };
    }
    tempCache[sensorId] = { timestamp: now, data: response };
    return response;
  }

  if (!sensorId && !isMockHardware) return {success:false,temperature:null,status:'UNAVAILABLE'};
  if (isMockHardware) {
    const simulatedTemp = 20.0 + Math.random() * 6.0;
    const response = { success: true, temperature: parseFloat(simulatedTemp.toFixed(2)), status: 'OK' };
    tempCache[sensorId || 'mock'] = { timestamp: now, data: response };
    return response;
  }

  const NUMBER_OF_SAMPLES = config.ONEWIRE_SAMPLES || 1;
  const SAMPLE_DELAY_MS = config.ONEWIRE_SAMPLE_DELAY_MS || 100;
  const NUMBER_OF_ATTEMPTS = config.ONEWIRE_MAX_ATTEMPTS || 2;

  let lastStatus = 'UNKNOWN';

  for (let attempt = 0; attempt < NUMBER_OF_ATTEMPTS; attempt++) {
    const temps = [];
    const sampleStatuses = [];

    for (let sample = 0; sample < NUMBER_OF_SAMPLES; sample++) {
      const result = await readDS18B20Raw(sensorId);
      lastStatus = result.status;
      sampleStatuses.push(result.status);

      if (result.status === 'OK' && result.value !== null) {
        temps.push(result.value);
      } else {
        logger.warn(`Muestra descartada en sensor ${sensorId} debido a estado: ${result.status} (valor: ${result.value !== null ? result.value + '°C' : 'N/A'})`, 'HW');
      }

      if (sample < NUMBER_OF_SAMPLES - 1) {
        await new Promise(resolve => setTimeout(resolve, SAMPLE_DELAY_MS));
      }
    }

    if (temps.length > 0) {
      const medianTemp = getMedian(temps);
      if (medianTemp !== null) {
        const response = { success: true, temperature: parseFloat(medianTemp.toFixed(2)), status: 'OK' };
        tempCache[sensorId] = { timestamp: now, data: response };
        return response;
      }
    }

    // Determine representative status
    if (sampleStatuses.length > 0) {
      const counts = {};
      sampleStatuses.forEach(s => { counts[s] = (counts[s] || 0) + 1; });
      delete counts['OK'];
      const nonOkStatuses = Object.keys(counts);
      if (nonOkStatuses.length > 0) {
        nonOkStatuses.sort((a, b) => counts[b] - counts[a]);
        lastStatus = nonOkStatuses[0];
      }
    }

    logger.warn(`Intento ${attempt + 1} de lectura del sensor 1-Wire ${sensorId} falló. Estado de diagnóstico: ${lastStatus}`, 'HW');
  }

  const response = { success: false, temperature: 999, status: lastStatus, msg: `Error, no temperature (sensor status: ${lastStatus})` };
  tempCache[sensorId] = { timestamp: now, data: response };
  return response;
}

/**
 * Reads selector switches.
 */
export function readSelectorPins() {
  if (isMockHardware) {
    return READ_PIN_SELECTORS.map((pin, index) => ({
      pin: pin,
      status: index % 2 === 0 ? 1 : 0
    }));
  }

  const result = [];
  READ_PIN_SELECTORS.forEach(pin => {
    let status = 0;
    let readSuccess = false;

    try {
      if (!selectorGpios[pin]) {
        selectorGpios[pin] = new Gpio(pin, 'in');
      }
      status = selectorGpios[pin].readSync();
      readSuccess = true;
    } catch (err) {
      if (selectorGpios[pin]) {
        try {
          selectorGpios[pin].unexport();
        } catch (unexportErr) { }
        delete selectorGpios[pin];
      }
    }

    if (!readSuccess) {
      let level = null;
      const execOpts = { encoding: 'utf-8', timeout: 1000, stdio: ['pipe', 'pipe', 'pipe'] };
      
      try {
        // 1. Try pinctrl (standard in Raspberry Pi OS Bookworm)
        try {
          const stdout = execSync(`pinctrl lev ${pin}`, execOpts);
          const val = parseInt(stdout.trim(), 10);
          if (!isNaN(val)) level = val;
        } catch {
          try {
            const stdout = execSync(`pinctrl get ${pin}`, execOpts);
            if (stdout.includes('hi') || stdout.includes('level 1') || stdout.includes('lev=1')) level = 1;
            else if (stdout.includes('lo') || stdout.includes('level 0') || stdout.includes('lev=0')) level = 0;
          } catch { }
        }

        // 2. Try gpioget (gpiod on Linux 6.x+)
        if (level === null) {
          try {
            const stdout = execSync(`gpioget 0 ${pin}`, execOpts);
            const val = parseInt(stdout.trim(), 10);
            if (!isNaN(val)) level = val;
          } catch {
            try {
              const stdout = execSync(`gpioget 4 ${pin}`, execOpts); // RPi 5 chip
              const val = parseInt(stdout.trim(), 10);
              if (!isNaN(val)) level = val;
            } catch { }
          }
        }

        // 3. Fallback: raspi-gpio (older Bullseye/Buster)
        if (level === null) {
          try {
            const stdout = execSync(`raspi-gpio get ${pin}`, execOpts);
            const match = stdout.match(/level=(\d)/);
            if (match) level = parseInt(match[1], 10);
          } catch { }
        }
      } catch { }

      if (level !== null) {
        status = level;
        readSuccess = true;
      }
    }

    if (readSuccess) {
      result.push({ pin: pin, status: status });
    } else {
      logger.debug(`No se pudo leer el pin selector ${pin} (onoff / CLI no disponibles)`, 'HW');
      result.push({ pin: pin, status: 0 });
    }
  });
  return result;
}

export function releaseSelectorPins() {
  Object.keys(selectorGpios).forEach(pin => {
    try {
      selectorGpios[pin].unexport();
    } catch (err) {
      logger.error(`Fallo al liberar/desexportar el pin selector en caché ${pin}`, err, 'HW');
    }
    delete selectorGpios[pin];
  });
}

/**
 * Returns disk space.
 */
export function getDiskSpace() {
  return new Promise(resolve => {
    if (isMockHardware) {
      return resolve({
        usedspace: 14.2,
        freespace: 16.5,
        totalspace: 30.7
      });
    }

    const finish = value => { clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => resolve(null), 2500);
    try {
      exec("df -Pk /", { timeout: 2000, maxBuffer: 65536 }, (err, stdout, stderr) => {
        try {
          if (err || typeof stdout !== 'string' || !stdout.trim()) {
            logger.warn('Disk information unavailable: ' + (stderr || err?.message || 'empty stdout'), 'HW');
            return finish(null);
          }
          const parts = stdout.trim().split('\n').at(-1).trim().split(/\s+/);
          const values = parts.slice(1,4).map(Number);
          if (values.length !== 3 || values.some(n => !Number.isFinite(n) || n < 0) || values[0] <= 0) return finish(null);
          const [totalspace, usedspace, freespace] = values.map(n => Number((n/1024/1024).toFixed(2)));
          finish({totalspace,usedspace,freespace});
        } catch (error) { logger.error('Disk parsing failed',error,'HW');finish(null); }
      });
    } catch(error) {logger.error('df invocation failed',error,'HW');finish(null);}
  });
}

export default {
  isMockHardware,
  GpioRelay,
  getTemperature,
  readSelectorPins,
  releaseSelectorPins,
  releaseAll,
  getDiskSpace
};
