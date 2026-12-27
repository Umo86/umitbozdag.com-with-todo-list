import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test, after } from "node:test";
import { pathToFileURL } from "node:url";

if (!process.env.FINANCE_TEST_PGLITE) throw Error("Use the isolated PGlite test fixture.");
const { PGlite } = await import(pathToFileURL(process.env.FINANCE_TEST_PGLITE).href);
const sql = new PGlite();
after(() => sql.close());
globalThis.__pushDB = { async query(text, params) {
  const result = await sql.query(text, params);
  return { ...result, rowCount: result.rows.length };
} };
const sent = [];
globalThis.__deliver = async addresses => {
  sent.push(...addresses);
  return { accepted: addresses.length, dead: [] };
};
const stub = code => ({ url: "data:text/javascript," + encodeURIComponent(code), shortCircuit: true });
registerHooks({ resolve(id, context, next) {
  if (id === "@/lib/db" || id === "./db") return stub("export const db=()=>globalThis.__pushDB");
  if (id === "@/lib/auth") return stub('export const requireUser=req=>({ ok:true, me:{id:req.headers.get("x-test-user")} })');
  if (id === "@/lib/fcm" || id === "./fcm") return stub("export const fcmReady=()=>true;export const sendFcm=globalThis.__deliver");
  if (id === "next/server") return next("next/server.js", context);
  if (id === "./names" || id === "./push-devices") return next(id + ".ts", context);
  if (id.startsWith("@/")) return next(new URL("../" + id.slice(2) + ".ts", import.meta.url).href, context);
  return next(id, context);
}});
const device = await import("../app/api/backstage/push/fcm/route.ts");
const { notify, otherOf } = await import("../lib/notify.ts");
const phone = n => "sample-device-address-" + n;
const req = (user, n) => new Request("https://example.test", { method: "POST", headers: { "x-test-user": user }, body: JSON.stringify({ token: phone(n) }) });
const note = { title: "Test", body: "Test" };
test("both accounts receive only their own notifications, including after reassignment and sign-out", async () => {
  await sql.exec("create table tasks(id int); insert into tasks values (123)");
  for (const [id, n] of [["umit", 1], ["dilfiraz", 2], ["umit", 1]]) assert.equal((await device.POST(req(id, n))).status, 200);
  await notify(otherOf("umit"), note);
  assert.deepEqual(sent.splice(0), [phone(2)]);
  await notify(otherOf("dilfiraz"), note);
  assert.deepEqual(sent.splice(0), [phone(1)]);
  await device.POST(req("dilfiraz", 1));
  await device.DELETE(req("umit", 1));
  await notify("umit", note);
  assert.deepEqual(sent, []);
  await notify("dilfiraz", note);
  assert.deepEqual(sent.splice(0).sort(), [phone(1), phone(2)]);
  await device.DELETE(req("dilfiraz", 1));
  await notify("dilfiraz", note);
  assert.deepEqual(sent, [phone(2)]);
  assert.deepEqual((await sql.query("select * from tasks")).rows, [{id:123}]);
});

test("one test per account, with no repeats or expired sends", async () => {
  await sql.exec("insert into backstage2_push_tests values ('umit',now()+interval '1 hour','pending'),('dilfiraz',now()-interval '1 hour','pending')");
  sent.length = 0;
  await device.POST(req("umit", 3));
  await device.POST(req("umit", 3));
  await device.POST(req("dilfiraz", 4));
  assert.deepEqual(sent, [phone(3)]);
  assert.equal((await sql.query("select state from backstage2_push_tests where user_id='umit'")).rows[0].state, "accepted");
});
