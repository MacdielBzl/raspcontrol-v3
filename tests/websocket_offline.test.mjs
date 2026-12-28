import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import WebSocket, { WebSocketServer } from 'ws';

test('aborting an incomplete handshake keeps the gateway alive and retries without losing queued telemetry', { timeout: 8000 }, async (t) => {
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true });
  const networkSockets = new Set();
  const clients = [];
  const timers = new Set();
  const queue = [];
  let pendingHandshake;
  const handshakeStarted = new Promise(resolve => { pendingHandshake = resolve; });
  let resolveTelemetry;
  const telemetryReceived = new Promise(resolve => { resolveTelemetry = resolve; });
  let resolveQueueCleared;
  const queueCleared = new Promise(resolve => { resolveQueueCleared = resolve; });
  let upgrades = 0;
  server.on('connection', socket => {
    networkSockets.add(socket);
    socket.on('close', () => networkSockets.delete(socket));
  });
  server.on('upgrade', (request, socket, head) => {
    upgrades++;
    if (upgrades === 1) {
      // Model a reachable modem/network that never completes the upgrade.
      pendingHandshake();
      return;
    }
    wss.handleUpgrade(request, socket, head, client => {
      client.on('message', data => {
        const message = JSON.parse(data.toString());
        if (message.event === 'register') {
          client.send(JSON.stringify({ event: 'register_ack' }));
        } else if (message.event === 'telemetry_offline') {
          resolveTelemetry(message);
        }
      });
    });
  });
  class TrackedWebSocket extends WebSocket {
    constructor(...args) {
      super(...args);
      clients.push(this);
    }
  }
  t.after(() => {
    for (const timer of timers) { clearTimeout(timer); clearInterval(timer); }
    for (const client of clients) {
      client.removeAllListeners();
      client.on('error', () => {});
      if (client.readyState !== WebSocket.CLOSED) client.terminate();
    }
    for (const client of wss.clients) client.terminate();
    for (const socket of networkSockets) socket.destroy();
    wss.close();
    server.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const context = vm.createContext({
    setTimeout(fn, ms) { const timer = setTimeout(fn, ms); timers.add(timer); return timer; },
    clearTimeout,
    setInterval(fn, ms) { const timer = setInterval(fn, ms); timers.add(timer); return timer; },
    clearInterval,
  });
  const synthetic = (exports) => new vm.SyntheticModule(Object.keys(exports), function () {
    for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
  }, { context });
  const modules = {
    ws: synthetic({ default: TrackedWebSocket }),
    './config.js': synthetic({ default: {
      SERVER_WS_URL: 'ws://127.0.0.1:' + server.address().port,
      GATEWAY_ID: 'offline-test', GATEWAY_TOKEN: 'fixture-token',
      RECONNECT_INITIAL_DELAY: 30, RECONNECT_BACKOFF_FACTOR: 1.5, RECONNECT_MAX_DELAY: 100,
    } }),
    './logger.js': synthetic({ default: { info() {}, warn() {}, error() {}, debug() {}, success() {}, sync() {} } }),
    './db.js': synthetic({ default: {
      queueTelemetry(record) { queue.push({...record, queueId: 'fixture-' + queue.length}); },
      getQueuedTelemetry() { return [...queue]; },
      removeQueuedTelemetryByIds(ids) { for (let i = queue.length - 1; i >= 0; i--) if (ids.includes(queue[i].queueId)) queue.splice(i, 1); resolveQueueCleared(); },
    } }),
    './controller.js': synthetic({ default: { run() {} } }),
  };
  const source = await readFile(new URL('../websocket.js', import.meta.url), 'utf8');
  const module = new vm.SourceTextModule(source, { context });
  await module.link(specifier => modules[specifier]);
  await module.evaluate();
  const wsClient = module.namespace.default;

  wsClient.connect();
  await handshakeStarted;
  assert.equal(clients[0].readyState, WebSocket.CONNECTING);
  wsClient.uploadTelemetry({ sample: 123 });
  assert.equal(queue.length, 1);
  wsClient.forceReconnect();
  // No test listeners on the retired socket: an unhandled error must fail this test.
  const received = await telemetryReceived;
  assert.equal(upgrades, 2);
  assert.equal(wsClient.isConnected(), true);
  assert.equal(received.data.telemetry.sample, 123);
  await queueCleared;
  assert.equal(queue.length, 0);
});
