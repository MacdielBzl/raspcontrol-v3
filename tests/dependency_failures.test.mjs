
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {EventEmitter,once} from 'node:events';
import net from 'node:net';
import moment from 'moment-timezone';
const logger=new Proxy({}, {get:()=>()=>{}});
async function load(file,deps,missing=[], extra={}){
 const c=vm.createContext({process:{platform:'linux',env:{ENERGY_SERIAL_PORT:'/dev/fixture',HARDWARE_MODE:'NATIVE'}},Buffer,setTimeout:(fn,ms)=>setTimeout(fn,Math.min(ms,30)),clearTimeout,...extra});
 const imports=Object.fromEntries(Object.entries(deps).map(([k,v])=>[k,new vm.SyntheticModule(Object.keys(v),function(){for(const [n,x] of Object.entries(v))this.setExport(n,x)},{context:c})]));
 const m=new vm.SourceTextModule(await readFile(new URL('../'+file,import.meta.url),'utf8'),{context:c,importModuleDynamically:async k=>{if(missing.includes(k)||!imports[k])throw new Error('MODULE_NOT_FOUND '+k);const d=imports[k];if(d.status==='unlinked')await d.link(()=>{});if(d.status==='linked')await d.evaluate();return d}});
 await m.link(k=>imports[k]);await m.evaluate();return m.namespace;
}
const deps={'./logger.js':{default:logger},net:{default:{Socket:class{}}},fs:{default:{}},'./modbus_honeywell.js':{withSerialLock:async(p,f)=>f()}};
const devices=[{id:'meter',name:'Meter',type:'energy_meter',config:{model:'UPM309'}}];
const limit=p=>Promise.race([p,new Promise((_,r)=>setTimeout(()=>r(new Error('operation hung')),250))]);
test('missing libraries in NATIVE never report successful writes or random temperature',async()=>{
 const m=await load('modbus_honeywell.js',deps,['jsmodbus','serialport']);
 for(const c of [new m.HoneywellModbusTCPClient('127.0.0.1'),new m.HoneywellModbusRTUClient('/dev/fixture:1')]){
  assert.equal(await c.writeSystemMode(true),false);assert.equal(await c.writeSetpoint(20),false);assert.equal(await c.readTemperature(),999);
 }
});
test('missing meter dependency produces no fabricated samples',async()=>{
 const m=await load('energy_meters.js',deps,['jsmodbus','serialport']); assert.equal((await m.readAllMeters(devices)).length,0);
});
test('invalid IEEE754/registers differ from a genuine zero',async()=>{
 const m=await load('energy_meters.js',deps,['jsmodbus','serialport']);assert.equal(m.decodeFloat(0,0),0);assert.equal(m.decodeFloat(0x7fc0,0),null);assert.equal(m.decodeFloat(-1,0),null);assert.equal(m.decodeFloat(undefined,0),null);
});
test('TCP retains an error listener after rejection and retired socket cleanup',async()=>{
 let sock; class Socket extends EventEmitter{constructor(){super();sock=this;this.writable=true;this.destroyed=false;}connect(){queueMicrotask(()=>this.emit('connect'));}destroy(){this.destroyed=true;}}
 class TCP{async readHoldingRegisters(){throw new Error('ECONNRESET')}}
 const m=await load('modbus_honeywell.js',{...deps,net:{default:{Socket}},jsmodbus:{client:{TCP}},serialport:{SerialPort:class{}}});
 const client=new m.HoneywellModbusTCPClient('127.0.0.1');assert.equal(await client.readTemperature(),999);assert.doesNotThrow(()=>sock.emit('error',new Error('late ECONNRESET')));
});
test('serial errors are handled before the meter client attaches',async()=>{
 let s;class Serial extends EventEmitter{constructor(){super();s=this;}open(cb){this.isOpen=true;cb();}close(cb){this.isOpen=false;cb();}}
 class RTU{constructor(port){assert.doesNotThrow(()=>port.emit('error',new Error('EIO')));}async readHoldingRegisters(){throw new Error('EIO')}}
 const m=await load('energy_meters.js',{...deps,jsmodbus:{client:{RTU}},serialport:{SerialPort:Serial}});
 assert.equal((await m.readAllMeters(devices)).length,0);assert.doesNotThrow(()=>s.emit('error',new Error('late EIO')));assert.equal(s.isOpen,false);
});
test('serial open callback may never fire without blocking subsequent cycles',async()=>{
 class Serial extends EventEmitter{open(cb){}}
 const m=await load('energy_meters.js',{...deps,jsmodbus:{client:{RTU:class{}}},serialport:{SerialPort:Serial}});
 assert.equal((await limit(m.readAllMeters(devices))).length,0);
});
test('empty df callback is contained and disk reading marked unavailable',async()=>{
 let escaped;
 const m=await load('hardware.js',{...deps,'./config.js':{default:{HARDWARE_MODE:'NATIVE'}},'./mcp23017.js':{writeMcpPin:()=>false},child_process:{exec:(cmd,...args)=>queueMicrotask(()=>{try{args.at(-1)(null,'','')}catch(e){escaped=e}}),execSync:()=>{throw new Error('unavailable')}}},['onoff','i2c-bus']);
 assert.equal(await limit(m.getDiskSpace()),null);assert.equal(escaped,undefined);
});


