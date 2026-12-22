importScripts("/offline-runtime-assets.js");

const STATIC_CACHE = "hirad-static-v6";
const OFFLINE_CACHE = "hirad-offline-v6";
const OFFLINE_PAGE = "/offline.html";
const OFFLINE_WORKSPACE = "/offline-workspace";

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(OFFLINE_CACHE);
    await cache.add(OFFLINE_PAGE);
    await cacheOfflineShell();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    Promise.all([
      self.clients.claim(),
      caches.keys().then((keys) =>
        Promise.all(
          keys
            .filter(
              (key) =>
                (key.startsWith("hirad-static-") && key !== STATIC_CACHE) ||
                (key.startsWith("hirad-offline-") && key !== OFFLINE_CACHE)
            )
            .map((key) => caches.delete(key))
        )
      ),
    ])
  );
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
  if (event.data?.type === "CACHE_OFFLINE_SHELL") {
    event.waitUntil(cacheOfflineShell());
  }
});

async function cacheOfflineShell() {
  const response = await fetch(OFFLINE_WORKSPACE, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`Offline workspace returned ${response.status}`);
  }

  const manifestResponse = await fetch("/offline-assets.json", {
    cache: "no-store",
  });
  if (!manifestResponse.ok) {
    throw new Error(
      `Offline asset manifest returned ${manifestResponse.status} for /offline-assets.json`
    );
  }
  const manifest = await manifestResponse.json();
  if (
    typeof manifest.buildId !== "string" ||
    !Array.isArray(manifest.assets) ||
    manifest.assets.some(
      (asset) =>
        typeof asset !== "string" ||
        !asset.startsWith("/") ||
        asset.startsWith("//")
    )
  ) {
    throw new Error("Offline asset manifest has an invalid format.");
  }

  const offlineCache = await caches.open(OFFLINE_CACHE);
  await offlineCache.put(OFFLINE_WORKSPACE, response.clone());
  const markup = await response.text();
  const discovery = globalThis.HiradOfflineAssetDiscovery;
  if (!discovery) {
    throw new Error("Offline runtime asset discovery could not be loaded.");
  }

  const workspaceUrl = new URL(OFFLINE_WORKSPACE, self.location.origin).toString();
  let uniqueAssets = discovery.uniqueAssetUrls([
    ...discovery.extractHtmlAssetUrls(
      markup,
      workspaceUrl,
      self.location.origin,
    ),
    ...manifest.assets,
  ]);

  const cssAssets = uniqueAssets.filter(
    (asset) => new URL(asset, self.location.origin).pathname.endsWith(".css"),
  );
  const cssMediaAssets = [];
  for (const cssAsset of cssAssets) {
    const cssUrl = new URL(cssAsset, self.location.origin);
    const cssResponse = await fetch(cssUrl, { cache: "no-store" });
    if (!cssResponse.ok) {
      throw new Error(
        `Offline asset failed: ${cssAsset} (HTTP ${cssResponse.status})`,
      );
    }
    const cssText = await cssResponse.text();
    cssMediaAssets.push(
      ...discovery.extractCssAssetUrls(
        cssText,
        cssUrl.toString(),
        self.location.origin,
      ),
    );
  }
  uniqueAssets = discovery.uniqueAssetUrls([
    ...uniqueAssets,
    ...cssMediaAssets,
  ]);
  const MAX_DISCOVERED_ASSETS = 300;
  if (uniqueAssets.length > MAX_DISCOVERED_ASSETS) {
    throw new Error(
      `Offline shell asset discovery exceeded ${MAX_DISCOVERED_ASSETS} assets.`,
    );
  }

  let nextAssetIndex = 0;
  const workerCount = Math.min(6, uniqueAssets.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextAssetIndex < uniqueAssets.length) {
        const asset = uniqueAssets[nextAssetIndex++];
        const assetResponse = await fetch(asset, { cache: "no-store" });
        if (!assetResponse.ok) {
          throw new Error(
            `Offline asset failed: ${asset} (HTTP ${assetResponse.status})`,
          );
        }
        if (new URL(asset, self.location.origin).pathname.endsWith(".js")) {
          const jsText = await assetResponse.clone().text();
          const jsAssets = discovery.extractJsAssetUrls(
            jsText,
            new URL(asset, self.location.origin).toString(),
            self.location.origin,
          );
          for (const jsAsset of jsAssets) {
            if (!uniqueAssets.includes(jsAsset)) {
              uniqueAssets.push(jsAsset);
              if (uniqueAssets.length > MAX_DISCOVERED_ASSETS) {
                throw new Error(
                  `Offline shell asset discovery exceeded ${MAX_DISCOVERED_ASSETS} assets.`,
                );
              }
            }
          }
        }
        const assetCache = asset.startsWith("/_next/static/")
          ? await caches.open(STATIC_CACHE)
          : offlineCache;
        await assetCache.put(asset, assetResponse);
      }
    })
  );
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);

  if (request.method !== "GET" || url.origin !== self.location.origin) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request, { cache: "no-store" })
        .then(async (response) => {
          if (response.ok && url.pathname === OFFLINE_WORKSPACE) {
            const offlineCache = await caches.open(OFFLINE_CACHE);
            await offlineCache.put(OFFLINE_WORKSPACE, response.clone());
          }
          return response;
        })
        .catch(async () => {
          const offlineCache = await caches.open(OFFLINE_CACHE);
          const offlineWorkspace = await offlineCache.match(OFFLINE_WORKSPACE);
          if (offlineWorkspace) return offlineWorkspace;
          const cachedOfflinePage = await offlineCache.match(OFFLINE_PAGE);
          return (
            cachedOfflinePage ??
            new Response("Offline", {
              status: 503,
              statusText: "Service Unavailable",
              headers: { "Content-Type": "text/plain; charset=utf-8" },
            })
          );
        })
    );
    return;
  }

  if (url.pathname === "/offline-assets.json") {
    event.respondWith(
      fetch(request, { cache: "no-store" }).then((response) => {
        if (!response.ok) {
          throw new Error(
            `Offline asset manifest returned ${response.status} for /offline-assets.json`
          );
        }
        return response;
      })
    );
    return;
  }

  if (
    url.pathname.startsWith("/_next/static/")
  ) {
    event.respondWith(
      caches.open(STATIC_CACHE).then(async (cache) => {
        const cachedResponse = await cache.match(request);
        if (cachedResponse) return cachedResponse;

        const response = await fetch(request);
        if (response.ok) {
          await cache.put(request, response.clone());
        }
        return response;
      })
    );
    return;
  }

  if (
    ["font", "image", "manifest", "script", "style"].includes(request.destination)
  ) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(STATIC_CACHE);
        try {
          const response = await fetch(request);
          if (response.ok) {
            await cache.put(request, response.clone());
          }
          return response;
        } catch (error) {
          const cachedResponse = await cache.match(request);
          if (cachedResponse) return cachedResponse;
          throw error;
        }
      })()
    );
  }
});
