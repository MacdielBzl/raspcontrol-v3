
/** Honeywell thermostat via Modbus TCP / RTU. Never simulate a native driver failure. */
import net from 'net';
import logger from './logger.js';

const mock = process.platform === 'win32' || process.env?.HARDWARE_MODE === 'MOCK';
let TCPClient, RTUClient, SerialPort;
try {
  const modbus = await import('jsmodbus');
  TCPClient = modbus.client?.TCP || modbus.default?.client?.TCP;
  RTUClient = modbus.client?.RTU || modbus.default?.client?.RTU;
} catch (error) { logger.warn('jsmodbus unavailable: ' + error.message, 'HW'); }
try { SerialPort = (await import('serialport')).SerialPort; }
catch (error) { logger.warn('serialport unavailable: ' + error.message, 'HW'); }
const isModbusAvailable = Boolean(TCPClient && RTUClient && SerialPort);

export const REGISTERS = { ROOM_TEMP: 0x0066, SYSTEM_MODE: 0x0067, FAN_MODE: 0x0068, COOL_SETPOINT: 0x0069, HEAT_SETPOINT: 0x006A, RELAY_STATUS: 0x0070 };
const queues = new Map();
export function withSerialLock(portPath, taskFn) {
  const key = portPath || 'default';
  const current = (queues.get(key) || Promise.resolve()).then(taskFn);
  const tail = current.catch(() => {});
  queues.set(key, tail);
  void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return current;
}

async function deadline(task, ms, description) {
  let timer;
  try {
    return await Promise.race([Promise.resolve().then(task), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(description + ' timeout')), ms);
    })]);
  } finally { clearTimeout(timer); }
}
function temperature(response) {
  const raw = response?.response?.body?.valuesAsArray?.[0];
  if (!Number.isInteger(raw) || raw < 0 || raw > 65535) return 999;
  return raw / 10;
}
function validSetpoint(value) {
  const raw = Math.round(Number(value) * 10);
  return Number.isInteger(raw) && raw >= 0 && raw <= 65535 ? raw : null;
}
// A write response must come from the Modbus library; no read-back is required.
function confirmedWrite(response, address, value) {
  const body = response?.response?.body;
  if (body?.address !== address || body?.value !== value) throw new Error('Missing or mismatched Modbus write response');
  return true;
}

export class HoneywellModbusTCPClient {
  constructor(host, port=502, unitId=1) { Object.assign(this,{host,port,unitId,socket:null,client:null,connected:false}); }
  async connect() {
    if (mock) return true;
    if (!TCPClient) throw new Error('Modbus TCP library unavailable');
    if (this.connected && this.socket && this.client && !this.socket.destroyed && this.socket.writable) return true;
    this.cleanup();
    const socket = new net.Socket();
    this.socket = socket;
    try {
      await deadline(() => new Promise((resolve,reject) => {
        // Attach before constructing the protocol client or starting the connection.
        socket.on('error', error => {
          if (this.socket === socket) { this.cleanup(); reject(error); }
        });
        socket.on('close', () => {
          if (this.socket === socket) { this.cleanup(); reject(new Error('TCP closed')); }
        });
        socket.on('end', () => {
          if (this.socket === socket) { this.cleanup(); reject(new Error('TCP ended')); }
        });
        socket.on('connect', () => { if (this.socket === socket) resolve(); });
        this.client = new TCPClient(socket,this.unitId,2500);
        socket.connect({host:this.host,port:this.port});
      }),4000,'Modbus TCP connect');
      if (this.socket !== socket) throw new Error('TCP closed during connect');
      this.connected=true;
      return true;
    } catch (error) { if (this.socket===socket) this.cleanup(); throw error; }
  }
  cleanup() {
    const socket=this.socket;
    this.socket=null;this.client=null;this.connected=false;
    if (socket) {
      // Do not remove the error listener: destroy can emit an error later.
      try { socket.destroy(); } catch (error) { logger.warn('TCP cleanup: '+error.message,'HW'); }
    }
  }
  async operation(task, fallback) {
    return withSerialLock('tcp:'+this.host+':'+this.port+':'+this.unitId, async()=>{
      try {
        await this.connect();
        const client=this.client;
        const result=await deadline(()=>task(client),3000,'Modbus TCP request');
        if (!this.connected || this.client!==client) throw new Error('TCP connection lost');
        return result;
      } catch (error) { this.cleanup();logger.error('Modbus TCP operation failed',error,'HW');return fallback; }
    });
  }
  async readTemperature() { if(mock)return 22+Math.random()*2;return this.operation(async c=>temperature(await c.readHoldingRegisters(REGISTERS.ROOM_TEMP,1)),999); }
  async writeSystemMode(on) { if(mock)return true;return this.operation(async c=>confirmedWrite(await c.writeSingleRegister(REGISTERS.SYSTEM_MODE,on?2:0),REGISTERS.SYSTEM_MODE,on?2:0),false); }
  async writeSetpoint(value) { const raw=validSetpoint(value);if(raw===null)return false;if(mock)return true;return this.operation(async c=>confirmedWrite(await c.writeSingleRegister(REGISTERS.COOL_SETPOINT,raw),REGISTERS.COOL_SETPOINT,raw),false); }
}

