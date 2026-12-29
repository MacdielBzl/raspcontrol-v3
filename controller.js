import moment from 'moment-timezone';
import config from './config.js';
import logger from './logger.js';
import db from './db.js';
import hardware from './hardware.js';
import wsClient from './websocket.js';
import { isScheduleActiveAt } from './schedule.js';

// Cache for instanced hardware relays to avoid re-exporting pins
const relayPins = {};

// Reference timestamp for boot protection against immediate restarts
const gatewayStartTime = Date.now();

/**
 * Helper to get or create a GpioRelay instance for a pin.
 */
function getRelayInstance(pin, deviceId, activeLow = true) {
  const normalizedPin = Number(pin);
  const key = `${normalizedPin}-${deviceId || ''}`;
  if (!relayPins[key]) {
    relayPins[key] = new hardware.GpioRelay(normalizedPin, deviceId, activeLow);
  }
  return relayPins[key];
}

/**
 * Checks if the current local time falls within a schedule's active window.
 * Properly handles midnight transitions (e.g., 22:00:00 to 06:00:00 across days).
 */
function isScheduleActive(sch) {
  try { return isScheduleActiveAt(sch, new Date(), config.TIMEZONE); }
  catch (error) { logger.error('Calendario inválido; se omite sin detener otros equipos.', error, 'CTRL'); return false; }
}

// Serialize configuration, commands and the hardware loop. Coalesce periodic ticks.
let controlTail = Promise.resolve();
let periodicRun = null;
const outputEvidence = new Map();
function serialize(task) {
  const next = controlTail.then(task);
  controlTail = next.catch(error => logger.error('Error en tarea de control serializada.', error, 'CTRL'));
  return next;
}
const requiresParent = dev => dev.equipment_id != null && String(dev.equipment_id) !== '';
const findParent = (devices, dev) => devices.find(d => String(d.id) === String(dev.equipment_id) || (d._id != null && String(d._id) === String(dev.equipment_id)));
const wantsRun = (dev, target) => typeof target === 'object' && target !== null
  ? Boolean(dev.compressorPin != null ? target.compressor : target.fan) : Boolean(target);
function forceOff(target) {
  if (target && typeof target === 'object') { target.fan = target.lockout === true; target.compressor = false; }
  return typeof target === 'object' ? target : false;
}
function dependencyOrder(devices) {
  const ordered = [], visiting = new Set(), visited = new Set();
  function visit(dev) {
    if (visited.has(dev.id) || visiting.has(dev.id)) return;
    visiting.add(dev.id);
    const parent = requiresParent(dev) && findParent(devices, dev);
    if (parent) visit(parent);
    visiting.delete(dev.id); visited.add(dev.id); ordered.push(dev);
  }
  devices.forEach(visit);
  return ordered;
}

