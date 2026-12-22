"use client";

import { useEffect, useState, type FormEvent } from "react";
import DashboardClient from "@/app/dashboard-client";
import {
  bootstrapOfflineWorkspace,
  configureOfflineWorkspace,
  getActiveOfflineWorkspace,
  getOfflineOutboxOperations,
  getOfflineWorkspaceOpenBlockReason,
  isOfflineWorkspaceUnlocked,
  loadOfflineAuthorization,
  verifyOfflineUnlockCredential,
  getOfflineAccountKey,
  type OfflineWorkspace,
  type OfflineAuthorizationSnapshot,
} from "@/lib/offline-storage";

export default function OfflineWorkspaceClient() {
  const [savedWorkspace, setSavedWorkspace] = useState<OfflineWorkspace | null>(null);
  const [workspace, setWorkspace] = useState<OfflineWorkspace | null>(null);
  const [authorization, setAuthorization] =
    useState<OfflineAuthorizationSnapshot | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [password, setPassword] = useState("");
  const [unlocking, setUnlocking] = useState(false);
  const [bootstrapResult, setBootstrapResult] = useState("");

  useEffect(() => {
    let active = true;
    void getActiveOfflineWorkspace()
      .then((savedWorkspace) => {
        if (!active) return;
        setSavedWorkspace(savedWorkspace);
      })
      .catch((loadError: unknown) => {
        console.error("Offline workspace load failed:", loadError);
        if (active) setError("خواندن فضای ذخیره‌شدهٔ حساب ممکن نیست.");
      })
      .finally(() => {
        if (active) setLoaded(true);
      });

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const handleLock = (event: Event) => {
      const account = (event as CustomEvent<{ account?: string }>).detail?.account;
      if (account && account === savedWorkspace?.accountKey) {
        setWorkspace(null);
        setAuthorization(null);
        setPassword("");
      }
    };
    window.addEventListener("hirad-offline-workspace-locked", handleLock);
    return () =>
      window.removeEventListener("hirad-offline-workspace-locked", handleLock);
  }, [savedWorkspace?.accountKey]);

  async function unlockWorkspace(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!savedWorkspace || unlocking) return;
    setUnlocking(true);
    setError("");
    const account = getOfflineAccountKey(
      savedWorkspace.userId,
      savedWorkspace.businessId,
    );
    try {
      const verified = await verifyOfflineUnlockCredential(
        savedWorkspace.userId,
        savedWorkspace.businessId,
        password
      );
      if (!verified) {
        setError("رمز عبور نادرست است یا قفل محلی برای این حساب تنظیم نشده است.");
        return;
      }
      configureOfflineWorkspace({
        userId: savedWorkspace.userId,
        businessId: savedWorkspace.businessId,
        businessName: savedWorkspace.businessName,
      });
      const authorization = await loadOfflineAuthorization(account);
      const openBlockReason = getOfflineWorkspaceOpenBlockReason(
        account,
        authorization,
      );
      if (openBlockReason) {
        console.info("[offline-workspace-diagnostic]", {
          event: "workspace-open-rejected",
          accountIdentityAvailable: Boolean(savedWorkspace.userId && savedWorkspace.businessId),
          workspaceUnlocked: isOfflineWorkspaceUnlocked(account),
          authorizationValid: openBlockReason !== "authorization-invalid",
          reason: openBlockReason,
        });
        setError(
          openBlockReason === "authorization-invalid"
            ? "مجوز آفلاین معتبر نیست؛ برای دسترسی امن، فضای کاری را دوباره آنلاین آماده کنید."
            : "فضای آفلاین هنگام بازشدن قفل شد؛ رمز عبور را دوباره وارد کنید.",
        );
        return;
      }
      console.info("[offline-workspace-diagnostic]", {
        event: "workspace-opened",
        accountIdentityAvailable: Boolean(savedWorkspace.userId && savedWorkspace.businessId),
        workspaceUnlocked: isOfflineWorkspaceUnlocked(account),
        authorizationValid: true,
        reason: "unlock-and-authorization-succeeded",
      });
      setAuthorization(authorization);
      setWorkspace(savedWorkspace);
      setPassword("");
    } catch (unlockError) {
      console.info("[offline-workspace-diagnostic]", {
        event: "workspace-unlock-failed",
        accountIdentityAvailable: Boolean(savedWorkspace.userId && savedWorkspace.businessId),
        workspaceUnlocked: isOfflineWorkspaceUnlocked(account),
        authorizationValid: false,
        reason: "unlock-operation-threw",
      });
      console.error("Offline workspace unlock failed:", unlockError);
      setError("بازکردن امن فضای آفلاین ناموفق بود.");
    } finally {
      setUnlocking(false);
    }
  }

  async function bootstrapOfflineDataOnly() {
    if (!savedWorkspace || unlocking) return;
    if (!password) {
      setError("رمز عبور حساب را وارد کنید.");
      return;
    }
    if (!navigator.onLine) {
      setError("برای دریافت اطلاعات آفلاین، ابتدا اتصال اینترنت را برقرار کنید.");
      return;
    }
    setUnlocking(true);
    setError("");
    setBootstrapResult("");
    const account = getOfflineAccountKey(
      savedWorkspace.userId,
      savedWorkspace.businessId,
    );
    try {
      const verified = await verifyOfflineUnlockCredential(
        savedWorkspace.userId,
        savedWorkspace.businessId,
        password,
      );
      if (!verified) {
        setError("رمز عبور نادرست است یا قفل محلی برای این حساب تنظیم نشده است.");
        return;
      }
      configureOfflineWorkspace({
        userId: savedWorkspace.userId,
        businessId: savedWorkspace.businessId,
        businessName: savedWorkspace.businessName,
      });
      const authorization = await loadOfflineAuthorization(account);
      const openBlockReason = getOfflineWorkspaceOpenBlockReason(
        account,
        authorization,
      );
      if (openBlockReason) {
        setError(
          openBlockReason === "authorization-invalid"
            ? "مجوز آفلاین معتبر نیست؛ فضای کاری را دوباره آنلاین آماده کنید."
            : "فضای آفلاین هنگام آماده‌سازی قفل شد؛ رمز عبور را دوباره وارد کنید.",
        );
        return;
      }

      const outbox = await getOfflineOutboxOperations(account);
      const pendingCount = outbox.filter(
        (operation) => operation.status === "pending" || operation.status === "syncing",
      ).length;
      const failedCount = outbox.filter(
        (operation) => operation.status === "failed",
      ).length;
      setBootstrapResult(
        `صف آفلاین (فقط خواندن): ${pendingCount} در انتظار، ${failedCount} ناموفق؛ هیچ عملیاتی ارسال نمی‌شود.`,
      );
      const previous = await getActiveOfflineWorkspace();
      if (previous?.accountKey !== account) {
        throw new Error("Offline workspace account changed before bootstrap.");
      }

      await bootstrapOfflineWorkspace(account);
      const active = await getActiveOfflineWorkspace();
      if (
        active?.accountKey !== account ||
        active.snapshotStatus !== "complete" ||
        !active.ledgerSnapshotGeneration ||
        active.ledgerSnapshotGeneration === previous.ledgerSnapshotGeneration
      ) {
        throw new Error("A fresh complete offline generation was not published.");
      }
      setBootstrapResult(
        `دریافت کامل شد؛ نسل جدید فعال است. صف آفلاین بررسی شد و همگام‌سازی نشد (${pendingCount} در انتظار، ${failedCount} ناموفق).`,
      );
      setPassword("");
    } catch {
      setError("دریافت اطلاعات آفلاین کامل نشد؛ نسل فعال قبلی حفظ شده است.");
    } finally {
      setUnlocking(false);
    }
  }

  if (!loaded) {
    return (
      <main className="min-h-screen bg-[#0b0f14] p-8 text-center text-sm text-slate-400">
        در حال بازیابی فضای کاری ذخیره‌شده...
      </main>
    );
  }

  if (!workspace || !authorization) {
    return (
      <main className="min-h-screen bg-[#0b0f14] px-4 py-12 text-slate-100">
        <section className="mx-auto max-w-lg rounded-2xl border border-[#222d38] bg-[#111820] p-6">
          <h1 className="text-lg font-bold">
            {savedWorkspace ? "بازکردن فضای آفلاین" : "فضای آفلاین آماده نیست"}
          </h1>
          <p className="mt-3 text-sm leading-7 text-slate-400">
            {savedWorkspace
              ? "برای مشاهده اطلاعات ذخیره‌شده، رمز عبور حساب را دوباره وارد کنید."
              : "برای آماده‌سازی فضای آفلاین، آنلاین وارد حساب شوید و دریافت اطلاعات اولیه را کامل کنید."}
          </p>
          {savedWorkspace && (
            <form onSubmit={unlockWorkspace} className="mt-5 space-y-3">
              <label className="block text-sm text-slate-300" htmlFor="offline-unlock-password">
                رمز عبور حساب
              </label>
              <input
                id="offline-unlock-password"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                className="w-full rounded-xl border border-[#293642] bg-[#0b0f14] px-4 py-3 text-sm text-white outline-none focus:border-green-500"
              />
              <button
                type="submit"
                disabled={unlocking}
                className="w-full rounded-xl bg-green-500 px-4 py-3 text-sm font-bold text-black disabled:opacity-60"
              >
                {unlocking ? "در حال بررسی..." : "بازکردن فضای آفلاین"}
              </button>
              <button
                type="button"
                onClick={() => void bootstrapOfflineDataOnly()}
                disabled={unlocking}
                className="w-full rounded-xl border border-[#293642] px-4 py-3 text-sm font-bold text-slate-200 disabled:opacity-60"
              >
                {unlocking
                  ? "در حال دریافت اطلاعات..."
                  : "دریافت آفلاین فقط (بدون همگام‌سازی صف)"}
              </button>
            </form>
          )}
          {bootstrapResult && (
            <p role="status" className="mt-4 text-sm text-slate-300">
              {bootstrapResult}
            </p>
          )}
          {error && (
            <p role="alert" className="mt-4 text-sm text-red-300">
              {error}
            </p>
          )}
        </section>
      </main>
    );
  }

  return (
    <DashboardClient
      user={{
        id: authorization.userId,
        username: authorization.username,
        fullName: authorization.fullName,
        phone: null,
        phone2: null,
        role: authorization.role,
        mustChangePassword: false,
        business: {
          id: workspace.businessId,
          name: workspace.businessName,
        },
      }}
      initialView="dashboard"
      offlineWorkspace
    />
  );
}
