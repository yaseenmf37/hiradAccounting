import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { generateOfflineAssetManifest } from "../scripts/generate-offline-asset-manifest.mjs";

test("offline asset manifest includes build assets and public files but not the service worker", async () => {
  const projectDirectory = await mkdtemp(
    path.join(os.tmpdir(), "hirad-offline-assets-")
  );

  try {
    await mkdir(path.join(projectDirectory, ".next", "static", "chunks"), {
      recursive: true,
    });
    await mkdir(path.join(projectDirectory, "public"), { recursive: true });
    await writeFile(path.join(projectDirectory, ".next", "BUILD_ID"), "build-123");
    await writeFile(
      path.join(projectDirectory, ".next", "static", "chunks", "contacts.js"),
      "contacts"
    );
    await writeFile(path.join(projectDirectory, "public", "icon-192.png"), "icon");
    await writeFile(path.join(projectDirectory, "public", "sw.js"), "worker");
    await writeFile(
      path.join(projectDirectory, "public", "offline-assets.json"),
      JSON.stringify({ buildId: "stale-build", assets: ["/stale.js"] }),
    );

    const result = await generateOfflineAssetManifest(projectDirectory);
    const manifest = JSON.parse(
      await readFile(result.manifestPath, "utf8")
    );

    assert.equal(manifest.buildId, "build-123");
    assert.deepEqual(manifest.assets, [
      "/_next/static/chunks/contacts.js",
      "/icon-192.png",
    ]);
    assert.equal(result.assetCount, 2);
    assert.equal(
      result.manifestPath,
      path.join(projectDirectory, "public", "offline-assets.json"),
    );
  } finally {
    await rm(projectDirectory, { recursive: true, force: true });
  }
});

test("service worker navigation fallback serves the workspace shell without a redirect", async () => {
  const serviceWorker = await readFile(
    new URL("../public/sw.js", import.meta.url),
    "utf8"
  );

  assert.match(serviceWorker, /const offlineWorkspace = await offlineCache\.match\(OFFLINE_WORKSPACE\)/);
  assert.match(serviceWorker, /if \(offlineWorkspace\) return offlineWorkspace;/);
  assert.doesNotMatch(serviceWorker, /Response\.redirect/);
});

test("service worker fetches the public offline manifest and uses versioned caches", async () => {
  const serviceWorker = await readFile(
    new URL("../public/sw.js", import.meta.url),
    "utf8",
  );

  assert.match(serviceWorker, /fetch\("\/offline-assets\.json"/);
  assert.match(serviceWorker, /Offline asset manifest returned \$\{manifestResponse\.status\} for \/offline-assets\.json/);
  assert.match(serviceWorker, /const STATIC_CACHE = "hirad-static-v5"/);
  assert.match(serviceWorker, /const OFFLINE_CACHE = "hirad-offline-v5"/);
  assert.doesNotMatch(serviceWorker, /\/_next\/static\/offline-assets\.json/);
});

test("persistent storage uses a guarded user-triggered request", async () => {
  const controls = await readFile(
    new URL("../src/components/shared/pwa-controls.tsx", import.meta.url),
    "utf8",
  );

  assert.doesNotMatch(
    controls,
    /void navigator\.storage\.persist\(\)/,
  );
  assert.match(controls, /async function requestPersistentStorage/);
  assert.match(controls, /persistentStorageRequested\.current/);
  assert.match(controls, /محافظت از داده آفلاین/);
  assert.match(controls, /مجوز پایدار رد شد/);
});
