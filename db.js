import fs from 'fs';
import { randomUUID } from 'node:crypto';
import path from 'path';
import moment from 'moment-timezone';
import config from './config.js';
import logger from './logger.js';
import hardware from './hardware.js';

let dataStore = {
  manifest: {
    gatewayId: config.GATEWAY_ID,
    devices: []
  },
  deviceStates: {},
  schedules: [],
  offlineTelemetry: [],
  rejectedTelemetry: []
};
let recoveryRequired = false;
let persistencePending = false;
const backupPath = config.JSON_DB_PATH + '.bak';
function validStore(parsed) {
  return parsed && Array.isArray(parsed.manifest?.devices) &&
    parsed.manifest.devices.every(d => d && typeof d.id === 'string' && d.id.trim()) &&
    new Set(parsed.manifest.devices.map(d => d.id)).size === parsed.manifest.devices.length &&
    (parsed.manifest.gatewayId == null || parsed.manifest.gatewayId === config.GATEWAY_ID) &&
    parsed.deviceStates && typeof parsed.deviceStates === 'object' && !Array.isArray(parsed.deviceStates) &&
    Array.isArray(parsed.schedules) && Array.isArray(parsed.offlineTelemetry);
}
function readValid(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
  if (!validStore(parsed)) throw new Error('Base local no válida');
  return parsed;
}
function outputKey(dev, pin) {
  const number = Number(pin);
  if (!Number.isInteger(number) || number < 0 || (number >= 100 && number < 200 && number > 115)) throw new Error('Pin inválido');
  if (number >= 200) {
    if (typeof dev.device_id !== 'string' || !dev.device_id.trim()) throw new Error('Dirección Modbus ausente');
    return 'modbus:' + dev.device_id.trim();
  }
  return 'pin:' + number;
}

// In-memory buffer for device logs to protect SD card NAND flash from continuous wear
const logBuffer = [];
let logFlushTimer = null;
const LOG_FLUSH_INTERVAL_MS = 5000;
const MAX_BUFFERED_LOGS = 50;

function scheduleLogFlush() {
  if (logFlushTimer) return;
  logFlushTimer = setTimeout(() => {
    logFlushTimer = null;
    db.flushLogs();
  }, LOG_FLUSH_INTERVAL_MS);
}

// In-memory buffer for offline telemetry saves to prevent continuous SD card writes
let telemetrySaveTimer = null;
const TELEMETRY_FLUSH_INTERVAL_MS = 60000; // Batch save to disk every 60s
const MAX_UNSAVED_TELEMETRY = 20;
let unsavedTelemetryCount = 0;

function scheduleTelemetrySave() {
  if (telemetrySaveTimer) return;
  telemetrySaveTimer = setTimeout(() => {
    telemetrySaveTimer = null;
    unsavedTelemetryCount = 0;
    db.save();
  }, TELEMETRY_FLUSH_INTERVAL_MS);
}

