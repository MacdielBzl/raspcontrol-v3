import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import vm from 'node:vm';
import moment from 'moment-timezone';

const logger = Object.fromEntries(['info','warn','debug','error','success','sync','hw'].map(k => [k, () => {}]));
const config = { TIMEZONE:'UTC', TIME_FORMAT:'HH:mm:ss', DATE_TIME_FORMAT:'YYYY-MM-DD HH:mm:ss', GATEWAY_ID:'fixture', JSON_DB_PATH:'/fixture/db.json', SERVER_WS_URL:'ws://fixture.invalid', RECONNECT_INITIAL_DELAY:1000, RECONNECT_BACKOFF_FACTOR:1.5, RECONNECT_MAX_DELAY:30000, MAX_OFFLINE_TELEMETRY:500 };
async function loadModule(file, globals, exportsBySpecifier) {
  const context = vm.createContext(globals);
  const imports = Object.fromEntries(Object.entries(exportsBySpecifier).map(([key, exports]) => [key, new vm.SyntheticModule(Object.keys(exports), function () {
    for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
  }, {context})]));
  const module = new vm.SourceTextModule(await readFile(new URL('../' + file, import.meta.url), 'utf8'), {context});
  await module.link(specifier => imports[specifier]);
  await module.evaluate();
  return module.namespace.default;
}
async function fixture(device, state, schedules = [], responses = []) {
  const writes = [];
  let now = Date.now();
  class Clock extends Date { static now() { return now; } }
  class Relay {
    constructor(pin) { this.pin = pin; this.hasBeenWritten = false; }
    async write(value) {
      writes.push([this.pin, value]);
      const success = responses.shift() ?? true;
      if (success) this.hasBeenWritten = true;
      return success;
    }
  }
  const controller = await loadModule('controller.js', {process,Date:Clock,Intl,setTimeout:fn=>{fn();return 0}}, {
    'moment-timezone':{default:moment}, './config.js':{default:config}, './logger.js':{default:logger},
    './db.js':{default:{getDevices:()=>[device],getDeviceState:()=>state,getSchedulesForDevice:()=>schedules,saveDeviceState:(_,update)=>Object.assign(state,update),writeDeviceLog(){}}},
    './hardware.js':{default:{GpioRelay:Relay}}, './websocket.js':{default:{}}, './schedule.js':{isScheduleActiveAt:()=>true},
  });
  return { controller, writes, advance(ms) { now += ms; } };
}
test('persisted ON never bypasses the configured boot restart delay', async () => {
  const state = {on:true,compressorOn:true,mode:'manual',manual_on:true};
  const f = await fixture({id:'hvac',name:'fixture',type:'hvac',pin:23,compressorPin:24,mode:'manual',wait_to_turn_on:600}, state);
  await f.controller.run();
  assert.equal(f.writes.some(([pin,v])=>pin===24&&v===0), false);
  f.advance(601000);
  await f.controller.run();
  assert.equal(f.writes.some(([pin,v])=>pin===24&&v===0), true);
});
test('a failed soft-trip start is retried before the window is marked complete', async () => {
  const state = {on:false,compressorOn:false,mode:'auto'};
  const f = await fixture({id:'transfer',name:'fixture',type:'switch',isTransferSwitch:true,pin:23,compressorPin:24},state,[{startTime:'00:00:00',endTime:'23:59:59',action:{on:false}}],[true,false,true,true]);
  await f.controller.run();
  assert.equal(state.lastSoftTripKey == null, true);
  await f.controller.run();
  assert.deepEqual(f.writes,[[24,1],[23,0],[23,0],[23,1]]);
  assert.equal(typeof state.lastSoftTripKey,'string');
  await f.controller.run();
  assert.equal(f.writes.length,4);
});
test('a failed soft-trip release retries release without another start pulse', async () => {
  const state = {on:false,compressorOn:false,mode:'auto'};
  const f = await fixture({id:'transfer',name:'fixture',type:'switch',isTransferSwitch:true,pin:23,compressorPin:24},state,[{startTime:'00:00:00',endTime:'23:59:59',action:{on:false}}],[true,true,false,true]);
  await f.controller.run();
  assert.equal(state.lastSoftTripKey == null, true);
  await f.controller.run();
  assert.deepEqual(f.writes,[[24,1],[23,0],[23,1],[23,1]]);
  assert.equal(typeof state.lastSoftTripKey,'string');
});
async function dbFixture() {
  const old = {manifest:{gatewayId:'fixture',devices:[{id:'old',name:'fixture',pin:23}]},deviceStates:{old:{on:true}},schedules:[{deviceId:'old'}],offlineTelemetry:[]};
  const writes = [], stored = [];
  const db = await loadModule('db.js',{Date,setTimeout:()=>1,clearTimeout(){}},{
    'node:crypto':{randomUUID:()=> 'fixture-'+Math.random()},fs:{default:{existsSync:()=>true,readFileSync:()=>JSON.stringify(old),writeFileSync:(_,x)=>stored.push(JSON.parse(x)),renameSync(){}}},path:{default:{}},'moment-timezone':{default:moment},'./config.js':{default:config},'./logger.js':{default:logger},
    './hardware.js':{default:{GpioRelay:class{constructor(pin){this.pin=pin;}async write(v){writes.push([this.pin,v]);return true;}async release(){}}}},
  });
  db.init();return {db,writes,stored};
}
test('missing or malformed device list preserves offline manifest', async () => {
  const {db,writes}=await dbFixture();
  for(const payload of [{},{devices:null},{devices:[{}]},{gatewayId:'other',devices:[]}]){
    await db.saveManifest(payload);
    assert.equal(db.getDevices().length,1);
    assert.equal(db.getDevices()[0].pin,23);
    assert.deepEqual(writes,[]);
  }
});
test('same-ID pin remap is not activated without a safe maintenance transition', async () => {
  const {db,writes}=await dbFixture();
  await db.saveManifest({gatewayId:'fixture',devices:[{id:'old',name:'fixture',pin:24}]});
  assert.equal(db.getDevices()[0].pin,23);
  assert.deepEqual(writes,[]);
});
test('socket that opens without registration acknowledgement is retired and retried', async () => {
  const timers = new Map(), sockets=[];let next=0;
  class FakeWS extends EventEmitter {
    static OPEN=1;
    constructor(){super();this.readyState=0;sockets.push(this);}
    send(){}
    terminate(){this.readyState=3;}
  }
  const ws=await loadModule('websocket.js',{Date,setTimeout:(fn,ms)=>{timers.set(++next,{fn,ms});return next},clearTimeout:id=>timers.delete(id),setInterval(){return 0},clearInterval(){}},{
    ws:{default:FakeWS},'./config.js':{default:config},'./logger.js':{default:logger},'./db.js':{default:{}},'./controller.js':{default:{}},
  });
  ws.connect();sockets[0].readyState=1;sockets[0].emit('open');
  assert.equal(timers.size,1,'registered connection needs its own watchdog');
  let [id,watchdog]=[...timers.entries()][0];timers.delete(id);watchdog.fn();
  assert.equal(sockets[0].readyState,3);
  assert.equal(timers.size,1,'retry must be scheduled');
  let [rid,retry]=[...timers.entries()][0];timers.delete(rid);retry.fn();
  assert.equal(sockets.length,2);
});
test('acknowledged telemetry stays queued until the matching persistence acknowledgement', async () => {
  const timers = new Map(), sockets=[], records=[], sent=[];let next=0, sequence=0;
  class FakeWS extends EventEmitter {
    static OPEN=1;
    constructor(){super();this.readyState=0;sockets.push(this);}
    send(message){sent.push(JSON.parse(message));}
    terminate(){this.readyState=3;}
  }
  const db = {
    queueTelemetry(record) { const queueId='id-'+(++sequence);records.push({...record,queueId});return queueId; },
    getQueuedTelemetry:()=>[...records],
    removeQueuedTelemetryByIds(ids) { for(let i=records.length-1;i>=0;i--)if(ids.includes(records[i].queueId))records.splice(i,1); },
    clearQueuedTelemetry(n){records.splice(0,n);},
  };
  const ws=await loadModule('websocket.js',{Date,setTimeout:(fn,ms)=>{timers.set(++next,{fn,ms});return next},clearTimeout:id=>timers.delete(id),setInterval(){return 0},clearInterval(){}},{
    ws:{default:FakeWS},'./config.js':{default:config},'./logger.js':{default:logger},'./db.js':{default:db},'./controller.js':{default:{}},
  });
  ws.connect();const socket=sockets[0];socket.readyState=1;socket.emit('open');
  socket.emit('message',Buffer.from(JSON.stringify({event:'register_ack',data:{success:true,telemetryAck:true}})));
  ws.uploadTelemetry({devices:[],metrics:{cpuTemp:25}});
  assert.equal(records.length,1);
  const id=records[0].queueId;
  assert.equal(sent.at(-1).data.queueId,id);
  assert.equal(sent.at(-1).event,'telemetry');
  assert.equal(sent.at(-1).data.metrics.cpuTemp,25);
  socket.emit('message',Buffer.from(JSON.stringify({event:'telemetry_ack',data:{queueId:'different',success:true}})));
  assert.equal(records.length,1);
  socket.emit('message',Buffer.from(JSON.stringify({event:'telemetry_ack',data:{queueId:id,success:true}})));
  assert.equal(records.length,0);
});
test('offline queue uses stable IDs, configurable retention and does not remove unrelated records', async () => {
  const {db}=await dbFixture();
  for(let i=0;i<501;i++)db.queueTelemetry({sample:i});
  const records=db.getQueuedTelemetry();
  assert.equal(records.length,401);
  assert.equal(records[0].sample,100);
  assert.equal(new Set(records.map(r=>r.queueId)).size,records.length);
  const id=records[10].queueId;
  db.removeQueuedTelemetryByIds([id]);
  assert.equal(db.getQueuedTelemetry().length,400);
  assert.equal(db.getQueuedTelemetry().some(r=>r.queueId===id),false);
  assert.equal(db.getQueuedTelemetry().at(-1).sample,500);
});

