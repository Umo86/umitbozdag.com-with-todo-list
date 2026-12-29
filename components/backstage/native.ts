"use client";

// The Android app's extras, used only when Backstage runs inside the app
// (mobile/, built with Capacitor). In a normal browser every function here
// quietly does nothing, so the website behaves exactly as before.
//
// - reminders are scheduled on the phone, so they go off with the app closed
// - each reminder has Done and Snooze 1h buttons
// - an 8am summary for each of the next 7 days
// - "Add a task" shortcut and backstage:// links
// - push notifications (Firebase Cloud Messaging): hearts, messages and joint
//   to-dos reach the phone while the app is closed
import { Capacitor } from "@capacitor/core";
import { occurrences } from "./calendar-utils";
import { forMe, type CalEvent, type Task, type UserId } from "./types";

export const isApp = () => typeof window !== "undefined" && Capacitor.isNativePlatform();

const plugins = () =>
  Promise.all([
    import("@capacitor/local-notifications").then((m) => m.LocalNotifications),
    import("@capacitor/app").then((m) => m.App),
  ]);

// Notification ids are 31-bit numbers; a task's id is hashed into one.
function idFor(taskId: string): number {
  let h = 2166136261;
  for (let i = 0; i < taskId.length; i++) h = Math.imul(h ^ taskId.charCodeAt(i), 16777619);
  return (h >>> 1) % 800_000_000 + 1_000;
}
const DIGEST_BASE = 900_000_000; // + day offset 0..6

export type NotificationAction = { action: "open" | "done" | "snooze"; taskId: string | null; eventId: string | null };

const DIGEST_HOUR = 8;
const MAX_SCHEDULED = 200; // Android keeps at most 500 alarms per app

/** Ask once for notification permission and set up the buttons. */
export async function prepareNotifications(): Promise<"granted" | "denied"> {
  if (!isApp()) return "denied";
  const [LN] = await plugins();
  let perm = await LN.checkPermissions();
  if (perm.display !== "granted") perm = await LN.requestPermissions();
  await LN.registerActionTypes({
    types: [
      {
        id: "TASK",
        actions: [
          { id: "done", title: "Done" },
          { id: "snooze", title: "Snooze 1h" },
        ],
      },
    ],
  });
  await LN.createChannel({
    id: "reminders",
    name: "Reminders",
    description: "Task reminders from Backstage",
    importance: 5,
    visibility: 1,
    vibration: true,
  }).catch(() => {});
  await LN.createChannel({
    id: "digest",
    name: "Morning summary",
    description: "What's due today, at 8am",
    importance: 3,
    visibility: 1,
  }).catch(() => {});
  return perm.display === "granted" ? "granted" : "denied";
}

// A separate ID outside the task and digest ranges. No task or server writes.
export async function testLocalReminder(): Promise<"sent" | "denied"> {
  if (await prepareNotifications() !== "granted") return "denied";
  const [LN] = await plugins();
  await LN.schedule({ notifications: [{
    id: 910_000_000,
    channelId: "reminders",
    title: "Backstage",
    body: "This is a test reminder from this phone.",
  }] });
  return "sent";
}

/** Whether Android lets reminders fire on the minute (Android 12+ setting). */
export async function exactAlarms(): Promise<"granted" | "denied" | "n/a"> {
  if (!isApp()) return "n/a";
  const [LN] = await plugins();
  try {
    const r = await LN.checkExactNotificationSetting();
    return r.exact_alarm === "granted" ? "granted" : "denied";
  } catch {
    return "n/a";
  }
}
export async function openExactAlarmSetting() {
  if (!isApp()) return;
  const [LN] = await plugins();
  await LN.changeExactNotificationSetting().catch(() => {});
}

const ymd = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/**
 * Replace everything scheduled on the phone with the current reminders:
 * the signed-in person's own items, and joint items meant for them.
 */
export type Extra = { key: string; title: string; body: string; at: Date };