test('TCP works without serialport, rejects a wrong echoed register value',async()=>{
 class Socket extends EventEmitter{constructor(){super();this.writable=true;this.destroyed=false;}connect(){queueMicrotask(()=>this.emit('connect'));}destroy(){this.destroyed=true;}}
 let wrong=false;
 class TCP{async writeSingleRegister(address,value){return {response:{body:{address,value:wrong?value+1:value}}};}}
 const m=await load('modbus_honeywell.js',{...deps,net:{default:{Socket}},jsmodbus:{client:{TCP}}},['serialport']);
 const c=new m.HoneywellModbusTCPClient('127.0.0.1');assert.equal(await c.writeSystemMode(true),true);
 wrong=true;assert.equal(await c.writeSystemMode(false),false);
});
test('RTU closes after a confirmed write and releases the lock even if close callback stalls',async()=>{
 let port;class Serial extends EventEmitter{constructor(){super();port=this;}open(cb){this.isOpen=true;cb();}close(cb){this.isOpen=false;}}
 class RTU{async writeSingleRegister(address,value){return {response:{body:{address,value}}};}}
 const m=await load('modbus_honeywell.js',{...deps,jsmodbus:{client:{RTU}},serialport:{SerialPort:Serial}});
 const c=new m.HoneywellModbusRTUClient('/dev/fixture:1');assert.equal(await limit(c.writeSystemMode(true)),true);assert.equal(port.isOpen,false);assert.equal(await limit(c.writeSystemMode(false)),true);
});
test('serial open timeout closes a port that becomes ready after retirement',async()=>{
 let port;class Serial extends EventEmitter{constructor(){super();port=this;}open(cb){setTimeout(()=>{this.isOpen=true;cb()},70);}close(cb){this.isOpen=false;cb();}}
 const m=await load('energy_meters.js',{...deps,jsmodbus:{client:{RTU:class{}}},serialport:{SerialPort:Serial}});
 assert.equal((await limit(m.readAllMeters(devices))).length,0);
 await new Promise(r=>setTimeout(r,100));assert.equal(port.isOpen,false);assert.doesNotThrow(()=>port.emit('error',new Error('retired port')));
});
test('invalid meter block is not uploaded as zero, healthy block survives',async()=>{
 class Serial extends EventEmitter{open(cb){this.isOpen=true;cb();}close(cb){this.isOpen=false;cb();}}
 class RTU{async readHoldingRegisters(address){return {response:{body:{valuesAsArray:address===1?[0x7fc0,0]:[0,0]}}};}}
 const m=await load('energy_meters.js',{...deps,jsmodbus:{client:{RTU}},serialport:{SerialPort:Serial}});
 m.PROFILES.UPM309.registers=[{name:'Bad',address:1,count:2},{name:'Good',address:2,count:2}];
 const result=await m.readAllMeters(devices);assert.equal(result.length,1);assert.equal(result[0].data.Bad,undefined);assert.equal(result[0].data.Good[0],0);
});

