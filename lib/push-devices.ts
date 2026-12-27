import { db } from "./db";

// Separate registrations keep the original app and all planner tables untouched.
let ready: Promise<void> | undefined;
export function ensurePushDevices() {
  return ready ??= db().query(`create table if not exists backstage2_push_devices (
    token text primary key, user_id text not null, last_seen timestamptz not null default now()
  )`).then(() => db().query(`create table if not exists backstage2_push_tests (
    user_id text primary key, expires_at timestamptz not null, state text not null
  )`)).then(() => {}).catch(err => { ready = undefined; throw err; });
}
