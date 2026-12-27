import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { requireUser } from "@/lib/auth";
import { fcmReady, sendFcm } from "@/lib/fcm";
import { ensurePushDevices } from "@/lib/push-devices";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function POST(req: Request) {
  const auth = await requireUser(req);
  if (!auth.ok) return auth.res;
  const body = await req.json().catch(() => null);
  const token = body?.token;
  if (!fcmReady()) return NextResponse.json({ error: "Push is unavailable." }, { status: 503 });
  if (typeof token !== "string" || !token || token.length > 4096)
    return NextResponse.json({ error: "Open the latest Backstage 2 to register this phone." }, { status: 400 });
  try {
    await ensurePushDevices();
    // Check ownership after the delay in case the phone signed out.
    await new Promise(r => setTimeout(r, 6000));
    const phone = await db().query("select 1 from backstage2_push_devices where token = $1 and user_id = $2", [token, auth.me.id]);
    if (!phone.rowCount) return NextResponse.json({ error: "Check notifications to register this phone first." }, { status: 409 });
    const { accepted } = await sendFcm([token], { title: "Backstage 2", body: "This phone can receive notifications.", tag: "test" });
    if (!accepted) return NextResponse.json({ error: "Firebase could not accept the test. Check notifications and retry." }, { status: 502 });
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ error: "Could not check this phone right now." }, { status: 503 });
  }
}
