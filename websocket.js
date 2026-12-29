import WebSocket from 'ws';
import config from './config.js';
import logger from './logger.js';
import db from './db.js';
import controller from './controller.js';

let ws = null;
let isConnecting = false;
let registered = false;
let reconnectDelay = config.RECONNECT_INITIAL_DELAY;
let heartbeatInterval = null;
let heartbeatTimeout = null;
let connectTimeout = null;
let commandCallback = null;
let reconnectTimer = null;
let isFlushingTelemetry = false;
let supportsTelemetryAck = false;
let pendingTelemetryAck = null;
let telemetryAckTimeout = null;
const liveQueueIds = new Set();
let lastManifestRevision = 0;
const commandSequences = new Map();

const HEARTBEAT_INTERVAL_MS = 25000;
const HEARTBEAT_ACK_TIMEOUT_MS = 12000;
const CONNECT_TIMEOUT_MS = 10000;
const REGISTER_TIMEOUT_MS = 15000;
const TELEMETRY_ACK_TIMEOUT_MS = 30000;

export const wsClient = {
  /**
   * Register a callback to handle incoming device commands from the server.
   */
  onDeviceCommand: (callback) => {
    commandCallback = callback;
  },

  /**
   * Establishes the WebSocket connection.
   */
  connect: () => {
    if (wsClient.isConnected() || isConnecting) return;
    
    isConnecting = true;
    wsClient.cleanup();

    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    logger.info(`Conectando al servidor WebSocket en ${config.SERVER_WS_URL}...`, 'NET');

    try {
      ws = new WebSocket(config.SERVER_WS_URL, {
        headers: {
          'x-gateway-id': config.GATEWAY_ID,
          'x-gateway-token': config.GATEWAY_TOKEN
        },
        handshakeTimeout: CONNECT_TIMEOUT_MS
      });

      // Watchdog for connection handshake
      connectTimeout = setTimeout(() => {
        if (isConnecting && (!ws || ws.readyState !== WebSocket.OPEN)) {
          logger.warn(`Tiempo de espera de conexión agotado (${CONNECT_TIMEOUT_MS}ms). Forzando reintento...`, 'NET');
          wsClient.forceReconnect();
        }
      }, CONNECT_TIMEOUT_MS + 2000);

      ws.on('open', () => {
        isConnecting = false;
        if (connectTimeout) {
          clearTimeout(connectTimeout);
          connectTimeout = null;
        }
        logger.success('Conexión WebSocket establecida. Enviando handshake de registro...', 'NET');
        const openedSocket = ws;
        connectTimeout = setTimeout(() => {
          if (ws === openedSocket && !registered) {
            logger.warn('Tiempo de espera de registro agotado; reconectando.', 'NET');
            wsClient.forceReconnect();
          }
        }, REGISTER_TIMEOUT_MS);
        wsClient.send('register', {
          gatewayId: config.GATEWAY_ID,
          token: config.GATEWAY_TOKEN
        });
      });

      const receivingSocket = ws;
      ws.on('message', (data) => {
        if (ws !== receivingSocket) return;
        try {
          const message = JSON.parse(data.toString());
          void wsClient.handleMessage(message, receivingSocket).catch(error => logger.error('Error procesando mensaje WS.', error, 'NET'));
        } catch (error) {
          logger.error('Fallo al analizar el JSON del mensaje WS entrante.', error, 'NET');
        }
      });

      ws.on('close', (code, reason) => {
        isConnecting = false;
        registered = false;
        logger.warn(`Conexión WebSocket cerrada (Código: ${code}, Razón: ${reason || 'Ninguna proporcionada'}).`, 'NET');
        wsClient.cleanup();
        wsClient.scheduleReconnect();
      });

      ws.on('error', (error) => {
        if (ws !== receivingSocket) return;
        logger.error('WebSocket error:', error, 'NET');
        wsClient.forceReconnect();
      });

      ws.on('pong', () => {
        if (heartbeatTimeout) {
          clearTimeout(heartbeatTimeout);
          heartbeatTimeout = null;
        }
      });

    } catch (err) {
      isConnecting = false;
      logger.error('Fallo al instanciar la conexión WebSocket.', err, 'NET');
      wsClient.cleanup();
      wsClient.scheduleReconnect();
    }
  },

  /**
   * Cleans up running intervals, timeouts, and states on disconnect.
   */
  cleanup: () => {
    supportsTelemetryAck = false;
    pendingTelemetryAck = null;
    liveQueueIds.clear();
    lastManifestRevision = 0;
    commandSequences.clear();
    if (telemetryAckTimeout) {
      clearTimeout(telemetryAckTimeout);
      telemetryAckTimeout = null;
    }
    if (heartbeatInterval) {
      clearInterval(heartbeatInterval);
      heartbeatInterval = null;
    }
    if (heartbeatTimeout) {
      clearTimeout(heartbeatTimeout);
      heartbeatTimeout = null;
    }
    if (connectTimeout) {
      clearTimeout(connectTimeout);
      connectTimeout = null;
    }
  },

  /**
   * Forcibly destroys the active socket and triggers a clean reconnection.
   */
  forceReconnect: () => {
    logger.warn('Forzando terminación de socket zombi y reconexión inmediata...', 'NET');
    wsClient.cleanup();
    registered = false;
    isConnecting = false;
    
    if (ws) {
      try {
        const retiredSocket = ws;
        retiredSocket.removeAllListeners();
        // terminate() can emit an asynchronous error while CONNECTING.
        // Retired sockets must not crash the gateway or alter the new connection.
        retiredSocket.on('error', (err) => {
          logger.debug('Error al cerrar WebSocket anterior:', err.message || err, 'NET');
        });
        retiredSocket.terminate();
      } catch (err) {
        logger.debug('Error terminando socket:', err);
      }
      ws = null;
    }

    wsClient.scheduleReconnect();
  },

  /**
   * Schedules a connection retry with exponential backoff.
   */
  scheduleReconnect: () => {
    if (reconnectTimer) return;
    
    logger.info(`Programando reconexión en ${reconnectDelay}ms...`, 'NET');
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      reconnectDelay = Math.min(
        reconnectDelay * config.RECONNECT_BACKOFF_FACTOR,
        config.RECONNECT_MAX_DELAY
      );
      wsClient.connect();
    }, reconnectDelay);
  },

  /**
   * Checks if the WebSocket connection is open.
   */
  isConnected: () => {
    return ws && ws.readyState === WebSocket.OPEN;
  },

  /**
   * Helper to serialize and send JSON messages to the server.
   */
  send: (event, data) => {
    if (!wsClient.isConnected()) {
      logger.warn(`No se puede enviar el evento '${event}': El WebSocket no está conectado.`, 'NET');
      return false;
    }
    
    try {
      const payload = JSON.stringify({ event, data });
      const sendingSocket = ws;
      sendingSocket.send(payload, error => {
        if (error && ws === sendingSocket) {
          logger.error('WebSocket async send failed: ' + event, error, 'NET');
          wsClient.forceReconnect();
        }
      });
      logger.debug(`Evento WebSocket enviado: ${event}`, 'NET');
      return true;
    } catch (error) {
      logger.error(`Fallo al serializar/enviar el evento WebSocket: ${event}`, error, 'NET');
      return false;
    }
  },

  /**
   * Handles incoming WebSocket messages by routing them based on event type.
   */
  handleMessage: async (message, sourceSocket = ws) => {
    if (sourceSocket !== ws) return;
    const stillCurrent = () => sourceSocket === ws;
    if (!message || typeof message !== 'object') return;
    const { event, data } = message;
    if (!event) return;

    logger.debug(`Evento WebSocket recibido: ${event}`, 'NET');

    switch (event) {
      case 'register_ack':
        if (data?.success === false) { wsClient.forceReconnect(); break; }
        if (connectTimeout) {
          clearTimeout(connectTimeout);
          connectTimeout = null;
        }
        registered = true;
        supportsTelemetryAck = data?.telemetryAck === true;
        if (!supportsTelemetryAck) logger.warn('Servidor sin confirmación de persistencia de telemetría; modo compatible anterior.', 'NET');
        reconnectDelay = config.RECONNECT_INITIAL_DELAY;
        logger.success('Gateway registrado y autenticado con éxito en el servidor.', 'NET');
        wsClient.startHeartbeat();
        wsClient.flushOfflineTelemetry();
        break;

      case 'telemetry_ack':
        if (!registered || !supportsTelemetryAck || !pendingTelemetryAck || data?.success !== true || data?.queueId !== pendingTelemetryAck) break;
        if (telemetryAckTimeout) clearTimeout(telemetryAckTimeout);
        telemetryAckTimeout = null;
        db.removeQueuedTelemetryByIds([pendingTelemetryAck]);
        liveQueueIds.delete(pendingTelemetryAck);
        pendingTelemetryAck = null;
        wsClient.flushOfflineTelemetry();
        break;

      case 'telemetry_rejected':
        if (!registered || !supportsTelemetryAck || !pendingTelemetryAck || data?.queueId !== pendingTelemetryAck) break;
        if (!db.quarantineTelemetry(pendingTelemetryAck, data.reason)) break;
        if (telemetryAckTimeout) clearTimeout(telemetryAckTimeout);
        telemetryAckTimeout = null;
        liveQueueIds.delete(pendingTelemetryAck);
        pendingTelemetryAck = null;
        wsClient.flushOfflineTelemetry();
        break;

      case 'gateway_manifest':
        if (data && (!sourceSocket || registered)) {
          const versioned = Number.isSafeInteger(data.revision) && data.revision > 0;
          if (versioned && data.revision <= lastManifestRevision) break;
          if (!versioned && lastManifestRevision > 0) break;
          if (versioned) lastManifestRevision = data.revision;
          logger.sync('Se recibió actualización de manifiesto del servidor.', 'NET');
          await controller.applyManifest(data, stillCurrent);
        }
        break;

      case 'device_command':
        if (data && data.deviceId && (!sourceSocket || registered)) {
          const seq = data.sequence;
          const prev = commandSequences.get(data.deviceId) || 0;
          if (Number.isSafeInteger(seq) && seq > 0) {
            if (seq <= prev) break;
            commandSequences.set(data.deviceId, seq);
          } else if (prev > 0) break;
          if (commandCallback) {
            try {
              const result = await commandCallback(data.deviceId, data.state, () =>
                stillCurrent() && (!Number.isSafeInteger(seq) || commandSequences.get(data.deviceId) === seq));
              if (stillCurrent() && data.commandId && registered) {
                wsClient.send('command_ack', { deviceId: data.deviceId, commandId: data.commandId, status: result?.status || 'received', physicalConfirmed: null });
              }
            } catch (cmdErr) {
              logger.error('Error procesando comando para el dispositivo ' + data.deviceId, cmdErr, 'NET');
              if (stillCurrent() && data.commandId && registered) wsClient.send('command_ack', {deviceId:data.deviceId,commandId:data.commandId,status:'rejected',physicalConfirmed:null});
            }
          }
        }
        break;

      case 'heartbeat_ack':
        logger.debug('Latido de corazón de servidor reconocido.', 'NET');
        if (heartbeatTimeout) {
          clearTimeout(heartbeatTimeout);
          heartbeatTimeout = null;
        }
        break;

      default:
        logger.warn(`Evento de WebSocket no controlado recibido: ${event}`, 'NET');
    }
  },

  /**
   * Periodically sends a ping to the server with watchdog protection.
   */
  startHeartbeat: () => {
    if (heartbeatInterval) clearInterval(heartbeatInterval);
    if (heartbeatTimeout) clearTimeout(heartbeatTimeout);
    
    heartbeatInterval = setInterval(() => {
      if (wsClient.isConnected()) {
        try {
          if (ws && typeof ws.ping === 'function') {
            ws.ping();
          }
        } catch {}
        const pingSent = wsClient.send('ping', { timestamp: new Date().toISOString() });
        if (pingSent) {
          if (heartbeatTimeout) clearTimeout(heartbeatTimeout);
          heartbeatTimeout = setTimeout(() => {
            logger.warn(`Watchdog: Sin respuesta de heartbeat en ${HEARTBEAT_ACK_TIMEOUT_MS}ms. Conexión zombi detectada.`, 'NET');
            wsClient.forceReconnect();
          }, HEARTBEAT_ACK_TIMEOUT_MS);
        }
      } else {
        wsClient.forceReconnect();
      }
    }, HEARTBEAT_INTERVAL_MS);
  },

  /**
   * Uploads telemetry data, queueing it locally if the socket is offline.
   */
  uploadTelemetry: (telemetryData) => {
    const payload = {
      event: 'telemetry',
      gatewayId: config.GATEWAY_ID,
      telemetry: telemetryData,
      metrics: telemetryData?.metrics,
      timestamp: new Date().toISOString()
    };

    if (supportsTelemetryAck && registered) {
      liveQueueIds.add(db.queueTelemetry(payload));
      wsClient.flushOfflineTelemetry();
      return;
    }
    if (wsClient.isConnected() && registered) {
      const success = wsClient.send('telemetry', payload);
      if (success) {
        logger.success('Telemetría de control subida con éxito al servidor.', 'NET');
        return;
      }
    }
    
    db.queueTelemetry(payload);
  },

  /**
   * Uploads energy meter telemetry data, queueing it locally if the socket is offline.
   */
  uploadEnergyTelemetry: (energyRecord) => {
    if (!energyRecord) return false;
    const payload = {
      event: 'energy_telemetry',
      gatewayId: config.GATEWAY_ID,
      esmM: energyRecord.esmM,
      hash: energyRecord.externalId,
      data: energyRecord.data,
      timestamp: new Date().toISOString()
    };

    if (supportsTelemetryAck && registered) {
      db.queueTelemetry(payload);
      wsClient.flushOfflineTelemetry();
      return false; // Queued until persistence is acknowledged.
    }
    if (wsClient.isConnected() && registered) {
      const success = wsClient.send('energy_telemetry', payload);
      if (success) {
        logger.success(`Telemetría de medidor de energía ${energyRecord.esmM} subida con éxito.`, 'NET');
        return true;
      }
    }

    logger.warn(`Modo fuera de línea: Guardando telemetría de energía del medidor ${energyRecord.esmM} en la cola.`, 'NET');
    db.queueTelemetry(payload);
    return false;
  },

  /**
   * Flushes any queued offline telemetry records to the server with rate-limiting and race protection.
   */
  flushOfflineTelemetry: async () => {
    if (supportsTelemetryAck) {
      if (!registered || !wsClient.isConnected() || pendingTelemetryAck || isFlushingTelemetry) return;
      const record = db.getQueuedTelemetry()[0];
      if (!record?.queueId) return;
      const eventType = record.event === 'energy_telemetry' ? 'energy_telemetry' : liveQueueIds.has(record.queueId) ? 'telemetry' : 'telemetry_offline';
      pendingTelemetryAck = record.queueId;
      const socket = ws;
      telemetryAckTimeout = setTimeout(() => {
        if (ws === socket && pendingTelemetryAck === record.queueId) {
          logger.warn('Telemetría sin confirmación de persistencia; se conserva para reintento.', 'NET');
          wsClient.forceReconnect();
        }
      }, TELEMETRY_ACK_TIMEOUT_MS);
      if (!wsClient.send(eventType, record)) {
        wsClient.forceReconnect();
      }
      return;
    }
    if (isFlushingTelemetry) {
      logger.debug('Vaciado de telemetría fuera de línea ya en progreso. Omitiendo llamada concurrente.', 'NET');
      return;
    }

    isFlushingTelemetry = true;
    try {
      const legacySocket = ws;
      const queued = db.getQueuedTelemetry().slice();
      if (queued.length === 0) return;

      logger.sync(`Transmitiendo ${queued.length} registros de telemetría fuera de línea en cola...`, 'NET');
      
      let sentCount = 0;
      const sentIds = [];
      for (const record of queued) {
        if (!wsClient.isConnected() || !registered || ws !== legacySocket || supportsTelemetryAck) break;
        
        const eventType = record.event === 'energy_telemetry' ? 'energy_telemetry' : 'telemetry_offline';
        
        const success = wsClient.send(eventType, record);
        if (success) {
          sentCount++;
          if (record.queueId) sentIds.push(record.queueId);
          await new Promise(resolve => setTimeout(resolve, 50));
        } else {
          break;
        }
      }

      if (sentCount > 0) {
        db.removeQueuedTelemetryByIds(sentIds);
        logger.success(`Se transmitieron con éxito ${sentCount} registros fuera de línea.`, 'NET');
      }
    } catch (err) {
      logger.error('Error durante el vaciado de telemetría fuera de línea:', err, 'NET');
    } finally {
      isFlushingTelemetry = false;
      if (supportsTelemetryAck && registered) wsClient.flushOfflineTelemetry();
    }
  },

  /**
   * Explicitly requests an updated manifest from the server.
   */
  requestManifest: () => {
    if (wsClient.isConnected() && registered) {
      logger.debug('Solicitando manifiesto actualizado al servidor...', 'NET');
      wsClient.send('request_manifest', { timestamp: new Date().toISOString() });
    }
  }
};

export default wsClient;
