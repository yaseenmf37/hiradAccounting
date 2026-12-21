"use client";

import { Download, HardDrive, RefreshCw, Wifi, WifiOff } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  getActiveOfflineWorkspace,
  getOfflineOutboxOperations,
  isOfflineWorkspaceUnlocked,
} from "@/lib/offline-storage";

type InstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
};

function isInstallPromptEvent(event: Event): event is InstallPromptEvent {
  return (
    "prompt" in event &&
    typeof event.prompt === "function" &&
    "userChoice" in event
  );
}

function subscribeToConnection(onChange: () => void) {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);

  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

function getConnectionStatus() {
  return navigator.onLine;
}

export default function PwaControls() {
  const online = useSyncExternalStore(
    subscribeToConnection,
    getConnectionStatus,
    () => true
  );
  const [networkUnavailable, setNetworkUnavailable] = useState(false);
  const [installPrompt, setInstallPrompt] = useState<InstallPromptEvent | null>(
    null
  );
  const [storageError, setStorageError] = useState(false);
  const [snapshotStatus, setSnapshotStatus] = useState<
    "pending" | "complete" | "error" | "unavailable" | null
  >(null);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [lastSnapshotAt, setLastSnapshotAt] = useState<string | null>(null);
  const [lastSuccessfulSyncAt, setLastSuccessfulSyncAt] = useState<string | null>(null);
  const [outboxStatus, setOutboxStatus] = useState<{
    pending: number;
    errors: number;
    lastError: string | null;
  } | null>(null);
  const [registration, setRegistration] =
    useState<ServiceWorkerRegistration | null>(null);
  const [updateReady, setUpdateReady] = useState(false);
  const [persistentStorage, setPersistentStorage] = useState<
    "unknown" | "supported" | "persistent" | "denied" | "unsupported"
  >("unknown");
  const [storageEstimate, setStorageEstimate] = useState<{
    usage: number | null;
    quota: number | null;
  }>({ usage: null, quota: null });
  const [requestingPersistentStorage, setRequestingPersistentStorage] =
    useState(false);
  const persistentStorageRequested = useRef(false);

  useEffect(() => {
    const handleNetworkUnavailable = () => setNetworkUnavailable(true);
    const handleNetworkRestored = () => setNetworkUnavailable(false);
    const handleInstallPrompt = (event: Event) => {
      if (!isInstallPromptEvent(event)) return;
      event.preventDefault();
      setInstallPrompt(event);
    };
    const handleInstalled = () => setInstallPrompt(null);
    const handleStorageError = () => setStorageError(true);
    const handleStorageReady = () => setStorageError(false);
    let active = true;
    const refreshSnapshotStatus = () => {
      void getActiveOfflineWorkspace()
        .then((workspace) => {
          if (!active) return;
          setSnapshotStatus(
            workspace ? workspace.snapshotStatus ?? "unavailable" : null
          );
          setSnapshotError(workspace?.lastSnapshotError ?? null);
          setLastSnapshotAt(workspace?.lastSnapshotAt ?? null);
          setLastSuccessfulSyncAt(workspace?.lastSuccessfulSyncAt ?? null);
          if (!workspace || !isOfflineWorkspaceUnlocked(workspace.accountKey)) {
            setOutboxStatus(null);
            return;
          }
          return getOfflineOutboxOperations(workspace.accountKey).then((operations) => {
            if (!active) return;
            const failed = operations.filter((operation) => operation.status === "failed");
            const errors = operations.filter((operation) => operation.lastError);
            const latestError = errors.sort(
              (left, right) => right.updatedAt.localeCompare(left.updatedAt),
            )[0];
            setOutboxStatus({
              pending: operations.filter(
                (operation) => operation.status === "pending" || operation.status === "syncing",
              ).length,
              errors: Math.max(failed.length, errors.length),
              lastError: latestError?.lastError ?? null,
            });
          });
        })
        .catch((error: unknown) => {
          console.error("Offline snapshot status could not be loaded:", error);
        });
    };

    window.addEventListener("beforeinstallprompt", handleInstallPrompt);
    window.addEventListener("appinstalled", handleInstalled);
    window.addEventListener(
      "hirad-offline-network-unavailable",
      handleNetworkUnavailable
    );
    window.addEventListener(
      "hirad-offline-network-restored",
      handleNetworkRestored
    );
    window.addEventListener("hirad-offline-storage-error", handleStorageError);
    window.addEventListener("hirad-offline-storage-ready", handleStorageReady);
    window.addEventListener("hirad-offline-snapshot-updated", refreshSnapshotStatus);
    window.addEventListener("hirad-offline-storage-ready", refreshSnapshotStatus);
    window.addEventListener("hirad-offline-workspace-unlocked", refreshSnapshotStatus);
    window.addEventListener("hirad-offline-workspace-locked", refreshSnapshotStatus);
    window.addEventListener("hirad-offline-outbox-updated", refreshSnapshotStatus);
    window.addEventListener("hirad-offline-sync-succeeded", refreshSnapshotStatus);
    refreshSnapshotStatus();

    const refreshStorageStatus = () => {
      if (!("storage" in navigator) || !navigator.storage) {
        setPersistentStorage("unsupported");
        return;
      }
      void Promise.all([
        navigator.storage.persisted?.() ?? Promise.resolve(false),
        navigator.storage.estimate?.() ??
          Promise.resolve({ usage: undefined, quota: undefined }),
      ])
        .then(([persisted, estimate]) => {
          if (!active) return;
          setPersistentStorage(
            persisted
              ? "persistent"
              : "persist" in navigator.storage
                ? "supported"
                : "unsupported",
          );
          setStorageEstimate({
            usage:
              typeof estimate.usage === "number" ? estimate.usage : null,
            quota:
              typeof estimate.quota === "number" ? estimate.quota : null,
          });
        })
        .catch((error: unknown) => {
          console.warn("Browser storage status could not be read:", error);
          if (active) setPersistentStorage("unsupported");
        });
    };
    refreshStorageStatus();
    document.addEventListener("visibilitychange", refreshStorageStatus);

    if (process.env.NODE_ENV === "production" && "serviceWorker" in navigator) {
      navigator.serviceWorker
        .register("/sw.js", { scope: "/", updateViaCache: "none" })
        .then((serviceWorkerRegistration) => {
          setRegistration(serviceWorkerRegistration);
          setUpdateReady(Boolean(serviceWorkerRegistration.waiting));
          if (navigator.onLine) {
            void serviceWorkerRegistration.update().catch((error: unknown) => {
              console.error("Service worker update check failed:", error);
            });
            void navigator.serviceWorker.ready.then((readyRegistration) => {
              readyRegistration.active?.postMessage({
                type: "CACHE_OFFLINE_SHELL",
              });
            }).catch((error: unknown) => {
              console.error("Offline workspace shell setup failed:", error);
            });
          }

          serviceWorkerRegistration.addEventListener("updatefound", () => {
            const installing = serviceWorkerRegistration.installing;
            installing?.addEventListener("statechange", () => {
              if (
                installing.state === "installed" &&
                navigator.serviceWorker.controller
              ) {
                setUpdateReady(true);
              }
            });
          });
        })
        .catch((error: unknown) => {
          console.error("Service worker registration failed:", error);
        });
    }

    return () => {
      active = false;
      window.removeEventListener("beforeinstallprompt", handleInstallPrompt);
      window.removeEventListener("appinstalled", handleInstalled);
      window.removeEventListener(
        "hirad-offline-network-unavailable",
        handleNetworkUnavailable
      );
      window.removeEventListener(
        "hirad-offline-network-restored",
        handleNetworkRestored
      );
      window.removeEventListener("hirad-offline-storage-error", handleStorageError);
      window.removeEventListener("hirad-offline-storage-ready", handleStorageReady);
      window.removeEventListener("hirad-offline-snapshot-updated", refreshSnapshotStatus);
      window.removeEventListener("hirad-offline-storage-ready", refreshSnapshotStatus);
      window.removeEventListener("hirad-offline-workspace-unlocked", refreshSnapshotStatus);
      window.removeEventListener("hirad-offline-workspace-locked", refreshSnapshotStatus);
      window.removeEventListener("hirad-offline-outbox-updated", refreshSnapshotStatus);
      window.removeEventListener("hirad-offline-sync-succeeded", refreshSnapshotStatus);
      document.removeEventListener("visibilitychange", refreshStorageStatus);
    };
  }, []);

  async function installApp() {
    if (!installPrompt) return;
    await installPrompt.prompt();
    const choice = await installPrompt.userChoice;
    if (choice.outcome === "accepted") setInstallPrompt(null);
  }

  function applyUpdate() {
    if (!registration?.waiting) return;

    const reloadAfterUpdate = () => window.location.reload();
    navigator.serviceWorker.addEventListener("controllerchange", reloadAfterUpdate, {
      once: true,
    });
    registration.waiting.postMessage({ type: "SKIP_WAITING" });
  }

  async function requestPersistentStorage() {
    if (
      requestingPersistentStorage ||
      persistentStorageRequested.current ||
      !("storage" in navigator) ||
      !("persist" in navigator.storage)
    ) {
      return;
    }
    persistentStorageRequested.current = true;
    setRequestingPersistentStorage(true);
    try {
      const persisted = await navigator.storage.persist();
      setPersistentStorage(persisted ? "persistent" : "denied");
      if (persisted) {
        window.dispatchEvent(new Event("hirad-offline-storage-ready"));
      } else {
        console.warn("Persistent browser storage was not granted by browser policy.");
      }
    } catch (error: unknown) {
      console.warn("Persistent browser storage request failed:", error);
      setPersistentStorage("denied");
    } finally {
      setRequestingPersistentStorage(false);
    }
  }

  function formatStorageBytes(bytes: number | null) {
    if (bytes === null) return "نامشخص";
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} کیلوبایت`;
    if (bytes < 1024 * 1024 * 1024) {
      return `${(bytes / 1024 / 1024).toFixed(1)} مگابایت`;
    }
    return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} گیگابایت`;
  }

  return (
    <div className="flex min-h-8 items-center justify-between gap-2 border-b border-[#222d38] bg-[#0b0f14] px-4 py-1 text-[11px] text-slate-400">
      <span className="inline-flex items-center gap-1.5" role="status">
        {online && !networkUnavailable ? (
          <>
            <Wifi aria-hidden="true" className="size-3 text-emerald-400" />
            آنلاین
          </>
        ) : (
          <>
            <WifiOff aria-hidden="true" className="size-3 text-amber-400" />
            آفلاین
          </>
        )}
      </span>
      <span className="flex items-center gap-2">
        {snapshotStatus && (
          <span
            role="status"
            title={[
              snapshotError ? `خطا: ${snapshotError}` : null,
              lastSnapshotAt
                ? `آخرین دریافت کامل: ${new Date(lastSnapshotAt).toLocaleString("fa-IR")}`
                : null,
              lastSuccessfulSyncAt
                ? `آخرین همگام‌سازی موفق: ${new Date(lastSuccessfulSyncAt).toLocaleString("fa-IR")}`
                : null,
            ].filter(Boolean).join("\n")}
            className="hidden text-slate-400 sm:inline"
          >
            اطلاعات آفلاین:{" "}
            {snapshotStatus === "complete"
              ? "آماده"
              : snapshotStatus === "pending"
                ? "در حال دریافت"
                : snapshotStatus === "error"
                  ? "دریافت ناموفق"
                  : "آماده‌سازی نشده"}
          </span>
        )}
        {outboxStatus && (
          <span role="status" className="hidden text-slate-400 sm:inline">
            در انتظار همگام‌سازی: {outboxStatus.pending}
            {outboxStatus.errors > 0 && (
              <span className="mr-2 text-amber-400" title={outboxStatus.lastError ?? undefined}>
                خطا: {outboxStatus.errors}
              </span>
            )}
          </span>
        )}
        {storageError && (
          <span role="status" className="text-amber-400">
            ذخیرهٔ آفلاین ناموفق بود
          </span>
        )}
        {persistentStorage === "persistent" ? (
          <span
            role="status"
            title={`حافظه استفاده‌شده: ${formatStorageBytes(storageEstimate.usage)} از ${formatStorageBytes(storageEstimate.quota)}`}
            className="hidden items-center gap-1 text-emerald-400 sm:inline-flex"
          >
            <HardDrive aria-hidden="true" className="size-3" />
            ذخیره پایدار
          </span>
        ) : persistentStorage === "denied" ? (
          <span
            role="status"
            title="مرورگر مجوز ذخیره پایدار را نداد؛ داده‌های فعلی و صف آفلاین همچنان در حافظه معمول نگهداری می‌شوند."
            className="hidden items-center gap-1 text-amber-400 sm:inline-flex"
          >
            <HardDrive aria-hidden="true" className="size-3" />
            مجوز پایدار رد شد
          </span>
        ) : persistentStorage === "unsupported" ? (
          <span role="status" className="hidden text-slate-500 sm:inline">
            ذخیره پایدار پشتیبانی نمی‌شود
          </span>
        ) : persistentStorage === "supported" ? (
          <button
            type="button"
            onClick={() => void requestPersistentStorage()}
            disabled={requestingPersistentStorage || persistentStorageRequested.current}
            title={`استفاده‌شده: ${formatStorageBytes(storageEstimate.usage)} از ${formatStorageBytes(storageEstimate.quota)}. درخواست فقط با اقدام کاربر و فقط یک بار ارسال می‌شود.`}
            className="inline-flex items-center gap-1 rounded px-2 py-1 text-amber-300 transition hover:bg-[#18222d] disabled:cursor-not-allowed disabled:opacity-60"
          >
            <HardDrive aria-hidden="true" className="size-3" />
            {requestingPersistentStorage ? "در حال درخواست..." : "محافظت از داده آفلاین"}
          </button>
        ) : null}
        {installPrompt && (
          <button
            type="button"
            onClick={installApp}
            className="inline-flex items-center gap-1 rounded px-2 py-1 text-emerald-300 transition hover:bg-[#18222d]"
          >
            <Download aria-hidden="true" className="size-3" />
            نصب برنامه
          </button>
        )}
        {updateReady && (
          <button
            type="button"
            onClick={applyUpdate}
            className="inline-flex items-center gap-1 rounded px-2 py-1 text-emerald-300 transition hover:bg-[#18222d]"
          >
            <RefreshCw aria-hidden="true" className="size-3" />
            دریافت نسخه جدید
          </button>
        )}
      </span>
    </div>
  );
}
