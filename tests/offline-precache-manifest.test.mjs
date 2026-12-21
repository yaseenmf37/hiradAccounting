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
    await mkdir(
      path.join(projectDirectory, ".next", "static", "build-123"),
      { recursive: true },
    );
    await mkdir(
      path.join(projectDirectory, ".next", "static", "media"),
      { recursive: true },
    );
    await mkdir(path.join(projectDirectory, "public"), { recursive: true });
    await writeFile(path.join(projectDirectory, ".next", "BUILD_ID"), "build-123");
    await writeFile(
      path.join(projectDirectory, ".next", "static", "chunks", "contacts.js"),
      "contacts"
    );
    await writeFile(
      path.join(projectDirectory, ".next", "static", "media", "font.woff2"),
      "font",
    );
    await writeFile(
      path.join(projectDirectory, ".next", "static", "build-123", "_buildManifest.js"),
      "internal",
    );
    await writeFile(
      path.join(projectDirectory, ".next", "static", "build-123", "_clientMiddlewareManifest.js"),
      "internal",
    );
    await writeFile(
      path.join(projectDirectory, ".next", "static", "build-123", "_ssgManifest.js"),
      "internal",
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
      "/_next/static/media/font.woff2",
      "/icon-192.png",
    ]);
    assert.equal(result.assetCount, 3);
    assert.equal(
      result.manifestPath,
      path.join(projectDirectory, "public", "offline-assets.json"),
    );
    assert.equal(new Set(manifest.assets).size, manifest.assets.length);
    assert.equal(
      manifest.assets.every((asset) =>
        asset.startsWith("/_next/static/chunks/") ||
        asset.startsWith("/_next/static/media/") ||
        asset.startsWith("/icon-")
      ),
      true,
    );
    assert.equal(
      manifest.assets.some((asset) =>
        asset.endsWith("/_buildManifest.js") ||
        asset.endsWith("/_clientMiddlewareManifest.js") ||
        asset.endsWith("/_ssgManifest.js")
      ),
      false,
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