export class HoneywellModbusRTUClient {
  constructor(connectionString) {
    const parts=connectionString.split(':');
    this.path=parts[0];this.slaveId=parts.length>1?Number(parts[1]):1;this.serialport=null;this.client=null;this.transportFailed=false;
  }
  async connect() {
    if(mock)return true;
    if(!RTUClient || !SerialPort)throw new Error('Modbus RTU library unavailable');
    if(this.serialport?.isOpen && this.client && !this.transportFailed)return true;
    await this.cleanup();
    const port=new SerialPort({path:this.path,baudRate:9600,dataBits:8,stopBits:1,parity:'none',autoOpen:false});
    this.serialport=port;this.transportFailed=false;
    try {
      await deadline(()=>new Promise((resolve,reject)=>{
        port.on('error',error=>{ if(this.serialport===port){this.transportFailed=true;reject(error);} });
        port.on('close',()=>{ if(this.serialport===port){this.transportFailed=true;reject(new Error('Serial port closed'));} });
        this.client=new RTUClient(port,this.slaveId,2500);
        port.open(error=>{
          // A timed-out open can finish after the port was retired.
          if(this.serialport!==port){ if(port.isOpen) void closePort(port);return; }
          if(error)reject(error);else resolve();
        });
      }),4000,'Modbus RTU open');
      if(this.transportFailed || this.serialport!==port)throw new Error('Serial port unavailable');
      return true;
    } catch(error){await this.cleanup();throw error;}
  }
  async cleanup() {
    const port=this.serialport;this.serialport=null;this.client=null;
    if(port?.isOpen)await closePort(port);
  }
  async operation(task,fallback) {
    return withSerialLock(this.path,async()=>{
      try {
        await this.connect();
        const client=this.client;
        const result=await deadline(()=>task(client),3000,'Modbus RTU request');
        if(this.transportFailed || this.client!==client)throw new Error('Serial connection lost');
        return result;
      } catch(error){logger.error('Modbus RTU operation failed',error,'HW');return fallback;}
      finally {await this.cleanup();}
    });
  }
  async readTemperature(){if(mock)return 21+Math.random()*3;return this.operation(async c=>temperature(await c.readHoldingRegisters(REGISTERS.ROOM_TEMP,1)),999);}
  async writeSystemMode(on){if(mock)return true;return this.operation(async c=>confirmedWrite(await c.writeSingleRegister(REGISTERS.SYSTEM_MODE,on?2:0),REGISTERS.SYSTEM_MODE,on?2:0),false);}
  async writeSetpoint(value){const raw=validSetpoint(value);if(raw===null)return false;if(mock)return true;return this.operation(async c=>confirmedWrite(await c.writeSingleRegister(REGISTERS.COOL_SETPOINT,raw),REGISTERS.COOL_SETPOINT,raw),false);}
}
async function closePort(port) {
  try { await deadline(()=>new Promise((resolve,reject)=>port.close(error=>error?reject(error):resolve())),2000,'Serial close'); }
  catch(error){logger.warn('Serial close failed: '+error.message,'HW');}
}
const tcpClientsPool=new Map(),rtuClientsPool=new Map();
export function getModbusTCPClient(host,port=502,unitId=1){const key=host+':'+port+':'+unitId;if(!tcpClientsPool.has(key))tcpClientsPool.set(key,new HoneywellModbusTCPClient(host,port,unitId));return tcpClientsPool.get(key);}
export function getModbusRTUClient(connectionString){if(!rtuClientsPool.has(connectionString))rtuClientsPool.set(connectionString,new HoneywellModbusRTUClient(connectionString));return rtuClientsPool.get(connectionString);}
export default {isModbusAvailable,HoneywellModbusTCPClient,HoneywellModbusRTUClient,getModbusTCPClient,getModbusRTUClient,withSerialLock,REGISTERS};