export const controller = {
  /**
   * Inicializa el gestor del lazo de control.
   */
  init: () => {
    logger.info('Inicializando el gestor del lazo de control...', 'CTRL');
    controller.run();
  },

  /**
   * Punto de entrada principal para ejecutar un ciclo del lazo de control con cola de ejecución segura.
   */
  run: () => {
    if (periodicRun) return periodicRun;
    periodicRun = serialize(() => controller.runOnce()).finally(() => { periodicRun = null; });
    return periodicRun;
  },

  applyManifest: (manifest, stillCurrent = () => true) => serialize(async () => {
    if (!stillCurrent()) return false;
    const before = db.getDevices();
    const accepted = await db.saveManifest(manifest);
    for (const old of before) if (db.getDeviceState(old.id).pendingRemoval === true) {
      for (const pin of [old.pin,old.compressorPin]) if (pin != null) delete relayPins[String(Number(pin))+'-'+(old.device_id||'')];
      outputEvidence.delete(old.id);
    }
    if (!accepted) return false;
    // Discard evidence and cached handles for removed devices/pins only.
    const currentIds = new Set(db.getDevices().map(dev => dev.id));
    for (const id of outputEvidence.keys()) if (!currentIds.has(id)) outputEvidence.delete(id);
    for (const old of before) if (!currentIds.has(old.id)) for (const pin of [old.pin,old.compressorPin]) if (pin != null) delete relayPins[String(Number(pin))+'-'+(old.device_id||'')];
    await controller.runOnce();
    return true;
  }),

  runOnce: async () => {
    try {
      db.retryPendingPersistence?.();
      const devices = db.getDevices();
      if (devices.length === 0) {
        logger.debug('No hay dispositivos cargados en el manifiesto. Omitiendo ciclo de control.', 'CTRL');
        return;
      }

      logger.debug('Ejecutando ciclo del lazo de control...', 'CTRL');

      // 1. Recopilar lecturas de sensores de temperatura de manera secuencial para evitar contención en el bus 1-Wire
      const tempReadings = {};
      for (const dev of devices) {
        if (dev.tempId) {
          let res;
          try {
            if (typeof dev.tempId !== 'string') throw new TypeError('tempId debe ser texto');
            res = await hardware.getTemperature(dev.tempId);
          } catch (error) {
            logger.error('Sensor no disponible para ' + dev.name, error, 'CTRL');
            res = { success: false, status: 'ERROR' };
          }
          const status = (res && res.status) || 'ERROR';
          if (res && res.success && Number.isFinite(res.temperature)) {
            tempReadings[dev.id] = res.temperature;
            db.saveDeviceState(dev.id, { currentVal: res.temperature, sensorStatus: status });
            logger.info(`Lectura de temperatura para ${dev.name}: ${res.temperature}°C (Estado Sensor: ${status})`, 'CTRL');
            db.writeDeviceLog(dev.id, `Lectura de temperatura: ${res.temperature}°C (Estado Sensor: ${status})`);
          } else {
            db.saveDeviceState(dev.id, { sensorStatus: status });
            logger.warn(`Fallo al leer la temperatura para ${dev.name} (tempId: ${dev.tempId}) - Estado Sensor: ${status}`, 'CTRL');
            db.writeDeviceLog(dev.id, `Error en la lectura de temperatura - Estado Sensor: ${status}`);
          }
        }
      }

      // 2. Evaluar los estados objetivo para cada dispositivo basados en calendarios y termostatos
      const targetStates = {};
      
      for (const dev of devices) {
        // Comprobar si el dispositivo está deshabilitado o inactivo en el sistema
        const isDisabled = dev.status === 'disabled' || dev.status === 'inactive' || dev.status === 'off' || db.getDeviceState(dev.id).pendingRemoval === true;
        if (isDisabled) {
          logger.info(`Dispositivo ${dev.name} está DESHABILITADO en el sistema. Forzando relevadores a APAGADO.`, 'CTRL');
          db.writeDeviceLog(dev.id, 'Dispositivo deshabilitado en el sistema: forzando apagado de relevadores.');
          if (dev.type === 'hvac' || dev.compressorPin != null) {
            targetStates[dev.id] = { fan: false, compressor: false };
          } else {
            targetStates[dev.id] = false;
          }
          continue;
        }

        const devType = String(dev.type || '').toLowerCase();
        // Sistema de 2 Relevadores: HVAC unificado o Conmutador de Transferencia (Selector + Marcha)
        const isTransferSwitch = dev.isTransferSwitch || (dev.compressorPin != null && devType !== 'hvac');

        // Encontrar calendarios activos para este dispositivo con resolución de prioridad
        const schedules = db.getSchedulesForDevice(dev.id);
        const activeSchedules = schedules.filter(isScheduleActive);
        // Si hay múltiples calendarios activos, priorizar acciones de apagado o bloqueo (seguridad/ahorro)
        let activeSch = null;
        if (activeSchedules.length > 0) {
          activeSch = activeSchedules.find(s => s.action?.lockout === true || s.action?.offMode === 'lockout') ||
            activeSchedules.find(s => s.action?.on === false) || activeSchedules[0];
        }
        
        let desiredOn = false;
        let isLockout = false;
        let shouldSoftTrip = false;
        let softTripKey = null;
        let activeSetpoint = dev.setpoint != null && !isNaN(Number(dev.setpoint)) ? Number(dev.setpoint) : null;
        
        // Verificación de anulación manual
        const currentState = db.getDeviceState(dev.id);
        const isExplicitAuto = (currentState.mode === 'auto' || dev.mode === 'auto') && !dev.manual_date;
        const isExplicitManual = currentState.mode === 'manual' || dev.mode === 'manual';
        
        let manualActive = false;
        const manualOn = currentState.manual_on !== undefined ? currentState.manual_on : (dev.manual_on !== undefined ? dev.manual_on : (currentState.on !== undefined ? currentState.on : false));

        if (!isExplicitAuto) {
          const manualDate = dev.manual_date || currentState.manual_date || null;
          if (manualDate) {
            const nowStr = moment().tz(config.TIMEZONE).format(config.DATE_TIME_FORMAT);
            manualActive = dev.manual_expires_at ? Date.now() < new Date(dev.manual_expires_at).getTime() : nowStr < manualDate;
          } else if (isExplicitManual) {
            // Modo manual permanente: no expira automáticamente
            manualActive = true;
          }
        }

        const scheduledLockout = activeSch && (activeSch.action?.lockout === true || activeSch.action?.offMode === 'lockout');
        if (scheduledLockout) {
          desiredOn = false;
          isLockout = isTransferSwitch;
        } else if (currentState.mode === 'off' || dev.mode === 'off') {
          desiredOn = false;
        } else if (manualActive) {
          desiredOn = manualOn === true;
          logger.debug(`Control manual activo para el dispositivo ${dev.name}: forzando estado a ${desiredOn ? 'ENCENDIDO' : 'APAGADO'}`, 'CTRL');
          db.writeDeviceLog(dev.id, `Control manual activo: forzando estado a ${desiredOn ? 'ENCENDIDO' : 'APAGADO'}`);
        } else if (activeSch) {
          if (activeSch.action && activeSch.action.setpoint != null && !isNaN(Number(activeSch.action.setpoint))) {
            activeSetpoint = Number(activeSch.action.setpoint);
          }
          desiredOn = activeSch.action?.on !== false;
          logger.debug(`Calendario activo aplicado para ${dev.name}: estado deseado ${desiredOn ? 'ENCENDIDO' : 'APAGADO'}`, 'CTRL');

          if (!desiredOn && isTransferSwitch) {
            isLockout = Boolean(activeSch.action?.lockout === true || activeSch.action?.offMode === 'lockout');
            if (!isLockout) {
              const currentWindowKey = `${activeSch.startTime || '0'}_${activeSch.endTime || '0'}`;
              if (currentState.lastSoftTripKey !== currentWindowKey) {
                shouldSoftTrip = true;
                softTripKey = currentWindowKey;
              }
            }
          }
        }

        // Restablecer la llave de soft trip cuando no hay calendario activo o el calendario es de encendido
        if (isTransferSwitch && (desiredOn || !activeSch) && currentState.lastSoftTripKey) {
          db.saveDeviceState(dev.id, { lastSoftTripKey: null });
        }

        // Registrar cambios de setpoint dinámicamente si cambia el setpoint activo
        const lastActiveSetpoint = currentState.lastActiveSetpoint !== undefined ? currentState.lastActiveSetpoint : null;
        if (activeSetpoint !== lastActiveSetpoint) {
          const msg = `Cambio de Setpoint activo para ${dev.name}: de ${lastActiveSetpoint !== null ? lastActiveSetpoint + '°C' : 'Ninguno'} a ${activeSetpoint !== null ? activeSetpoint + '°C' : 'Ninguno'}`;
          logger.info(msg, 'CTRL');
          db.writeDeviceLog(dev.id, msg);
          db.saveDeviceState(dev.id, { lastActiveSetpoint: activeSetpoint });
        }

        if (devType === 'hvac' || dev.compressorPin != null) {
          let targetPin1 = false; // Ventilador (HVAC) o Selector Local/Remoto (Transfer Switch)
          let targetPin2 = false; // Compresor (HVAC) o Señal de Marcha (Transfer Switch)

          if (isTransferSwitch && isLockout) {
            // Modo Secuestro Remoto Total (Lockout): Selector a Remoto (NC abierto / Botonera bloqueada) y Marcha apagada
            targetPin1 = true;
            targetPin2 = false;
            logger.info(`[Conmutador Transferencia] ${dev.name}: Modo SECUESTRO REMOTO TOTAL (Lockout) activo. Botonera física inhibida.`, 'CTRL');
          } else if (desiredOn) {
            targetPin1 = true; // Selector a Modo Remoto (o Ventilador encendido)

            if (dev.tempId && activeSetpoint !== null) {
              if (tempReadings[dev.id] !== undefined && !isNaN(tempReadings[dev.id])) {
                const currentTemp = tempReadings[dev.id];
                
                // Histéresis de Enfriamiento / Termostato (ENCENDIDO si > setpoint + 0.5, APAGADO si < setpoint - 0.5)
                if (currentTemp > (activeSetpoint + 0.5)) {
                  targetPin2 = true;
                } else if (currentTemp < (activeSetpoint - 0.5)) {
                  targetPin2 = false;
                } else {
                  // Banda muerta de histéresis: mantener estado actual
                  targetPin2 = currentState.compressorOn || false;
                }
                const labelTag = isTransferSwitch ? '[Conmutador Transferencia]' : '[Termostato HVAC]';
                logger.info(`${labelTag} ${dev.name}: Temp actual = ${currentTemp}°C, Setpoint = ${activeSetpoint}°C. Marcha/Compresor objetivo: ${targetPin2 ? 'ENCENDIDO' : 'APAGADO'} (Estado actual: ${currentState.compressorOn ? 'ENCENDIDO' : 'APAGADO'})`, 'CTRL');
              } else {
                // Falló la lectura del sensor de temperatura, apagar la carga por seguridad
                logger.warn(`Fallo de seguridad: falta lectura de temperatura para ${dev.name}. Forzando apagado de marcha/compresor.`, 'CTRL');
                db.writeDeviceLog(dev.id, 'Fallo de seguridad: falta lectura de temperatura. Forzando apagado de marcha/compresor.');
                targetPin2 = false;
              }
            } else {
              // Si no tiene sensor de temperatura configurado o no hay setpoint activo,
              // la marcha/compresor sigue directamente la orden del equipo.
              targetPin2 = true;
            }
          } else {
            const labelTag = isTransferSwitch ? '[Conmutador Transferencia]' : '[Termostato HVAC]';
            logger.info(`${labelTag} ${dev.name}: Equipo apagado/en reposo (Botonera física habilitada si es conmutador).`, 'CTRL');
          }

          targetStates[dev.id] = {
            fan: targetPin1,
            compressor: targetPin2,
            shouldSoftTrip: Boolean(shouldSoftTrip),
            softTripKey,
            lockout: isTransferSwitch && isLockout
          };

        } else {
          // Relevador estándar único / Temporizador / Tomacorriente
          let targetOn = desiredOn;
          const isThermostat = devType === 'heater' || devType === 'compressor';

          if (isThermostat) {
            if (desiredOn && activeSetpoint !== null) {
              if (tempReadings[dev.id] !== undefined && !isNaN(tempReadings[dev.id])) {
                const currentTemp = tempReadings[dev.id];

                if (dev.type === 'heater') {
                  // Lógica de calefacción
                  if (currentTemp < (activeSetpoint - 0.5)) {
                    targetOn = true;
                  } else if (currentTemp > (activeSetpoint + 0.5)) {
                    targetOn = false;
                  } else {
                    targetOn = currentState.on || false;
                  }
                  logger.info(`[Termostato Calefactor] ${dev.name}: Temp actual = ${currentTemp}°C, Setpoint = ${activeSetpoint}°C. Calefactor objetivo: ${targetOn ? 'ENCENDIDO' : 'APAGADO'} (Estado actual: ${currentState.on ? 'ENCENDIDO' : 'APAGADO'})`, 'CTRL');
                } else if (dev.type === 'compressor') {
                  // Lógica de enfriamiento
                  if (currentTemp > (activeSetpoint + 0.5)) {
                    targetOn = true;
                  } else if (currentTemp < (activeSetpoint - 0.5)) {
                    targetOn = false;
                  } else {
                    targetOn = currentState.on || false;
                  }
                  logger.info(`[Termostato Compresor] ${dev.name}: Temp actual = ${currentTemp}°C, Setpoint = ${activeSetpoint}°C. Compresor objetivo: ${targetOn ? 'ENCENDIDO' : 'APAGADO'} (Estado actual: ${currentState.on ? 'ENCENDIDO' : 'APAGADO'})`, 'CTRL');
                }
              } else {
                // Falta lectura del sensor, forzar apagado por seguridad
                logger.warn(`Fallo de seguridad: falta lectura de temperatura para ${dev.name}. Forzando apagado.`, 'CTRL');
                db.writeDeviceLog(dev.id, 'Fallo de seguridad: falta lectura de temperatura. Forzando apagado.');
                targetOn = false;
              }
            } else if (!desiredOn && activeSetpoint !== null) {
              logger.info(`[Termostato] ${dev.name}: Dispositivo apagado/deshabilitado por control manual o fuera de calendario.`, 'CTRL');
            }
          }

          targetStates[dev.id] = targetOn;
        }
      }

      // 4. Aplicar salvaguardas de ciclo corto con protección de arranque de gateway (espera_para_encender)
      const now = Date.now();
      for (const dev of devices) {
        const dType = String(dev.type || '').toLowerCase();
        const isHvac = dType === 'hvac' || dev.compressorPin != null;
        const waitTimeSeconds = Number(dev.wait_to_turn_on || 0);

        if (waitTimeSeconds > 0) {
          if (isHvac) {
            const target = targetStates[dev.id];
            if (target && target.compressor) {
              const currentState = db.getDeviceState(dev.id);
              if (!currentState.compressorOn || now - gatewayStartTime < waitTimeSeconds * 1000) {
                // Considerar el último apagado o el inicio del gateway para proteger compresores tras cortes eléctricos
                const lastOff = Math.max(currentState.lastCompressorOff || 0, gatewayStartTime);
                const secondsSinceOff = (now - lastOff) / 1000;

                if (secondsSinceOff < waitTimeSeconds) {
                  const remaining = Math.round(waitTimeSeconds - secondsSinceOff);
                  logger.info(`[Protección Ciclo Corto] Retrasando compresor HVAC de ${dev.name} (espera_para_encender: ${waitTimeSeconds}s). Restante: ${remaining}s`, 'CTRL');
                  db.writeDeviceLog(dev.id, `Protección contra ciclo corto activa. Retrasando arranque del compresor. Restante: ${remaining}s`);
                  target.compressor = false;
                }
              }
            }
          } else {
            if (targetStates[dev.id]) {
              const currentState = db.getDeviceState(dev.id);
              if (!currentState.on || now - gatewayStartTime < waitTimeSeconds * 1000) {
                const lastOff = Math.max(currentState.lastCompressorOff || 0, gatewayStartTime);
                const secondsSinceOff = (now - lastOff) / 1000;

                if (secondsSinceOff < waitTimeSeconds) {
                  const remaining = Math.round(waitTimeSeconds - secondsSinceOff);
                  logger.info(`[Protección Ciclo Corto] Retrasando ${dev.name} (espera_para_encender: ${waitTimeSeconds}s). Restante: ${remaining}s`, 'CTRL');
                  db.writeDeviceLog(dev.id, `Protección contra ciclo corto activa. Retrasando arranque. Restante: ${remaining}s`);
                  targetStates[dev.id] = false;
                }
              }
            }
          }
        }
      }

      // Recompute dependencies AFTER restart-delay safeguards. Missing/invalid/cyclic
      // parent relations cannot grant permission. Shutting down children first avoids
      // leaving dependents running solely on a stale desired-parent value.
      const ordered = dependencyOrder(devices);
      for (let pass = 0; pass < devices.length; pass++) {
        for (const dev of ordered) if (requiresParent(dev)) {
          const parent = findParent(devices, dev);
          if (!parent || parent === dev || !wantsRun(parent, targetStates[parent.id])) {
            targetStates[dev.id] = forceOff(targetStates[dev.id]);
          }
        }
      }
      const available = new Set();
      const requestedOff = ordered.filter(dev => !wantsRun(dev, targetStates[dev.id])).reverse();
      const requestedOn = ordered.filter(dev => wantsRun(dev, targetStates[dev.id]));
      for (const dev of [...requestedOff, ...requestedOn]) {
        outputEvidence.delete(dev.id);
        if (requiresParent(dev)) {
          const parent = findParent(devices, dev);
          if (!parent || !available.has(parent.id)) targetStates[dev.id] = forceOff(targetStates[dev.id]);
        }
        const dType = String(dev.type || '').toLowerCase();
        const isTransferSwitch = dev.isTransferSwitch || (dev.compressorPin != null && dType !== 'hvac');
        const isHvac = dType === 'hvac' || dev.compressorPin != null;
        const activeLow = dev.active_high ? false : (dev.active_low !== false);

        if (isHvac) {
          const target = targetStates[dev.id];
          const currentState = db.getDeviceState(dev.id);
          const namePin1 = isTransferSwitch ? 'Selector Modo Remoto' : 'Ventilador';
          const namePin2 = isTransferSwitch ? 'Marcha / Arranque' : 'Compresor';

          const relay1 = dev.pin != null ? getRelayInstance(dev.pin, dev.device_id, activeLow) : null;
          const relay2 = dev.compressorPin != null ? getRelayInstance(dev.compressorPin, dev.device_id, activeLow) : null;

          // Secuencia segura de conmutación:
          // Al APAGAR: Apagar primero la marcha/compresor (Pin 2), esperar desexcitación, y luego apagar selector (Pin 1) a NC.
          // Complete an interrupted soft trip before accepting any new desired state.
          if (isTransferSwitch && currentState.softTripPendingKey) {
            target.compressor = false;
            target.fan = false;
          }
          const isTurningOffBoth = !target.compressor && !target.fan;

          if (isTurningOffBoth) {
            // 1. Apagar Relevador 2 (Marcha / Compresor)
            if (dev.compressorPin != null && (target.compressor !== currentState.compressorOn || !relay2.hasBeenWritten)) {
              logger.info(`Cambiando ${namePin2} de ${dev.name} (Pin ${dev.compressorPin}) a APAGADO`, 'CTRL');
              db.writeDeviceLog(dev.id, `${namePin2} cambiado a APAGADO (Pin ${dev.compressorPin})`);
              if (await relay2.write(1)) db.saveDeviceState(dev.id, { compressorOn: false, lastCompressorOff: Date.now() });
              else {
                logger.error(`No se pudo aplicar ${namePin2} en ${dev.name}; se conserva estado previo y se reintentará.`, null, 'CTRL');
                continue;
              }

              if (isTransferSwitch) {
                // Pequeña pausa de seguridad antes de soltar el selector
                await new Promise(resolve => setTimeout(resolve, 800));
              }
            }

            // 2. Si se solicitó un pulso de desconexión activa (Soft Trip) para romper la retención de un contactor encendido en local
            if (isTransferSwitch && currentState.softTripPendingKey && dev.pin != null) {
              // A previous pulse started but NC was not confirmed. Retry release only.
              if (await relay1.write(1)) {
                db.saveDeviceState(dev.id, { on: false, lastSoftTripKey: currentState.softTripPendingKey, softTripPendingKey: null });
              } else logger.error(`No se pudo regresar el selector a NC en ${dev.name}; se reintentará.`, null, 'CTRL');
              continue;
            } else if (isTransferSwitch && target.shouldSoftTrip && dev.pin != null) {
              logger.info(`[Conmutador Transferencia] Emitiendo pulso de desconexión activa (Soft Trip) en ${dev.name} (Pin ${dev.pin}) para botar retención local...`, 'CTRL');
              db.writeDeviceLog(dev.id, `Pulso de desconexión activa (Soft Trip) emitido en Pin ${dev.pin} para botar retención local.`);
              if (!await relay1.write(0)) { logger.error(`No se pudo iniciar soft trip en ${dev.name}; se conserva estado previo.`, null, 'CTRL'); continue; }
              db.saveDeviceState(dev.id, { softTripPendingKey: target.softTripKey });
              await new Promise(resolve => setTimeout(resolve, 2000));
              const released = await relay1.write(1); // Regresar selector a NC
              if (released) {
                logger.info(`[Conmutador Transferencia] Selector regresó a NC en ${dev.name}. Botonera física local habilitada para rearme manual.`, 'CTRL');
                db.saveDeviceState(dev.id, { on: false, lastSoftTripKey: target.softTripKey, softTripPendingKey: null });
              } else logger.error(`No se pudo regresar el selector a NC en ${dev.name}; se conserva estado previo.`, null, 'CTRL');
            } else if (dev.pin != null && (target.fan !== currentState.on || !relay1.hasBeenWritten)) {
              // 3. Apagar Relevador 1 (Selector / Ventilador) a NC
              logger.info(`Cambiando ${namePin1} de ${dev.name} (Pin ${dev.pin}) a APAGADO (Retorno a NC / Local)`, 'CTRL');
              db.writeDeviceLog(dev.id, `${namePin1} cambiado a APAGADO (Pin ${dev.pin})`);
              if (await relay1.write(1)) db.saveDeviceState(dev.id, { on: false });
              else logger.error(`No se pudo aplicar ${namePin1} en ${dev.name}; se conserva estado previo y se reintentará.`, null, 'CTRL');
            }

          } else {
            // Al ENCENDER (o mantener encendido / secuestro remoto):
            // 1. Encender Relevador 1 (Selector a Remoto / Ventilador)
            if (dev.pin != null && (target.fan !== currentState.on || !relay1.hasBeenWritten)) {
              logger.info(`Cambiando ${namePin1} de ${dev.name} (Pin ${dev.pin}) a ${target.fan ? 'ENCENDIDO' : 'APAGADO'}`, 'CTRL');
              db.writeDeviceLog(dev.id, `${namePin1} cambiado a ${target.fan ? 'ENCENDIDO' : 'APAGADO'} (Pin ${dev.pin})`);
              if (await relay1.write(target.fan ? 0 : 1)) db.saveDeviceState(dev.id, { on: target.fan });
              else { logger.error(`No se pudo aplicar ${namePin1} en ${dev.name}; se conserva estado previo y se reintentará.`, null, 'CTRL'); continue; }

              if (target.fan && target.compressor) {
                const powerOnWait = Number(dev.power_on_wait || (isTransferSwitch ? 2 : 0));
                if (powerOnWait > 0) {
                  logger.info(`[Retraso de Conmutación] Esperando ${powerOnWait}s para estabilización antes de activar ${namePin2} en ${dev.name}...`, 'CTRL');
                  await new Promise(resolve => setTimeout(resolve, powerOnWait * 1000));
                }
              }
            }

            // 2. Encender/Apagar Relevador 2 (Marcha / Compresor)
            if (dev.compressorPin != null && (target.compressor !== currentState.compressorOn || !relay2.hasBeenWritten)) {
              logger.info(`Cambiando ${namePin2} de ${dev.name} (Pin ${dev.compressorPin}) a ${target.compressor ? 'ENCENDIDO' : 'APAGADO'}`, 'CTRL');
              db.writeDeviceLog(dev.id, `${namePin2} cambiado a ${target.compressor ? 'ENCENDIDO' : 'APAGADO'} (Pin ${dev.compressorPin})`);
              if (!await relay2.write(target.compressor ? 0 : 1)) { logger.error(`No se pudo aplicar ${namePin2} en ${dev.name}; se conserva estado previo y se reintentará.`, null, 'CTRL'); continue; }
              
              const extraState = { compressorOn: target.compressor };
              if (!target.compressor) {
                extraState.lastCompressorOff = Date.now();
              }
              
              db.saveDeviceState(dev.id, extraState);
            }
          }
          // A successful output is command evidence, not contactor/process feedback.
          const fanApplied = !relay1 || (relay1.hasBeenWritten && db.getDeviceState(dev.id).on === target.fan);
          const compressorApplied = !relay2 || (relay2.hasBeenWritten && db.getDeviceState(dev.id).compressorOn === target.compressor);
          if (fanApplied && compressorApplied && (relay1 || relay2) && !db.getDeviceState(dev.id).softTripPendingKey) {
            outputEvidence.set(dev.id, hardware.isMockHardware ? 'simulated' : 'output_applied');
            if (wantsRun(dev, target)) available.add(dev.id);
          }

        } else {
          // Relevador estándar único
          if (dev.pin == null) continue;

          const targetOn = targetStates[dev.id];
          const currentState = db.getDeviceState(dev.id);
          const relay = getRelayInstance(dev.pin, dev.device_id, activeLow);

          if (targetOn !== currentState.on || !relay.hasBeenWritten) {
            logger.info(`Cambiando dispositivo ${dev.name} (Pin ${dev.pin}) a ${targetOn ? 'ENCENDIDO' : 'APAGADO'}`, 'CTRL');
            db.writeDeviceLog(dev.id, `Dispositivo cambiado a ${targetOn ? 'ENCENDIDO' : 'APAGADO'} (Pin ${dev.pin})`);
            
            if (targetOn) {
              if (!await relay.write(0)) { logger.error(`No se pudo aplicar salida de ${dev.name}; se conserva estado previo y se reintentará.`, null, 'CTRL'); continue; }
              db.saveDeviceState(dev.id, { on: true });
              
              const powerOnWait = Number(dev.power_on_wait || 0);
              if (powerOnWait > 0) {
                logger.info(`[Retraso de Arranque] Esperando power_on_wait (${powerOnWait}s) antes de continuar para ${dev.name}...`, 'CTRL');
                await new Promise(resolve => setTimeout(resolve, powerOnWait * 1000));
              }
            } else {
              if (!await relay.write(1)) { logger.error(`No se pudo aplicar salida de ${dev.name}; se conserva estado previo y se reintentará.`, null, 'CTRL'); continue; }
              db.saveDeviceState(dev.id, { on: false, lastTurnedOff: new Date().toISOString(), lastCompressorOff: Date.now() });
              await new Promise(resolve => setTimeout(resolve, 500));
            }
          }
          if (relay.hasBeenWritten && db.getDeviceState(dev.id).on === targetOn) {
            outputEvidence.set(dev.id, hardware.isMockHardware ? 'simulated' : 'output_applied');
            if (targetOn) available.add(dev.id);
          }
        }
      }

    } catch (error) {
      logger.error('Ocurrió un error en el ciclo de la tarea de control.', error, 'CTRL');
    }
  },

  /**
   * Maneja los comandos de estado inmediatos recibidos desde el WebSocket.
   */
  handleCommand: (deviceId, state, stillCurrent = () => true) => serialize(async () => {
    if (!stillCurrent()) return {status:'superseded'};
    const result = await controller.handleCommandOnce(deviceId, state);
    return result || {status:'received'};
  }),

  handleCommandOnce: async (deviceId, state) => {
    if (!state) return {status:'rejected'};
    logger.sync(`Ejecutando comando instantáneo para el dispositivo ${deviceId}: ${JSON.stringify(state)}`, 'CTRL');
    
    const devices = db.getDevices();
    const dev = devices.find(d => d.id === deviceId);
    if (!dev) {
      logger.warn(`Fallo de comando: dispositivo ${deviceId} no encontrado.`, 'CTRL');
      return {status:'rejected'};
    }

    if (state.expiresAt != null && (!Number.isFinite(Date.parse(state.expiresAt)) || Date.parse(state.expiresAt) <= Date.now())) return {status:'rejected'};
    const requestedAt = Date.parse(state.requestedAt ?? '');
    const previousRequest = Date.parse(db.getDeviceState(deviceId).lastCommandRequestedAt ?? '');
    if (Number.isFinite(requestedAt) && Number.isFinite(previousRequest) && requestedAt < previousRequest) return {status:'superseded'};
    if (Number.isFinite(requestedAt)) db.saveDeviceState(deviceId, {lastCommandRequestedAt:new Date(requestedAt).toISOString()});
    let setpointFailed = false;
    // 1. Manejo de cambio de Setpoint / Temperatura
    if (state.setpoint !== undefined || state.SET_TEMPERATURE !== undefined || state.SET_SETPOINT !== undefined) {
      const newSetpoint = Number(state.setpoint ?? state.SET_TEMPERATURE ?? state.SET_SETPOINT);
      if (Number.isFinite(newSetpoint)) {
        const sensorId = typeof dev.tempId === 'string' ? dev.tempId : '';
        const modbusTarget = (dev.pin >= 200 || dev.compressorPin >= 200) ? dev.device_id : (sensorId && (sensorId.startsWith('/dev/') || sensorId.includes('.') || sensorId.includes('tty')) ? sensorId : null);
        if (modbusTarget) {
          try {
            const {getModbusRTUClient, getModbusTCPClient} = await import('./modbus_honeywell.js');
            const isRTU = modbusTarget.startsWith('/dev/') || modbusTarget.includes('tty') || modbusTarget.includes('COM');
            const client = isRTU ? getModbusRTUClient(modbusTarget) : getModbusTCPClient(modbusTarget);
            if (await client.writeSetpoint(newSetpoint) !== true) throw new Error('Modbus write not acknowledged');
          } catch (error) {
            logger.error('Modbus setpoint failed; previous local setting retained.',error,'CTRL');
            setpointFailed = true;
          }
        }
        if (!setpointFailed) {
          dev.setpoint = newSetpoint;
          db.saveDeviceState(deviceId,{lastActiveSetpoint:newSetpoint});
          db.writeDeviceLog(deviceId,'Setpoint updated: '+newSetpoint);
        }
      } else setpointFailed = true;
    }

    if (setpointFailed && state.on !== false && state.mode !== 'off') return {status:'rejected'};
    const finishCommand = async () => {
      await controller.runOnce();
      const persisted = db.save() !== false && !db.hasPendingPersistence?.();
      try { await controller.reportTelemetry(); } catch (error) { logger.error('Telemetry after command failed',error,'CTRL'); }
      if (!persisted) return {status:'persistence_failed'};
      if (setpointFailed) return {status:'rejected'};
      return {status:outputEvidence.get(deviceId) === 'output_applied' ? 'output_applied' : 'received'};
    };
    // 2. Modo Automático (restablecer a programación horaria)
    if (state.mode === 'auto' || state.clear_manual === true || state.auto === true) {
      db.saveDeviceState(deviceId, { manual_date: null, manual_on: null, mode: 'auto' });
      dev.manual_date = null;
      dev.manual_expires_at = null;
      dev.manual_on = null;
      dev.mode = 'auto';
      db.writeDeviceLog(deviceId, 'Comando instantáneo recibido: restaurar modo AUTOMÁTICO (por horario)');
      logger.info(`Dispositivo ${dev.name} restablecido a modo AUTOMÁTICO (por horario).`, 'CTRL');

      // Forzar evaluación y escritura física del relevador
      if (dev.pin != null) {
        const relay = getRelayInstance(dev.pin, dev.device_id, !dev.active_high);
        relay.hasBeenWritten = false;
      }
      if (dev.compressorPin != null) {
        const compRelay = getRelayInstance(dev.compressorPin, dev.device_id, !dev.active_high);
        compRelay.hasBeenWritten = false;
      }

      return finishCommand();
    } 
    // 3. Modo Manual / Temporizador / Forzado de Encendido o Apagado / Cambio de Modo
    else if (state.on !== undefined || state.timer !== undefined || state.mode !== undefined) {
      let manualDate = null;
      if (state.expiresAt != null) {
        const expiry = new Date(state.expiresAt);
        if (!Number.isFinite(expiry.getTime()) || expiry.getTime() <= Date.now()) return;
        manualDate = moment(expiry).tz(config.TIMEZONE).format(config.DATE_TIME_FORMAT);
      } else if (Number.isFinite(Number(state.timer)) && Number(state.timer) > 0) {
        manualDate = moment().tz(config.TIMEZONE).add(Number(state.timer), 'minutes').format(config.DATE_TIME_FORMAT);
      }
      
      const currentState = db.getDeviceState(deviceId);
      const targetOn = state.on !== undefined 
        ? state.on === true
        : (state.mode === 'off' ? false : (currentState.on !== undefined ? currentState.on : (dev.manual_on !== null && dev.manual_on !== undefined ? dev.manual_on : (dev.state?.on || false))));
      const targetMode = state.mode || (state.on !== undefined ? 'manual' : dev.mode || 'manual');

      db.saveDeviceState(deviceId, { manual_date: manualDate, manual_on: targetOn, mode: targetMode });
      dev.manual_date = manualDate;
      dev.manual_expires_at = state.expiresAt || null;
      dev.manual_on = targetOn;
      dev.mode = targetMode;

      db.writeDeviceLog(deviceId, `Comando instantáneo recibido: forzar estado a ${targetOn ? 'ENCENDIDO' : 'APAGADO'}${state.timer ? ` (temporizador por ${state.timer} min)` : ` (modo ${targetMode})`}`);
      logger.info(`Dispositivo ${dev.name} establecido en modo ${targetMode} (${targetOn ? 'ENCENDIDO' : 'APAGADO'})`, 'CTRL');

      // Forzar que el relevador físico ejecute la conmutación de inmediato
      if (dev.pin != null) {
        const relay = getRelayInstance(dev.pin, dev.device_id, !dev.active_high);
        relay.hasBeenWritten = false;
      }
      if (dev.compressorPin != null) {
        const compRelay = getRelayInstance(dev.compressorPin, dev.device_id, !dev.active_high);
        compRelay.hasBeenWritten = false;
      }

      return finishCommand();
    }
    if (state.setpoint !== undefined || state.SET_TEMPERATURE !== undefined || state.SET_SETPOINT !== undefined) {
      return { status: db.save() === false || db.hasPendingPersistence?.() ? 'persistence_failed' : setpointFailed ? 'rejected' : 'received' };
    }
    return {status:'rejected'};
  },

  /**
   * Recopila todas las lecturas de los sensores de telemetría y las envía al servidor.
   */
  reportTelemetry: async () => {
    const devices = db.getDevices();
    if (devices.length === 0) return;

    logger.info('Recopilando datos de telemetría de los sensores...', 'CTRL');
    
    const telemetryData = [];
    
    for (const dev of devices) {
      const state = db.getDeviceState(dev.id);
      const isHvac = String(dev.type || '').toLowerCase() === 'hvac' || dev.compressorPin != null;
      
      const record = {
        deviceId: dev.id,
        on: state.on || false,
        stateEvidence: outputEvidence.get(dev.id) || 'unknown',
        physicalConfirmed: null,
        lastUpdated: state.updatedAt || new Date().toISOString()
      };

      if (isHvac) {
        record.compressorOn = state.compressorOn || false;
      }

      if (dev.tempId) {
        let tempRes;
        try {
          if (typeof dev.tempId !== 'string') throw new TypeError('tempId debe ser texto');
          tempRes = await hardware.getTemperature(dev.tempId);
        } catch { tempRes = { success: false, status: 'ERROR' }; }
        record.sensorStatus = (tempRes && tempRes.status) || 'ERROR';
        if (tempRes && tempRes.success && Number.isFinite(tempRes.temperature)) {
          record.temperature = tempRes.temperature;
        }
      }

      telemetryData.push(record);
    }

    let diskSpace = null, selectors = [], cpuTempRes = null;
    try { diskSpace = await hardware.getDiskSpace(); } catch (error) { logger.error('Disk telemetry unavailable',error,'CTRL'); }
    try { selectors = hardware.readSelectorPins(); } catch (error) { logger.error('Selector telemetry unavailable',error,'CTRL'); }
    try { cpuTempRes = await hardware.getTemperature('cpu'); } catch (error) { logger.error('CPU telemetry unavailable',error,'CTRL'); }

    wsClient.uploadTelemetry({
      devices: telemetryData,
      metrics: {
        disk: diskSpace,
        persistencePending: db.hasPendingPersistence?.() ?? false,
        selectors: selectors,
        cpuTemp: cpuTempRes?.success && Number.isFinite(cpuTempRes.temperature) ? cpuTempRes.temperature : null
      }
    });
  }
};

export default controller;