test('permanent rejection quarantines head and immediately sends next queued record', async () => {
  const timers = new Map(), sockets=[], records=[], sent=[], rejected=[];let next=0,sequence=0;
  class FakeWS extends EventEmitter { static OPEN=1; constructor(){super();this.readyState=0;sockets.push(this);} send(x){sent.push(JSON.parse(x));} terminate(){this.readyState=3;} }
  const db={queueTelemetry(record){const queueId='id-'+(++sequence);records.push({...record,queueId});return queueId;},getQueuedTelemetry:()=>records,
    quarantineTelemetry(id,reason){const idx=records.findIndex(r=>r.queueId===id);if(idx<0)return false;rejected.push({...records.splice(idx,1)[0],reason});return true;}};
  const ws=await loadModule('websocket.js',{Date,setTimeout:(fn,ms)=>{timers.set(++next,{fn,ms});return next},clearTimeout:id=>timers.delete(id),setInterval(){return 0},clearInterval(){}},{ws:{default:FakeWS},'./config.js':{default:config},'./logger.js':{default:logger},'./db.js':{default:db},'./controller.js':{default:{}}});
  ws.connect();const socket=sockets[0];socket.readyState=1;socket.emit('open');await ws.handleMessage({event:'register_ack',data:{success:true,telemetryAck:true}});
  ws.uploadTelemetry({devices:[]});ws.uploadTelemetry({devices:[]});
  await ws.handleMessage({event:'telemetry_rejected',data:{queueId:'id-1',reason:'unlinked_device'}});
  assert.deepEqual(rejected.map(r=>r.queueId),['id-1']);assert.equal(sent.at(-1).data.queueId,'id-2');
});
test('only increasing manifest revisions and command sequences are accepted on a session',async()=>{
 const manifests=[],commands=[];
 const ws=await loadModule('websocket.js',{Date,setTimeout:()=>1,clearTimeout(){},setInterval(){return 0},clearInterval(){}},{ws:{default:{OPEN:1}},'./config.js':{default:config},'./logger.js':{default:logger},'./db.js':{default:{}},'./controller.js':{default:{applyManifest:async m=>{manifests.push(m.revision);return true}}}});
 ws.onDeviceCommand(async(id,state)=>{commands.push(state.on)});
 await ws.handleMessage({event:'gateway_manifest',data:{revision:2,devices:[]}});
 await ws.handleMessage({event:'gateway_manifest',data:{revision:1,devices:[]}});
 await ws.handleMessage({event:'device_command',data:{deviceId:'a',sequence:2,state:{on:false}}});
 await ws.handleMessage({event:'device_command',data:{deviceId:'a',sequence:1,state:{on:true}}});
 assert.deepEqual(manifests,[2]);assert.deepEqual(commands,[false]);
});

