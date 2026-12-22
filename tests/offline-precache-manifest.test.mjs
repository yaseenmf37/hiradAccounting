import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { generateOfflineAssetManifest } from "../scripts/generate-offline-asset-manifest.mjs";

function awaitFileText() {
  return readFileSync(
    new URL("../public/offline-runtime-assets.js", import.meta.url),
    "utf8",
  );
}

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
      path.join(projectDirectory, "public", "offline-runtime-assets.js"),
      "runtime",
    );
    await writeFile(
      path.join(projectDirectory, "public", "offline-assets.json"),
      JSON.stringify({ buildId: "stale-build", assets: ["/stale.js"] }),
    );

    const result = await generateOfflineAssetManifest(projectDirectory);
    const manifest = JSON.parse(
      await readFile(result.manifestPath, "utf8")
    );

    assert.equal(manifest.buildId, "build-123");
    assert.deepEqual(manifest.assets, ["/icon-192.png"]);
    assert.equal(result.assetCount, 1);
    assert.equal(
      result.manifestPath,
      path.join(projectDirectory, "public", "offline-assets.json"),
    );
    assert.equal(new Set(manifest.assets).size, manifest.assets.length);
    assert.equal(
      manifest.assets.every((asset) =>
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
  assert.match(serviceWorker, /const STATIC_CACHE = "hirad-static-v6"/);
  assert.match(serviceWorker, /const OFFLINE_CACHE = "hirad-offline-v6"/);
  assert.doesNotMatch(serviceWorker, /\/_next\/static\/offline-assets\.json/);
});

test("failed asset install rejects and does not activate or delete old caches", async () => {
  const serviceWorker = await readFile(
    new URL("../public/sw.js", import.meta.url),
    "utf8",
  );

  assert.match(serviceWorker, /await cacheOfflineShell\(\);/);
  assert.match(serviceWorker, /self\.addEventListener\("activate"/);
  assert.doesNotMatch(serviceWorker, /catch\s*\(error\)\s*\{[\s\S]*cacheOfflineShell/);
  assert.match(
    serviceWorker,
    /Offline asset failed: \$\{asset\} \(HTTP \$\{assetResponse\.status\}\)/,
  );
  assert.doesNotMatch(
    serviceWorker
      .slice(serviceWorker.indexOf('self.addEventListener("install"'))
      .slice(0, serviceWorker.indexOf('self.addEventListener("activate"')),
    /caches\.delete/,
  );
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

test("runtime discovery extracts deduplicated same-origin HTML and CSS assets", () => {
  const source = awaitFileText();
  const context = vm.createContext({
    URL,
    globalThis: {},
  });
  context.globalThis = context;
  vm.runInContext(source, context);
  const discovery = context.HiradOfflineAssetDiscovery;

  const html = `
    <script src="/_next/static/immutable/chunks/app.js"></script>
    <link rel="stylesheet" href="/_next/static/immutable/chunks/app.css">
    <script src="https://cdn.example.com/external.js"></script>
  `;
  assert.deepEqual(
    Array.from(discovery.extractHtmlAssetUrls(
      html,
      "https://hirad.example/offline-workspace",
      "https://hirad.example",
    )),
    [
      "/_next/static/immutable/chunks/app.js",
      "/_next/static/immutable/chunks/app.css",
    ],
  );

  const css = `
    @font-face { src: url("../media/app.woff2") format("woff2"); }
    .icon { background: url('/_next/static/immutable/media/icon.svg'); }
  `;
  assert.deepEqual(
    Array.from(discovery.extractCssAssetUrls(
      css,
      "https://hirad.example/_next/static/immutable/chunks/app.css",
      "https://hirad.example",
    )),
    [
      "/_next/static/immutable/media/app.woff2",
      "/_next/static/immutable/media/icon.svg",
    ],
  );
});

test("runtime discovery rejects external and non-asset URLs", () => {
  const source = awaitFileText();
  const context = vm.createContext({ URL, globalThis: {} });
  context.globalThis = context;
  vm.runInContext(source, context);
  const discovery = context.HiradOfflineAssetDiscovery;

  assert.equal(
    discovery.normalizeAssetUrl(
      "https://cdn.example.com/font.woff2",
      "https://hirad.example/offline-workspace",
      "https://hirad.example",
    ),
    null,
  );
  assert.equal(
    discovery.normalizeAssetUrl(
      "data:font/woff2;base64,AAAA",
      "https://hirad.example/offline-workspace",
      "https://hirad.example",
    ),
    null,
  );
});

test("runtime discovery extracts transitive JS chunk dependencies only", () => {
  const source = awaitFileText();
  const context = vm.createContext({ URL, globalThis: {} });
  context.globalThis = context;
  vm.runInContext(source, context);
  const discovery = context.HiradOfflineAssetDiscovery;

  assert.deepEqual(
    Array.from(discovery.extractJsAssetUrls(
      `
        import("/_next/static/chunks/child.js");
        const external = "https://cdn.example.com/external.js";
        const relative = "static/chunks/dependency.js";
      `,
      "https://hirad.example/_next/static/chunks/parent.js",
      "https://hirad.example",
    )),
    [
      "/_next/static/chunks/child.js",
      "/_next/static/chunks/dependency.js",
    ],
  );
});
