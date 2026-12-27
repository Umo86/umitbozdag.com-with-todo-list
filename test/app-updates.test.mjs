import assert from "node:assert/strict";
import { test } from "node:test";
import { canRefreshApp, compatibleAppUpdate, newerAppBuild } from "../lib/app-updates.ts";

test("native update prompts require a known, higher integer build", () => {
  assert.ok(newerAppBuild("50", 51));
  for (const available of [null, 0, -1, 49, 50, "51", 51.2, Infinity]) assert.equal(newerAppBuild("50", available), false);
  for (const installed of [undefined, "", "1.0.50", "50x", null, 0]) assert.equal(newerAppBuild(installed, 51), false);
});
test("automatic updates wait for editing, saving, dragging and background activity to end", () => {
  const idle = { hidden: false, editing: false, saving: false, dragging: false };
  assert.ok(canRefreshApp(idle));
  for (const key of Object.keys(idle)) assert.equal(canRefreshApp({ ...idle, [key]: true }), false, key);
});
test("unverified legacy APKs and installs outside the verified signing chain never get an update prompt", () => {
  assert.equal(compatibleAppUpdate("40", 50, null), false);
  assert.equal(compatibleAppUpdate("40", 51, 50), false);
  assert.equal(compatibleAppUpdate("50", 51, 50), true);
  assert.equal(compatibleAppUpdate("51", 52, 50), true);
  for (const invalid of [0, -1, 50.5, "50", null]) assert.equal(compatibleAppUpdate("50", 51, invalid), false);
});

test("Backstage 2 metadata and download point to the same release, separate from build 50", async t => {
  const { APK_URL, LEGACY_APK_URL, latestRelease } = await import("../lib/app-download.ts");
  assert.ok(APK_URL.endsWith("/android-v2-latest/Backstage2.apk"));
  assert.ok(LEGACY_APK_URL.endsWith("/android-latest/Backstage.apk"));
  let asset = "Backstage.apk";
  t.mock.method(globalThis, "fetch", async url => {
    assert.ok(url.endsWith("/releases/tags/android-v2-latest"));
    return Response.json({
      name: "Backstage 2 for Android · build 61",
      body: "Compatible updates from build 60",
      assets: [{ name: asset, size: 123, state: "uploaded" }],
    });
  });
  assert.equal((await latestRelease()).build, null);
  asset = "Backstage2.apk";
  const release = await latestRelease();
  assert.equal(release.build, 61);
  assert.equal(compatibleAppUpdate("50", release.build, release.compatibleFromBuild), false);
  assert.equal(compatibleAppUpdate("60", release.build, release.compatibleFromBuild), true);
});