export async function syncReminders(allTasks: Task[], events: CalEvent[], me: UserId, extras: Extra[] = []): Promise<number> {
  if (!isApp()) return 0;
  const [LN] = await plugins();
  const pending = await LN.getPending();
  if (pending.notifications.length) {
    await LN.cancel({ notifications: pending.notifications.map((n) => ({ id: n.id })) });
  }
  const now = Date.now();
  const tasks = allTasks.filter((t) => forMe(t.owner, t.assignee, me));
  const open = tasks.filter((t) => t.status !== "done");
  const mine = events.filter((e) => !e.busy && forMe(e.owner, e.assignee, me));
  const from = ymd(new Date());
  const to = ymd(new Date(now + 14 * 86_400_000));

  const reminders = open
    .filter((t) => t.remind_at && new Date(t.remind_at).getTime() > now + 5_000)
    .sort((a, b) => new Date(a.remind_at!).getTime() - new Date(b.remind_at!).getTime())
    .slice(0, MAX_SCHEDULED)
    .map((t) => ({
      id: idFor(t.id),
      title: t.title,
      body: t.due_date ? `Due ${new Date(t.due_date + "T00:00:00").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })}` : "Backstage reminder",
      schedule: { at: new Date(t.remind_at!), allowWhileIdle: true },
      actionTypeId: "TASK",
      channelId: "reminders",
      extra: { taskId: t.id },
      smallIcon: "ic_stat_backstage",
      iconColor: "#1a47ff",
    }));

  // Event reminders for the next two weeks (each repeat counts separately).
  const eventAlerts = mine
    .filter((e) => e.remind_minutes !== null)
    .flatMap((e) => occurrences(e, from, to).map((o) => ({ e, o })))
    .map(({ e, o }) => {
      const start = o.start ?? new Date(`${o.day}T09:00`); // all-day: from 9am that day
      const at = new Date(start.getTime() - (e.remind_minutes ?? 0) * 60_000);
      const when = o.start
        ? o.start.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
        : "All day";
      return {
        id: idFor(`${e.id}|${o.day}`),
        title: e.title,
        body: [when, e.location, e.owner === "joint" ? "Joint" : null].filter(Boolean).join(" · "),
        schedule: { at, allowWhileIdle: true },
        channelId: "reminders",
        extra: { taskId: null, eventId: e.id },
        smallIcon: "ic_stat_backstage",
        iconColor: e.added_by === "dilfiraz" ? "#e0457b" : "#1a47ff",
      };
    })
    .filter((n) => n.schedule.at.getTime() > now + 5_000)
    .sort((a, b) => a.schedule.at.getTime() - b.schedule.at.getTime())
    .slice(0, 150);

  // An 8am summary for today (if it's still before 8) and the next six days.
  const digests = [];
  const today = new Date();
  for (let i = 0; i < 7; i++) {
    const at = new Date(today.getFullYear(), today.getMonth(), today.getDate() + i, DIGEST_HOUR, 0);
    if (at.getTime() <= now) continue;
    const day = ymd(at);
    const due = open.filter((t) => t.due_date === day).length;
    const late = open.filter((t) => t.due_date && t.due_date < day).length;
    const evs = mine.flatMap((e) => occurrences(e, day, day));
    if (!due && !late && !evs.length) continue;
    const parts = [];
    if (evs.length) parts.push(`${evs.length} event${evs.length === 1 ? "" : "s"}`);
    if (due) parts.push(`${due} due today`);
    if (late) parts.push(`${late} overdue`);
    const first = [
      ...evs
        .sort((a, b) => (a.start?.getTime() ?? 0) - (b.start?.getTime() ?? 0))
        .map((o) => (o.start ? `${o.start.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })} ${o.title}` : o.title)),
      ...open.filter((t) => t.due_date === day).map((t) => t.title),
    ].slice(0, 3);
    digests.push({
      id: DIGEST_BASE + i,
      title: parts.join(", "),
      body: first.length ? first.join(" · ") : "Open Backstage to catch up.",
      schedule: { at, allowWhileIdle: true },
      channelId: "digest",
      extra: { taskId: null, digest: true },
      smallIcon: "ic_stat_backstage",
      iconColor: "#1a47ff",
    });
  }

  // birthdays, countdown days and the like
  const special = extras
    .filter((x) => x.at.getTime() > now + 5_000)
    .slice(0, 40)
    .map((x) => ({
      id: idFor(`extra|${x.key}`),
      title: x.title,
      body: x.body,
      schedule: { at: x.at, allowWhileIdle: true },
      channelId: "reminders",
      extra: { taskId: null },
      smallIcon: "ic_stat_backstage",
      iconColor: "#e0457b",
    }));

  const all = [...reminders, ...eventAlerts, ...digests, ...special];
  if (all.length) await LN.schedule({ notifications: all });
  return reminders.length;
}

/**
 * Listen for the app's own events: notification taps and buttons, the
 * home-screen shortcut, and the app coming back to the front.
 */
export async function listen(handlers: {
  onNotification: (a: NotificationAction) => void;
  onLink: (path: "add" | "today" | "other") => void;
  onResume: () => void;
  /** Android back button: return true if something was closed. */
  onBack: () => boolean;
}): Promise<() => void> {
  if (!isApp()) return () => {};
  const [LN, App] = await plugins();
  const linkPath = (url: string) =>
    /capture|speak|add/i.test(url) ? "add" : /today/i.test(url) ? "today" : "other";

  const subs = await Promise.all([
    LN.addListener("localNotificationActionPerformed", (e) => {
      const taskId = (e.notification.extra?.taskId as string | null) ?? null;
      const eventId = (e.notification.extra?.eventId as string | null) ?? null;
      const action = e.actionId === "done" ? "done" : e.actionId === "snooze" ? "snooze" : "open";
      handlers.onNotification({ action, taskId, eventId });
    }),
    App.addListener("appUrlOpen", (e) => handlers.onLink(linkPath(e.url))),
    App.addListener("resume", () => handlers.onResume()),
    App.addListener("backButton", () => {
      if (!handlers.onBack()) void App.minimizeApp();
    }),
  ]);
  // opened from the shortcut while the app was closed
  const launch = await App.getLaunchUrl().catch(() => undefined);
  if (launch?.url) handlers.onLink(linkPath(launch.url));
  return () => subs.forEach((s) => void s.remove());
}