test('real installed jsmodbus TCP writes get an exact protocol echo on a loopback fixture',async t=>{
 const sockets=new Set();
 const server=net.createServer(socket=>{sockets.add(socket);socket.on('error',()=>{});socket.on('close',()=>sockets.delete(socket));socket.on('data',data=>socket.write(data));});
 t.after(()=>{for(const socket of sockets)socket.destroy();server.close();});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const m=await load('modbus_honeywell.js',{...deps,net:{default:net},jsmodbus:await import('jsmodbus')},['serialport'],{setTimeout,clearTimeout});
 const client=new m.HoneywellModbusTCPClient('127.0.0.1',server.address().port);
 t.after(()=>client.cleanup());
 assert.equal(await client.writeSystemMode(true),true);
 assert.equal(await client.writeSetpoint(23),true);
});

test('failed setpoint write is rejected without replacing local setpoint or requiring physical feedback',async()=>{
 const dev={id:'test',pin:200,device_id:'192.0.2.1',setpoint:24};
 const state={};
 const db={getDevices:()=>[dev],getDeviceState:()=>state,saveDeviceState:(_,v)=>Object.assign(state,v),save:()=>true,writeDeviceLog(){}};
 const m=await load('controller.js',{'moment-timezone':{default:moment},'./config.js':{default:{TIMEZONE:'UTC'}},'./logger.js':{default:logger},'./db.js':{default:db},'./hardware.js':{default:{}},'./websocket.js':{default:{}},'./schedule.js':{isScheduleActiveAt:()=>false},'./modbus_honeywell.js':{getModbusTCPClient:()=>({writeSetpoint:async()=>false}),getModbusRTUClient:()=>({})}});
 const result=await m.default.handleCommand('test',{setpoint:21});
 assert.equal(result.status,'rejected');assert.equal(dev.setpoint,24);
});

test('periodic acquisition coalesces slow operations and retries after rejection',async()=>{
 const intervals=new Map();let calls=0,fail;
 const ctrl={run:async()=>{},reportTelemetry:async()=>{},handleCommand:async()=>{}};
 const config={GATEWAY_ID:'fixture',HARDWARE_MODE:'NATIVE',CONTROL_LOOP_INTERVAL_MS:10,TELEMETRY_INTERVAL_MS:20,ENERGY_INTERVAL_MS:30,MANIFEST_SYNC_INTERVAL_MS:40};
 await load('index.js',{'./config.js':{default:config},'./logger.js':{default:logger},'./db.js':{default:{init(){},getDevices:()=>[]}},'./websocket.js':{default:{connect(){},onDeviceCommand(){},requestManifest(){},uploadEnergyTelemetry(){}}},'./controller.js':{default:ctrl},'./hardware.js':{default:{isMockHardware:false}},'./energy_meters.js':{readAllMeters:()=>{calls++;return new Promise((_,reject)=>{fail=reject})}}},[],{process:{on(){},platform:'linux',env:{}},setInterval:(fn,ms)=>{intervals.set(ms,fn);return ms},clearInterval(){},setTimeout:()=>0});
 await new Promise(r=>setImmediate(r));
 const tick=intervals.get(30);assert.ok(tick);
 tick();tick();assert.equal(calls,1);
 fail(new Error('driver rejected'));await new Promise(r=>setImmediate(r));
 tick();assert.equal(calls,2);fail(new Error('driver rejected again'));
});
