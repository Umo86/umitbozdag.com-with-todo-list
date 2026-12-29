import {registerHooks} from "node:module";
import {test} from "node:test";
import assert from "node:assert/strict";
globalThis.window = {};
const events = {};
const info = {id: "com.umitbozdag.backstage2", build:"60"};
globalThis.__mockApp = {getInfo: async () => info};
globalThis.__phone = {
  checkPermissions: async () => ({receive:"granted"}),
  createChannel: async () => {},
  removeAllListeners: async () => {},
  addListener: async (event,fn) => {events[event] = fn},
  register: async () => events.registration({value:"simulated-phone-address"})
};
globalThis.__local={
  checkPermissions:async()=>({display:"denied"}),
  requestPermissions:async()=>({display:"denied"}),
  registerActionTypes:async()=>{},
  createChannel:async()=>{}
};
const mock = text => ({url:"data:text/javascript,"+encodeURIComponent(text),shortCircuit:true});
registerHooks({resolve(id,context,next){
  if(id==="@capacitor/local-notifications")return mock("export const LocalNotifications=globalThis.__local");
  if(id==="@capacitor/core")return mock("export const Capacitor={isNativePlatform:()=>true}");
  if(id==="@capacitor/app")return mock("export const App=globalThis.__mockApp");
  if(id==="@capacitor/push-notifications")return mock("export const PushNotifications=globalThis.__phone");
  if(id==="./calendar-utils")return mock("export const occurrences=()=>[]");
  if(id==="./types")return mock("export const forMe=()=>false");
  return next(id,context);
}});
const {registerPush,currentPushAddress}=await import("../components/backstage/native.ts");
const noop=()=>{};
test("build 60 works without a user agent marker and waits for confirmed registration",async()=>{
  let calls=0;
  let tests=0;
  const state=await registerPush(async()=>{calls++;},noop,noop,()=>tests++);
  assert.equal(state,"on");
  assert.equal(calls,1);
  assert.ok(currentPushAddress());
  events.pushNotificationReceived({data:{kind:"phone-test"}});
  assert.equal(tests,1);
  assert.equal(await registerPush(async()=>{throw Error()},noop,noop,noop),"server");
  assert.equal(currentPushAddress(),undefined);
  globalThis.__phone.register=async()=>events.registrationError({});
  assert.equal(await registerPush(noop,noop,noop,noop),"firebase");
  info.build="59";
  assert.equal(await registerPush(noop,noop,noop,noop),"update");
});

test("original Backstage uses local reminders without Firebase or a download",async()=>{
  info.build="50";
  info.id="com.umitbozdag.backstage";
  assert.equal(await registerPush(noop,noop,noop,noop),"original");
  const {testLocalReminder}=await import("../components/backstage/native.ts");
  const sent=[];
  const local=globalThis.__local;
  assert.equal(await testLocalReminder(),"denied");
  local.checkPermissions=async()=>({display:"granted"});
  local.schedule=async({notifications})=>sent.push(...notifications);
  assert.equal(await testLocalReminder(),"sent");
  assert.equal(sent.length,1);
  assert.equal(sent[0].channelId,"reminders");
  assert.ok(sent[0].id>900000006);
});
