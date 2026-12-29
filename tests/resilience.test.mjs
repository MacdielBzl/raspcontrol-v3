import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import moment from 'moment-timezone';
const logger = new Proxy({}, {get:()=>()=>{}});
const cfg={GATEWAY_ID:'g',JSON_DB_PATH:'/fixture/db.json',TIMEZONE:'UTC',DATE_TIME_FORMAT:'YYYY-MM-DD HH:mm:ss',MAX_OFFLINE_TELEMETRY:500};
async function load(file,imports, extra={}) {
 const context=vm.createContext({Date,Intl,setTimeout:fn=>{fn();return 1},clearTimeout(){},...extra});
 const dependencies=Object.fromEntries(Object.entries(imports).map(([k,v])=>[k,new vm.SyntheticModule(Object.keys(v),function(){for(const [name,x] of Object.entries(v))this.setExport(name,x)},{context})]));
 const m=new vm.SourceTextModule(await readFile(new URL('../'+file,import.meta.url),'utf8'),{context});
 await m.link(k=>dependencies[k]); await m.evaluate(); return m.namespace.default;
}
function dev(id,pin,extra={}){return {id,name:id,pin,type:'relay',mode:'manual',manual_on:true,...extra}}
async function controllerFixture(devices,options={}){
 const writes=[],states=Object.fromEntries(devices.map(d=>[d.id,{mode:'manual',manual_on:true,on:false}]));
 let current=devices;
 class Relay {constructor(pin){this.pin=pin;this.hasBeenWritten=false}async write(v){writes.push([this.pin,v]);if(options.fail===this.pin)return false;this.hasBeenWritten=true;return true}}
 const db={getDevices:()=>current,getDeviceState:id=>states[id]||{},getSchedulesForDevice:id=>options.schedules?.[id]||[],saveDeviceState:(id,s)=>states[id]={...states[id],...s},writeDeviceLog(){},save(){},async saveManifest(m){current=m.devices;return true}};
 const hardware={GpioRelay:Relay,getTemperature:async id=>{if(options.sensor) return options.sensor(id);return {success:true,temperature:10,status:'OK'}},getDiskSpace:async()=>null,readSelectorPins:()=>({})};
 const telemetry=[];
 const controller=await load('controller.js',{'moment-timezone':{default:moment},'./config.js':{default:cfg},'./logger.js':{default:logger},'./db.js':{default:db},'./hardware.js':{default:hardware},'./websocket.js':{default:{uploadTelemetry:x=>telemetry.push(x)}},'./schedule.js':{isScheduleActiveAt:()=>true}});
 return {controller,writes,states,telemetry,db};
}
test('dependent is not energized when parent boot delay is active',async()=>{
 const f=await controllerFixture([dev('p',1,{wait_to_turn_on:600}),dev('c',2,{equipment_id:'p'})]);await f.controller.run();
 assert.equal(f.writes.some(([p,v])=>p===2&&v===0),false);
});
test('without feedback a failed parent write blocks dependent, successful write permits it',async()=>{
 const list=[dev('c',2,{equipment_id:'p'}),dev('p',1)];
 const failed=await controllerFixture(list,{fail:1});await failed.controller.run();assert.equal(failed.writes.some(([p,v])=>p===2&&v===0),false);
 const successful=await controllerFixture(list);await successful.controller.run();assert.deepEqual(successful.writes.filter(([,v])=>v===0),[[1,0],[2,0]]);
});
test('malformed sensor cannot block independent device control',async()=>{
 const f=await controllerFixture([dev('bad',1,{tempId:123}),dev('ok',2)],{sensor:async()=>{throw new TypeError('bad sensor')}});
 await f.controller.run();assert.equal(f.writes.some(([p,v])=>p===2&&v===0),true);
});
test('manifest update waits for the current cycle and no old writes occur afterwards',async()=>{
 let resume;const hold=new Promise(r=>resume=r);
 const f=await controllerFixture([dev('old',12,{tempId:'fixture'})],{sensor:async()=>{await hold;return {success:true,temperature:15}}});
 const running=f.controller.run();const manifest=f.controller.applyManifest({devices:[]});resume();await running;await manifest;
 const writes=f.writes.length;await f.controller.run();assert.equal(f.writes.length,writes);assert.equal(f.db.getDevices().length,0);
});
test('lockout takes priority over ordinary manual control',async()=>{
 const f=await controllerFixture([dev('p',1,{compressorPin:3,isTransferSwitch:true})],{schedules:{p:[{action:{on:false,lockout:true}}]}});
 await f.controller.run();assert.equal(f.writes.some(([p,v])=>p===3&&v===0),false);
});
test('telemetry identifies applied output and does not fabricate physical feedback',async()=>{
 const f=await controllerFixture([dev('p',1)]);await f.controller.run();await f.controller.reportTelemetry();
 assert.equal(f.telemetry[0].devices[0].stateEvidence,'output_applied');assert.equal(f.telemetry[0].devices[0].physicalConfirmed,null);
});
async function databaseFixture({primary,backup,failPin,failDisk}={}){
 const stable={manifest:{gatewayId:'g',devices:[dev('old',12)]},deviceStates:{old:{on:true}},schedules:[],offlineTelemetry:[]};
 const files=new Map([[cfg.JSON_DB_PATH,primary??JSON.stringify(stable)]]);
 if(backup!==undefined)files.set(cfg.JSON_DB_PATH+'.bak',backup===true?JSON.stringify(stable):backup);
 const fs={existsSync:p=>files.has(p),readFileSync:p=>files.get(p),writeFileSync:(p,v)=>{if(typeof failDisk==="function"?failDisk():failDisk)throw new Error('disk full');files.set(p,v)},renameSync:(a,b)=>{files.set(b,files.get(a));files.delete(a)},copyFileSync:(a,b)=>files.set(b,files.get(a))};
 const writes=[];
 const db=await load('db.js',{'node:crypto':{randomUUID:()=> 'fixture-'+Math.random()},fs:{default:fs},path:{default:{}},'moment-timezone':{default:moment},'./config.js':{default:cfg},'./logger.js':{default:logger},'./hardware.js':{default:{GpioRelay:class{constructor(pin){this.pin=pin}async write(v){writes.push([this.pin,v]);return this.pin!==failPin}async release(){}}}}},{setTimeout:()=>1});
 db.init();return {db,files,writes};
}
test('corrupt primary recovers last valid backup and preserves corrupt file when no backup',async()=>{
 const recovered=await databaseFixture({primary:'{bad',backup:true});assert.equal(recovered.db.getDevices()[0]?.id,'old');
 const noBackup=await databaseFixture({primary:'{bad'});assert.equal(noBackup.files.get(cfg.JSON_DB_PATH),'{bad');
});
test('duplicate physical pins rejected before modifying active manifest',async()=>{
 const f=await databaseFixture();assert.equal(await f.db.saveManifest({gatewayId:'g',devices:[dev('a',12),dev('b',12)]}),false);assert.equal(f.db.getDevices()[0].id,'old');assert.deepEqual(f.writes,[]);
});
test('failed output off keeps removed device marked pending instead of silently forgetting',async()=>{
 const f=await databaseFixture({failPin:12});assert.equal(await f.db.saveManifest({gatewayId:'g',devices:[]}),false);assert.equal(f.db.getDevices()[0].id,'old');assert.equal(f.db.getDeviceState('old').pendingRemoval,true);
});
test('permanently rejected telemetry is quarantined while following records remain queued',async()=>{
 const f=await databaseFixture();const first=f.db.queueTelemetry({n:1}),second=f.db.queueTelemetry({n:2});
 assert.equal(f.db.quarantineTelemetry(first,'unlinked_device'),true);assert.deepEqual(Array.from(f.db.getQueuedTelemetry(),x=>x.queueId),[second]);assert.equal(f.db.getRejectedTelemetry()[0].queueId,first);
});