/** Buzz the phone (Android app and Android browsers; quietly does nothing elsewhere). */
export const BUZZ = {
  heart: [180, 120, 180, 520, 180, 120, 180, 520, 180, 120, 180, 520, 180, 120, 180, 520, 180, 120, 700], // heartbeats for 5 seconds
  mood: [600, 150, 600, 150, 600, 150, 600, 150, 600, 150, 600, 150, 500], // pulses for 5 seconds
  message: [120, 80, 120],
  tap: [25],
};
export function buzz(pattern: number[]) {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    /* not supported */
  }
}

// ——— push notifications (Firebase Cloud Messaging) ———
// Builds through 59 share the package but lack Firebase resources. Never
// call the push plugin on those builds. WebView user agents can be modified.
export const pushLabels = {
  idle: "Checking this phone…",
  connecting: "Connecting to Firebase…",
  saving: "Registering this phone with Backstage…",
  on: "This phone is registered for push notifications.",
  original: "You’re using the original Backstage. Screens update automatically. This phone can show scheduled reminders. Open Backstage to see new messages and shared tasks.",
  update: "Install Backstage 2 build 60 or newer for push notifications.",
  denied: "Allow notifications for Backstage 2 in Android settings.",
  bridge: "Android app services are unavailable. Close and reopen Backstage.",
  firebase: "Firebase could not register this phone. Check Google Play services and your connection.",
  timeout: "Registration timed out. Check your connection and try again.",
  server: "Backstage couldn’t save this phone. Check your connection and try again.",
  session: "Sign in again to register this phone.",
} as const;
export type PhoneStatus = keyof typeof pushLabels;
let registeredAddress: string | undefined;
export const currentPushAddress = () => registeredAddress;
let generation = 0;
let pushEnabled = false;
export function stopPush() {
  generation++;
  registeredAddress = undefined;
}

export async function registerPush(
  save: (token: string) => Promise<unknown>,
  onOpen: (url: string) => void,
  status: (value: PhoneStatus) => void,
  onTest: () => void
): Promise<PhoneStatus> {
  const attempt = ++generation;
  registeredAddress = undefined;
  if (!isApp()) return "bridge";
  try {
    const { App } = await import("@capacitor/app");
    const info = await App.getInfo();
    if (info.id === "com.umitbozdag.backstage") return "original";
    if (info.id !== "com.umitbozdag.backstage2" || !/^\d+$/.test(info.build) || Number(info.build) < 60) return "update";
    if (attempt !== generation) return "idle";
    pushEnabled = true;
    const { PushNotifications: PN } = await import("@capacitor/push-notifications");
    let perm = await PN.checkPermissions();
    if (perm.receive === "prompt" || perm.receive === "prompt-with-rationale") perm = await PN.requestPermissions();
    if (perm.receive !== "granted") return "denied";
    if (attempt !== generation) return "idle";
    status("connecting");
    await PN.removeAllListeners();
    await PN.createChannel({
      id: "backstage", name: "Hearts, messages and updates",
      description: "Messages and updates to shared lists",
      importance: 4, visibility: 1, vibration: true,
    }).catch(() => {});
    let finish!: (value: PhoneStatus) => void;
    const result = new Promise<PhoneStatus>(resolve => { finish = resolve; });
    await PN.addListener("registration", async t => {
      if (attempt !== generation || !t.value) return;
      status("saving");
      try {
        await save(t.value);
        if (attempt !== generation) return;
        registeredAddress = t.value;
        status("on");
        finish("on");
      } catch (error) {
        if (attempt !== generation) return;
        const failure = (error as {status?: number}).status === 401 ? "session" : "server";
        status(failure);
        finish(failure);
      }
    });
    await PN.addListener("registrationError", () => {
      if (attempt === generation && !registeredAddress) finish("firebase");
    });
    await PN.addListener("pushNotificationReceived", notification => {
      if (attempt === generation && notification.data?.kind === "phone-test") onTest();
    });
    await PN.addListener("pushNotificationActionPerformed", a => {
      const url = a.notification.data?.url;
      if (attempt === generation && typeof url === "string") onOpen(url);
    });
    if (attempt !== generation) return "idle";
    void PN.register().catch(() => finish("firebase"));
    return await result;
  } catch {
    return "bridge";
  }
}

export async function forgetPush(drop: (token: string) => Promise<unknown>): Promise<void> {
  const token = registeredAddress;
  stopPush();
  if (token) await drop(token).catch(() => {});
  if (!pushEnabled) return;
  const { PushNotifications: PN } = await import("@capacitor/push-notifications");
  await PN.removeAllListeners();
  await PN.unregister().catch(() => {});
}