test('async ws send failure retires connection and keeps the unacknowledged record',async()=>{
 const timers=new Map(),sockets=[],records=[];let next=0;
 class FakeWS extends EventEmitter{static OPEN=1;constructor(){super();this.readyState=0;sockets.push(this)}send(payload,callback){if(JSON.parse(payload).event==='telemetry')queueMicrotask(()=>callback?.(new Error('EPIPE')))}terminate(){this.readyState=3;}}
 const db={queueTelemetry(record){records.push({...record,queueId:'fixture'});return 'fixture'},getQueuedTelemetry:()=>records,removeQueuedTelemetryByIds(){records.pop()}};
 const ws=await loadModule('websocket.js',{Date,setTimeout:(fn,ms)=>{timers.set(++next,{fn,ms});return next},clearTimeout:id=>timers.delete(id),setInterval(){return 0},clearInterval(){}},{ws:{default:FakeWS},'./config.js':{default:config},'./logger.js':{default:logger},'./db.js':{default:db},'./controller.js':{default:{}}});
 ws.connect();const socket=sockets[0];socket.readyState=1;socket.emit('open');
 await ws.handleMessage({event:'register_ack',data:{success:true,telemetryAck:true}});
 ws.uploadTelemetry({devices:[]});await Promise.resolve();
 assert.equal(socket.readyState,3);assert.equal(records.length,1);assert.equal(timers.size,1);
});
