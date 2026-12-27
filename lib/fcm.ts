import { getVercelOidcToken } from "@vercel/oidc";
import type { Note } from "./notify";

// The Google provider accepts only this project's production deployment.
// There is no exported service-account key or client-side sender credential.
const project = "backstage-6a4e6";
const sender = "backstage2-push@" + project + ".iam.gserviceaccount.com";
const audience = "//iam.googleapis.com/projects/912566391367/locations/global/workloadIdentityPools/backstage2-production/providers/vercel";
export const fcmReady = () => process.env.VERCEL_ENV === "production";

async function post(url: string, data: object, bearer?: string) {
  return fetch(url, {
    method: "POST", cache: "no-store", signal: AbortSignal.timeout(5000),
    headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: "Bearer " + bearer } : {}) },
    body: JSON.stringify(data),
  });
}

let cached: { value: string; until: number } | undefined;
let pending: Promise<string> | undefined;
async function exchange() {
  const sts = await post("https://sts.googleapis.com/v1/token", {
    audience, grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
    requestedTokenType: "urn:ietf:params:oauth:token-type:access_token",
    subjectTokenType: "urn:ietf:params:oauth:token-type:jwt",
    subjectToken: await getVercelOidcToken(),
    scope: "https://www.googleapis.com/auth/cloud-platform",
  });
  if (!sts.ok) throw Error("exchange");
  const identity = await sts.json();
  if (!identity.access_token) throw Error("exchange");
  const iam = await post("https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/" + sender + ":generateAccessToken",
    { scope: ["https://www.googleapis.com/auth/firebase.messaging"], lifetime: "1800s" }, identity.access_token);
  if (!iam.ok) throw Error("identity");
  const result = await iam.json();
  if (!result.accessToken) throw Error("identity");
  cached = { value: result.accessToken, until: Date.parse(result.expireTime) };
  return cached.value;
}
function accessToken() {
  if (cached && cached.until > Date.now() + 60000) return Promise.resolve(cached.value);
  return pending ??= exchange().finally(() => { pending = undefined; });
}

const endpoint = "https://fcm.googleapis.com/v1/projects/" + project + "/messages:send";
let lastCheck = 0;
// FCM validates the payload and sender without delivering to a device.
export async function checkFcm() {
  if (!fcmReady()) return "missing";
  if (Date.now() - lastCheck < 300000) return "ok";
  try {
    const r = await post(endpoint, { validate_only: true, message: { topic: "backstage2-health", data: { check: "1" } } }, await accessToken());
    if (!r.ok) return "messaging";
    lastCheck = Date.now();
    return "ok";
  } catch (err) {
    const stage = err instanceof Error ? err.message : "";
    return ["exchange", "identity"].includes(stage) ? stage : "unavailable";
  }
}

export async function sendFcm(tokens: string[], note: Note) {
  const dead: string[] = [];
  let accepted = 0;
  if (fcmReady() && tokens.length) {
    try {
      const auth = await accessToken();
      await Promise.all(tokens.map(async token => {
        try {
          const r = await post(endpoint, { message: {
            token, notification: { title: note.title, body: note.body },
            data: { url: note.url ?? "/backstage", ...(note.tag === "test" ? { kind: "phone-test" } : {}) },
            android: { priority: "HIGH", ttl: note.tag === "test" ? "300s" : "86400s", notification: {
              channel_id: "backstage", icon: "ic_stat_backstage", color: "#1a47ff",
              ...(note.tag ? { tag: note.tag } : {}),
            } },
          } }, auth);
          if (r.ok) { accepted++; return; }
          if (r.status === 401) cached = undefined;
          const result = await r.json();
          if (result.error?.details?.some((d: {errorCode?: string}) => d.errorCode === "UNREGISTERED")) dead.push(token);
          else console.error("Firebase rejected a notification", r.status);
        } catch { console.error("Firebase request failed"); }
      }));
    } catch { console.error("Firebase sender unavailable"); }
  }
  return { dead, accepted };
}