export const db = {
  /**
   * Initializes the JSON database, loading it from disk if it exists.
   */
  init: () => {
    try {
      let parsed = null;
      if (fs.existsSync(config.JSON_DB_PATH)) {
        try { parsed = readValid(config.JSON_DB_PATH); }
        catch (err) { logger.error('Base principal inválida; intentando respaldo.', err, 'DB'); }
      }
      if (!parsed && fs.existsSync(backupPath)) {
        try {
          parsed = readValid(backupPath);
          logger.warn('Recuperada configuración desde el último respaldo válido.', 'DB');
        } catch (err) { logger.error('Respaldo local inválido.', err, 'DB'); }
      }
      if (parsed) {
        dataStore = {
          manifest: parsed.manifest,
          deviceStates: parsed.deviceStates,
          schedules: parsed.schedules,
          offlineTelemetry: parsed.offlineTelemetry.map(record => ({ ...record, queueId: record?.queueId || randomUUID() })),
          rejectedTelemetry: Array.isArray(parsed.rejectedTelemetry) ? parsed.rejectedTelemetry : []
        };
        if (parsed.offlineTelemetry.some(record => !record?.queueId)) db.save();
        logger.info('Base local cargada: ' + dataStore.manifest.devices.length + ' dispositivos.', 'DB');
      } else if (fs.existsSync(config.JSON_DB_PATH) || fs.existsSync(backupPath)) {
        recoveryRequired = true;
        logger.error('No hay configuración local válida; se conserva el archivo dañado y se espera un manifiesto válido.', null, 'DB');
      } else db.save();
    } catch (error) {
      recoveryRequired = true;
      logger.error('Fallo al inicializar base local; no se sobrescribe.', error, 'DB');
    }
  },

  /** Atomic primary replacement with validated last-known-good backup. */
  save: () => {
    if (recoveryRequired) { persistencePending = true; return false; }
    const tempPath = config.JSON_DB_PATH + '.tmp';
    try {
      const dataStr = JSON.stringify(dataStore, null, 2);
      if (!validStore(JSON.parse(dataStr))) throw new Error('Estado local inválido');
      if (fs.existsSync(config.JSON_DB_PATH)) {
        try {
          const previous = readValid(config.JSON_DB_PATH);
          fs.writeFileSync(backupPath + '.tmp', JSON.stringify(previous), 'utf-8');
          fs.renameSync(backupPath + '.tmp', backupPath);
        } catch (err) { logger.warn('No se pudo actualizar respaldo válido: ' + err.message, 'DB'); }
      }
      fs.writeFileSync(tempPath, dataStr, 'utf-8');
      if (fs.openSync && fs.fsyncSync && fs.closeSync) {
        const fd = fs.openSync(tempPath, 'r+');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      }
      if (fs.existsSync(config.JSON_DB_PATH)) {
        try { readValid(config.JSON_DB_PATH); } catch {
          if (fs.copyFileSync) fs.copyFileSync(config.JSON_DB_PATH, config.JSON_DB_PATH + '.corrupt');
        }
      }
      fs.renameSync(tempPath, config.JSON_DB_PATH);
      persistencePending = false;
      logger.debug('Base de datos guardada de forma atómica en disco.', 'DB');
      return true;
    } catch (error) {
      persistencePending = true;
      logger.error('Fallo al guardar base local; se conserva la copia previa.', error, 'DB');
      return false;
    }
  },

  /**
   * Overwrites the device manifest and active schedules.
   */
  hasPendingPersistence: () => persistencePending,
  retryPendingPersistence: () => !persistencePending || (!recoveryRequired && db.save()),

  saveManifest: async (manifestData) => {
    const validDevices = Array.isArray(manifestData?.devices) && manifestData.devices.every(
      dev => dev && typeof dev === 'object' && typeof dev.id === 'string' && dev.id.trim() &&
        (dev.schedules == null || Array.isArray(dev.schedules))
    );
    if (!validDevices || (manifestData.gatewayId != null && manifestData.gatewayId !== config.GATEWAY_ID) ||
        new Set(manifestData.devices.map(dev => dev.id)).size !== manifestData.devices.length) {
      logger.error('Manifiesto inválido: se conserva la última configuración local.', null, 'DB');
      return false;
    }
    const previousManifest = dataStore.manifest;
    const previousSchedules = dataStore.schedules;
    const previousStates = JSON.parse(JSON.stringify(dataStore.deviceStates));
    const wasRecovering = recoveryRequired;
    const oldDevices = previousManifest.devices || [];
    const newDevices = manifestData.devices.map(dev => ({...dev}));
    const routes = new Map();
    try {
      for (const dev of newDevices) {
        for (const pin of [dev.pin, dev.compressorPin]) if (pin != null) {
          const key = outputKey(dev, pin);
          if (routes.has(key)) throw new Error('Salida física duplicada: ' + key);
          routes.set(key, dev.id);
        }
      }
      for (const dev of oldDevices) {
        for (const pin of [dev.pin, dev.compressorPin]) if (pin != null) {
          const key = outputKey(dev, pin);
          if (routes.has(key) && routes.get(key) !== dev.id) throw new Error('Transferencia de salida requiere mantenimiento: ' + key);
        }
      }
    } catch (error) {
      logger.error('Manifiesto rechazado; se conserva la configuración local.', error, 'DB');
      return false;
    }
    // Never hot-remap an existing physical output; the old pin may still be energized.
    const route = dev => [
      dev.pin == null ? null : Number(dev.pin),
      dev.compressorPin == null ? null : Number(dev.compressorPin),
      dev.device_id ?? null,
      dev.active_high ? false : dev.active_low !== false
    ];
    const remap = newDevices.find(dev => {
      const old = oldDevices.find(d => d.id === dev.id);
      return old && JSON.stringify(route(old)) !== JSON.stringify(route(dev));
    });
    if (remap) {
      logger.error(`Cambio de salida física en ${remap.id} bloqueado: requiere transición de mantenimiento confirmada. Se conserva el manifiesto local.`, null, 'DB');
      return false;
    }
    const nowStr = moment().tz(config.TIMEZONE).format(config.DATE_TIME_FORMAT);
    
    // Removal is a checked transition, never a fire-and-forget write.
    const removed = oldDevices.filter(old => !newDevices.some(dev => dev.id === old.id));
    for (const old of removed) {
      db.saveDeviceState(old.id, { pendingRemoval: true });
      const activeLow = old.active_high ? false : (old.active_low !== false);
      try {
        for (const pin of [old.compressorPin, old.pin]) if (pin != null) {
          const relay = new hardware.GpioRelay(pin, old.device_id, activeLow);
          if (!await relay.write(1)) throw new Error('Salida no desactivada: ' + pin);
          await relay.release();
        }
      } catch (error) {
        logger.error('Eliminación pendiente: no se confirmó la salida apagada de ' + old.id, error, 'DB');
        return false;
      }
    }
    for (const old of removed) delete dataStore.deviceStates[old.id];

    newDevices.forEach(newDev => {
      const oldDev = oldDevices.find(d => d.id === newDev.id);
      if (oldDev) {
        if (oldDev.setpoint !== newDev.setpoint) {
          const msg = `Cambio de Setpoint para ${newDev.name}: de ${oldDev.setpoint !== null ? oldDev.setpoint + '°C' : 'Ninguno'} a ${newDev.setpoint !== null ? newDev.setpoint + '°C' : 'Ninguno'} (vía Sincronización)`;
          logger.info(msg, 'DB');
          db.writeDeviceLog(newDev.id, msg);
        }
      } else {
        const msg = `Dispositivo registrado: ${newDev.name} con Setpoint inicial de ${newDev.setpoint !== null ? newDev.setpoint + '°C' : 'Ninguno'}`;
        logger.info(msg, 'DB');
        db.writeDeviceLog(newDev.id, msg);
      }

      // Reconciliar estado runtime preservando temporizadores manuales activos
      const existingState = dataStore.deviceStates[newDev.id] || {};
      if (existingState.pendingRemoval) existingState.pendingRemoval = false;
      const localRequest = Date.parse(existingState.lastCommandRequestedAt ?? '');
      const serverRequest = Date.parse(newDev.control_requested_at ?? '');
      const staleRequest = Number.isFinite(localRequest) && (!Number.isFinite(serverRequest) || serverRequest < localRequest);
      const authoritativeRequest = Number.isFinite(serverRequest) && (!Number.isFinite(localRequest) || serverRequest >= localRequest);
      const hasActiveManualTimer = existingState.manual_date && nowStr < existingState.manual_date;
      if (authoritativeRequest) existingState.lastCommandRequestedAt = new Date(serverRequest).toISOString();

      if (newDev.status === 'disabled' || newDev.status === 'inactive' || newDev.status === 'off') {
        dataStore.deviceStates[newDev.id] = {
          ...existingState,
          mode: 'off',
          manual_date: null,
          manual_on: false,
          lastActiveSetpoint: newDev.setpoint ?? existingState.lastActiveSetpoint
        };
      } else if (staleRequest || (hasActiveManualTimer && !authoritativeRequest)) {
        // Preserve local command until the server persists that command or a newer one.
        newDev.mode = existingState.mode || 'manual';
        newDev.manual_date = existingState.manual_date ?? null;
        newDev.manual_on = existingState.manual_on ?? null;
        newDev.manual_expires_at = oldDev?.manual_expires_at ?? null;
        if (staleRequest && oldDev) newDev.setpoint = oldDev.setpoint;
        dataStore.deviceStates[newDev.id] = {
          ...existingState,
          mode: existingState.mode || 'manual',
          manual_date: existingState.manual_date,
          manual_on: existingState.manual_on,
          lastActiveSetpoint: newDev.setpoint ?? existingState.lastActiveSetpoint
        };
      } else if (newDev.mode === 'auto' && !newDev.manual_date) {
        dataStore.deviceStates[newDev.id] = {
          ...existingState,
          mode: 'auto',
          manual_date: null,
          manual_on: null,
          lastActiveSetpoint: newDev.setpoint ?? existingState.lastActiveSetpoint
        };
      } else if (newDev.manual_date !== undefined || newDev.manual_on !== undefined || newDev.mode !== undefined) {
        dataStore.deviceStates[newDev.id] = {
          ...existingState,
          mode: newDev.mode || existingState.mode || 'auto',
          manual_date: newDev.manual_date !== undefined ? newDev.manual_date : (existingState.manual_date ?? null),
          manual_on: newDev.manual_on !== undefined ? newDev.manual_on : (existingState.manual_on ?? null),
          lastActiveSetpoint: newDev.setpoint ?? existingState.lastActiveSetpoint
        };
      }
    });

    dataStore.manifest = {
      gatewayId: manifestData.gatewayId || config.GATEWAY_ID,
      devices: newDevices
    };
    
    // Extract schedules from devices config
    dataStore.schedules = [];
    dataStore.manifest.devices.forEach(dev => {
      if (dev.schedules && Array.isArray(dev.schedules)) {
        dev.schedules.forEach(sch => {
          dataStore.schedules.push({
            ...sch,
            deviceId: dev.id
          });
        });
      }
    });

    recoveryRequired = false;
    if (!db.save()) {
      // No new configuration may become active if it cannot survive a restart.
      dataStore.manifest = previousManifest; dataStore.schedules = previousSchedules;
      dataStore.deviceStates = previousStates; recoveryRequired = wasRecovering;
      for (const old of removed) dataStore.deviceStates[old.id] = { ...dataStore.deviceStates[old.id], pendingRemoval: true };
      logger.error('Manifiesto no confirmado en disco; se conserva la configuración anterior.', null, 'DB');
      return false;
    }
    // A newly accepted configuration gets an immediate recovery copy, not merely
    // the previous (possibly empty) manifest. The primary was already committed.
    try {
      fs.writeFileSync(backupPath + '.tmp', JSON.stringify(dataStore, null, 2), 'utf-8');
      fs.renameSync(backupPath + '.tmp', backupPath);
    } catch (error) { logger.error('Manifiesto guardado, pero respaldo no disponible.', error, 'DB'); }
    logger.success(`Manifiesto sincronizado: ${dataStore.manifest.devices.length} dispositivos, ${dataStore.schedules.length} calendarios registrados.`, 'DB');
    return true;
  },

  /**
   * Gets the gateway manifest.
   */
  getManifest: () => {
    return dataStore.manifest;
  },

  /**
   * Gets the list of devices registered in the manifest.
   */
  getDevices: () => {
    return dataStore.manifest.devices || [];
  },

  /**
   * Gets runtime states of all devices.
   */
  getDeviceStates: () => {
    return dataStore.deviceStates;
  },

  /**
   * Gets the runtime state of a specific device.
   */
  getDeviceState: (deviceId) => {
    return dataStore.deviceStates[deviceId] || { on: false, lastTurnedOff: null, currentVal: null };
  },

  /**
   * Saves the runtime state of a specific device.
   */
  saveDeviceState: (deviceId, state) => {
    const oldState = dataStore.deviceStates[deviceId] || {};
    dataStore.deviceStates[deviceId] = {
      ...oldState,
      ...state,
      updatedAt: new Date().toISOString()
    };

    // Mitigación de desgaste de tarjeta SD: Solo guardar físicamente en disco ante cambios de estado críticos.
    const criticalKeys = ['lastCommandRequestedAt', 'pendingRemoval', 'mode', 'on', 'compressorOn', 'manual_on', 'manual_date', 'lastActiveSetpoint', 'lastTurnedOff', 'lastCompressorOff', 'lastSoftTripKey', 'softTripPendingKey'];
    const hasCriticalChange = Object.keys(state).some(key => {
      return criticalKeys.includes(key) && oldState[key] !== state[key];
    });

    if (hasCriticalChange) return db.save();
    return !persistencePending;
  },

  /**
   * Gets schedules matching a deviceId.
   */
  getSchedulesForDevice: (deviceId) => {
    return dataStore.schedules.filter(sch => String(sch.deviceId) === String(deviceId));
  },

  /**
   * Appends telemetry records to the offline queue with batch disk saving.
   */
  queueTelemetry: (telemetryRecord) => {
    const MAX_OFFLINE_TELEMETRY = config.MAX_OFFLINE_TELEMETRY || 500;
    
    // Trim oldest records if buffer is full to prevent storage exhaustion
    if (dataStore.offlineTelemetry.length >= MAX_OFFLINE_TELEMETRY) {
      const keep = Math.floor(MAX_OFFLINE_TELEMETRY * 0.8);
      const dropped = dataStore.offlineTelemetry.length - keep;
      dataStore.offlineTelemetry = keep ? dataStore.offlineTelemetry.slice(-keep) : [];
      logger.warn(`Cola offline llena: se descartaron ${dropped} registros antiguos; revisar almacenamiento y conectividad.`, 'DB');
    }

    const queueId = telemetryRecord.queueId || randomUUID();
    dataStore.offlineTelemetry.push({
      ...telemetryRecord,
      queueId,
      queuedAt: new Date().toISOString()
    });

    unsavedTelemetryCount++;
    if (unsavedTelemetryCount >= MAX_UNSAVED_TELEMETRY) {
      if (telemetrySaveTimer) {
        clearTimeout(telemetrySaveTimer);
        telemetrySaveTimer = null;
      }
      unsavedTelemetryCount = 0;
      db.save();
    } else {
      scheduleTelemetrySave();
    }
    logger.debug(`Telemetría en cola. Total en cola: ${dataStore.offlineTelemetry.length}`, 'DB');
    return queueId;
  },

  /**
   * Immediately flushes any unsaved offline telemetry queue to disk.
   */
  flushQueuedTelemetrySync: () => {
    if (telemetrySaveTimer) {
      clearTimeout(telemetrySaveTimer);
      telemetrySaveTimer = null;
    }
    unsavedTelemetryCount = 0;
    db.save();
  },

  /**
   * Retrieves all queued telemetry records.
   */
  getQueuedTelemetry: () => {
    return dataStore.offlineTelemetry;
  },

  getRejectedTelemetry: () => dataStore.rejectedTelemetry,
  quarantineTelemetry: (queueId, reason) => {
    const record = dataStore.offlineTelemetry.find(item => item.queueId === queueId);
    if (!record) return false;
    const queued = dataStore.offlineTelemetry;
    const rejected = dataStore.rejectedTelemetry;
    dataStore.offlineTelemetry = queued.filter(item => item.queueId !== queueId);
    const retained = [...rejected, { ...record, rejectedAt: new Date().toISOString(), reason: String(reason || 'rejected').slice(0, 200) }];
    const limit = config.MAX_OFFLINE_TELEMETRY || 2000;
    if (retained.length > limit) logger.warn('Límite de cuarentena alcanzado; se conservan los últimos ' + limit + ' registros rechazados.', 'DB');
    dataStore.rejectedTelemetry = retained.slice(-limit);
    if (!db.save()) {
      dataStore.offlineTelemetry = queued;
      dataStore.rejectedTelemetry = rejected;
      return false;
    }
    logger.warn('Telemetría trasladada a cola de rechazados para diagnóstico: ' + queueId, 'DB');
    return true;
  },

  /** Removes only the exact records that were accepted, never newly queued records. */
  removeQueuedTelemetryByIds: (ids) => {
    const selected = new Set(ids);
    dataStore.offlineTelemetry = dataStore.offlineTelemetry.filter(record => !selected.has(record.queueId));
    unsavedTelemetryCount += selected.size;
    if (unsavedTelemetryCount >= MAX_UNSAVED_TELEMETRY) db.flushQueuedTelemetrySync();
    else scheduleTelemetrySave();
  },

  /**
   * Clears the telemetry queue up to a certain count.
   */
  clearQueuedTelemetry: (count) => {
    if (count >= dataStore.offlineTelemetry.length) {
      dataStore.offlineTelemetry = [];
    } else {
      dataStore.offlineTelemetry = dataStore.offlineTelemetry.slice(count);
    }
    if (telemetrySaveTimer) {
      clearTimeout(telemetrySaveTimer);
      telemetrySaveTimer = null;
    }
    unsavedTelemetryCount = 0;
    db.save();
    logger.info(`Cola de telemetría limpiada. Restantes: ${dataStore.offlineTelemetry.length}`, 'DB');
  },

  /**
   * Enqueues a log entry with batch buffering to prevent SD card wear.
   */
  writeDeviceLog: (deviceId, message) => {
    const timestamp = moment().tz(config.TIMEZONE).format('YYYY-MM-DD HH:mm:ss.SSS');
    logBuffer.push({ deviceId, entry: `[${timestamp}] ${message}\n` });

    if (logBuffer.length >= MAX_BUFFERED_LOGS) {
      db.flushLogs();
    } else {
      scheduleLogFlush();
    }
  },

  /**
   * Flushes buffered device log entries to disk in batch with file size rotation.
   */
  flushLogs: () => {
    if (logFlushTimer) {
      clearTimeout(logFlushTimer);
      logFlushTimer = null;
    }
    if (logBuffer.length === 0) return;

    const entriesToFlush = logBuffer.splice(0, logBuffer.length);
    const logsByDevice = {};

    entriesToFlush.forEach(item => {
      if (!logsByDevice[item.deviceId]) logsByDevice[item.deviceId] = [];
      logsByDevice[item.deviceId].push(item.entry);
    });

    try {
      const logsDir = path.join(path.dirname(config.JSON_DB_PATH), 'logs');
      if (!fs.existsSync(logsDir)) {
        fs.mkdirSync(logsDir, { recursive: true });
      }

      for (const [deviceId, lines] of Object.entries(logsByDevice)) {
        const logFile = path.join(logsDir, `dispositivo_${deviceId}.log`);

        // Log file rotation at 1MB
        if (fs.existsSync(logFile)) {
          try {
            const stats = fs.statSync(logFile);
            if (stats.size > 1024 * 1024) {
              const backupFile = `${logFile}.1`;
              if (fs.existsSync(backupFile)) {
                try { fs.unlinkSync(backupFile); } catch {}
              }
              fs.renameSync(logFile, backupFile);
            }
          } catch {}
        }

        fs.appendFileSync(logFile, lines.join(''), 'utf-8');
      }
    } catch (err) {
      logger.error('Error al volcar logs de dispositivos en disco:', err, 'DB');
    }
  }
};

export default db;