test('manifest is not activated if its durable write fails',async()=>{
 const f=await databaseFixture({failDisk:true});
 assert.equal(await f.db.saveManifest({gatewayId:'g',devices:[dev('old',12),dev('new',13)]}),false);
 assert.deepEqual(Array.from(f.db.getDevices(),d=>d.id),['old']);
});
test('newer explicit auto manifest clears a prior local timer without refreshing it',async()=>{
 const f=await databaseFixture();
 f.db.saveDeviceState('old',{mode:'manual',manual_on:true,manual_date:'2099-01-01 00:00:00',lastCommandRequestedAt:'2026-12-29T20:00:00Z'});
 assert.equal(await f.db.saveManifest({gatewayId:'g',devices:[dev('old',12,{mode:'auto',manual_on:null,manual_date:null,control_requested_at:'2026-12-29T20:01:00Z'})]}),true);
 assert.equal(f.db.getDeviceState('old').mode,'auto');
 assert.equal(f.db.getDeviceState('old').manual_date,null);
});
test('older server manifest cannot overwrite a newer local command',async()=>{
 const f=await databaseFixture();
 f.db.saveDeviceState('old',{mode:'manual',manual_on:false,manual_date:null,lastCommandRequestedAt:'2026-12-29T20:01:00Z'});
 assert.equal(await f.db.saveManifest({gatewayId:'g',devices:[dev('old',12,{mode:'manual',manual_on:true,control_requested_at:'2026-12-29T20:00:00Z'})]}),true);
 assert.equal(f.db.getDeviceState('old').manual_on,false);
 assert.equal(f.db.getDevices()[0].manual_on,false);
});

test('new valid manifest is backed up immediately',async()=>{
 const f=await databaseFixture();assert.equal(await f.db.saveManifest({gatewayId:'g',devices:[dev('old',12),dev('new',13)]}),true);
 const backup=JSON.parse(f.files.get(cfg.JSON_DB_PATH+'.bak'));assert.deepEqual(backup.manifest.devices.map(d=>d.id),['old','new']);
});

test('failed critical state save reports failure and can recover without losing the volatile state',async()=>{
 let fail=true;
 const f=await databaseFixture({failDisk:()=>fail});
 assert.equal(f.db.saveDeviceState('old',{on:false}),false);
 assert.equal(f.db.getDeviceState('old').on,false);
 assert.equal(f.db.hasPendingPersistence(),true);
 fail=false;
 assert.equal(f.db.retryPendingPersistence(),true);
 assert.equal(f.db.hasPendingPersistence(),false);
 assert.equal(JSON.parse(f.files.get(cfg.JSON_DB_PATH)).deviceStates.old.on,false);
});
test('command is not acknowledged as durable when persistence fails, while local OFF can still be applied',async()=>{
 const f=await controllerFixture([dev('p',1)]);
 f.db.save=()=>false;
 f.db.hasPendingPersistence=()=>true;
 const result=await f.controller.handleCommand('p',{on:false,requestedAt:'2026-12-29T20:01:00Z'});
 assert.equal(result.status,'persistence_failed');
 assert.equal(f.writes.some(([p,v])=>p===1&&v===1),true);
});
