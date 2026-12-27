import { ensurePushDevices } from "@/lib/push-devices";
import { sendFcm } from "@/lib/fcm";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { requireUser } from "@/lib/auth";

export const dynamic = "force-dynamic";

// The Android app tells the server its push address (a Firebase token) each
// time it opens, and takes it back when the person signs out. A phone belongs
// to whoever is signed in on it now.
const clean = (v: unknown) => (typeof v === "string" && /^[A-Za-z0-9_:\-.]{20,4096}$/.test(v) ? v : null);

export async function POST(req: Request) {
  const auth = await requireUser(req);
  if (!auth.ok) return auth.res;
  const body = await req.json().catch(() => null);
  if (["bridge", "firebase", "timeout", "server"].includes(body?.stage)) {
    console.info("Backstage 2 push stage", body.stage);
    return NextResponse.json({ ok: true });
  }
  const token = clean(body?.token);
  if (!token) return NextResponse.json({ error: "That push address isn't valid." }, { status: 400 });
  try {
    await ensurePushDevices();
    await db().query(
      `insert into backstage2_push_devices (token, user_id) values ($1, $2)
       on conflict (token) do update set user_id = excluded.user_id, last_seen = now()`,
      [token, auth.me.id]
    );
    // Claim an explicitly requested test once, even on concurrent app resumes.
    // No queued test is required for a registration to succeed.
    try {
      const claim = await db().query(
        "update backstage2_push_tests set state = 'sending' where user_id = $1 and expires_at > now() and state = 'pending' and exists (select 1 from backstage2_push_devices where token = $2 and user_id = $1) returning user_id",
        [auth.me.id, token]
      );
      if (claim.rowCount) {
        const { accepted } = await sendFcm([token], { title: "Backstage 2", body: "Test notification received on this phone.", tag: "test" });
        await db().query("update backstage2_push_tests set state = $2 where user_id = $1 and state = 'sending'", [auth.me.id, accepted ? "accepted" : "failed"]);
      }
    } catch { console.warn("Backstage 2 test unavailable"); }
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("Device registration failed");
    return NextResponse.json({ error: "Something went wrong on the server." }, { status: 500 });
  }
}

export async function DELETE(req: Request) {
  const auth = await requireUser(req);
  if (!auth.ok) return auth.res;
  const token = clean(((await req.json().catch(() => ({}))) as { token?: unknown }).token);
  if (!token) return NextResponse.json({ ok: true });
  await db()
    .query(`delete from backstage2_push_devices where token = $1 and user_id = $2`, [token, auth.me.id])
    .catch(() => {});
  return NextResponse.json({ ok: true });
}
