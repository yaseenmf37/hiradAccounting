"use client";

import {
  buildOfflineLedgerResponse,
  buildOfflineContactInvoicesResponse,
  validateOfflineLedgerPageChain,
  validateOfflineContactInvoicePageChain,
} from "@/lib/offline-ledger";

const DATABASE_NAME = "hirad-offline";
const DATABASE_VERSION = 5;
const RESPONSE_STORE = "responses";
const WORKSPACE_STORE = "workspaces";
const KEY_STORE = "encryptionKeys";
const OUTBOX_STORE = "outbox";
const CREDENTIAL_STORE = "offlineCredentials";
const ACTIVE_WORKSPACE_KEY = "active";
const MAX_RESPONSE_BYTES = 2_000_000;
const BOOTSTRAP_REQUEST_TIMEOUT_MS = 60_000;
const OFFLINE_CREDENTIAL_ITERATIONS = 310_000;
const OFFLINE_KEY_FORMAT_VERSION = 2;
const OFFLINE_CREDENTIAL_FORMAT_VERSION = 2;

type OfflineStorageFailureDetail = {
  accountKey?: string;
  operation?: string;
  url?: string;
  error: unknown;
};

function describeStorageError(error: unknown, seen = new Set<unknown>()): {
  name: string;
  message: string;
  cause?: ReturnType<typeof describeStorageError>;
} {
  if (error instanceof Error) {
    if (seen.has(error)) {
      return { name: error.name, message: error.message, cause: { name: "Error", message: "Circular cause" } };
    }
    seen.add(error);
    const cause = "cause" in error ? error.cause : undefined;
    return {
      name: error.name,
      message: error.message,
      ...(cause === undefined ? {} : { cause: describeStorageError(cause, seen) }),
    };
  }
  if (error && typeof error === "object") {
    if (seen.has(error)) {
      return { name: "UnknownError", message: "Circular error cause" };
    }
    seen.add(error);
    const value = error as { name?: unknown; message?: unknown; cause?: unknown };
    let message = typeof value.message === "string" ? value.message : "";
    if (!message) {
      try {
        message = JSON.stringify(error) ?? Object.prototype.toString.call(error);
      } catch {
        message = Object.prototype.toString.call(error);
      }
    }
    return {
      name: typeof value.name === "string" ? value.name : "UnknownError",
      message,
      ...(value.cause === undefined
        ? {}
        : { cause: describeStorageError(value.cause, seen) }),
    };
  }
  return { name: "UnknownError", message: String(error) };
}

function reportOfflineStorageError(
  error: unknown,
  context: Omit<OfflineStorageFailureDetail, "error"> = {},
) {
  const details = describeStorageError(error);
  console.error(
    `Offline storage failed during ${context.operation ?? "unknown operation"}${context.url ? ` for ${context.url}` : ""}: ${details.name}: ${details.message}`,
    { ...context, error: details },
  );
  const event = new Event("hirad-offline-storage-error");
  Object.defineProperty(event, "detail", {
    value: { ...context, error } satisfies OfflineStorageFailureDetail,
  });
  window.dispatchEvent(event);
}

export type CachedApiResponse = {
  key: string;
  accountKey: string;
  url: string;
  iv: ArrayBuffer;
  ciphertext: ArrayBuffer;
  savedAt: string;
  snapshotGeneration?: string;
};

export type DecryptedCachedApiResponse = CachedApiResponse & {
  payload: unknown;
};

export type OfflineWorkspace = {
  accountKey: string;
  userId: string;
  businessId: string;
  businessName: string;
  lastOnlineAt: string;
  snapshotStatus?: "pending" | "complete" | "error";
  lastSnapshotAt?: string | null;
  lastSnapshotError?: string | null;
  lastSuccessfulSyncAt?: string | null;
  ledgerSnapshotGeneration?: string | null;
  ledgerSnapshotTimestamp?: string | null;
  ledgerSnapshotFormatVersion?: number;
  ledgerSnapshotCandidateGeneration?: string | null;
  authorization?: OfflineAuthorizationSnapshot;
};

export type OfflineAuthorizationSnapshot = {
  version: 1;
  capturedAt: string;
  userId: string;
  username: string;
  fullName: string;
  role: "SUPER_ADMIN" | "BUSINESS_OWNER";
  isActive: boolean;
  businessId: string | null;
  businessName: string | null;
  businessActive: boolean;
  permissions: {
    viewAccounting: boolean;
    createOfflineRecords: boolean;
    editFinancialRecords: boolean;
    cancelFinancialRecords: boolean;
    adjustInventory: boolean;
    processReturns: boolean;
    clearChecks: boolean;
  };
};

export type OfflineOutboxOperation = {
  operationId: string;
  accountKey: string;
  entityType: string;
  entityId: string;
  dependsOnOperationIds?: string[];
  idempotencyKey: string;
  iv: ArrayBuffer;
  ciphertext: ArrayBuffer;
  status: "pending" | "syncing" | "failed" | "synced";
  attempts: number;
  nextAttemptAt: string;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  serverId: string | null;
  serverNumber: string | null;
};

export type DecryptedOfflineOutboxOperation = OfflineOutboxOperation & {
  payload: unknown;
};

type LegacyKeyRecord = {
  accountKey: string;
  key: CryptoKey;
  formatVersion?: undefined;
};

type WrappedKeyRecord = {
  accountKey: string;
  keyId: string;
  formatVersion: number;
  wrappingAlgorithm: "PBKDF2-AES-KW";
  salt: ArrayBuffer;
  iterations: number;
  wrappedKey: ArrayBuffer;
};

type OfflineCredentialRecord = {
  accountKey: string;
  formatVersion: number;
  salt: ArrayBuffer;
  verifier: ArrayBuffer;
  iterations: number;
  updatedAt: string;
};

let databasePromise: Promise<IDBDatabase> | null = null;
let configuredAccountKey: string | null = null;
let originalFetch: typeof window.fetch | null = null;
const encryptionKeys = new Map<string, Promise<CryptoKey>>();
const encryptionKeyIds = new Map<string, string>();
const unlockedAccounts = new Set<string>();
const offlineAuthorizations = new Map<string, OfflineAuthorizationSnapshot>();
const workspaceBootstrapRuns = new Map<string, Promise<void>>();
const responseStorageFailures = new WeakMap<Response, {
  url: string;
  error: unknown;
}>();
const lockChannel =
  typeof window === "undefined" || !("BroadcastChannel" in window)
    ? null
    : new BroadcastChannel("hirad-offline-workspace-lock");

lockChannel?.addEventListener("message", (event: MessageEvent<{ account?: unknown }>) => {
  if (typeof event.data?.account !== "string") return;
  lockOfflineAccountInMemory(event.data.account);
});

function openDatabase() {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("مرورگر از ذخیره‌سازی محلی پشتیبانی نمی‌کند."));
  }
  if (databasePromise) return databasePromise;

  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);

    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(RESPONSE_STORE)) {
        const responses = database.createObjectStore(RESPONSE_STORE, {
          keyPath: "key",
        });
        responses.createIndex("accountKey", "accountKey", { unique: false });
      }
      if (!database.objectStoreNames.contains(WORKSPACE_STORE)) {
        database.createObjectStore(WORKSPACE_STORE, { keyPath: "key" });
      }
      if (!database.objectStoreNames.contains(KEY_STORE)) {
        database.createObjectStore(KEY_STORE, { keyPath: "accountKey" });
      }
      if (!database.objectStoreNames.contains(OUTBOX_STORE)) {
        const outbox = database.createObjectStore(OUTBOX_STORE, {
          keyPath: "operationId",
        });
        outbox.createIndex("accountKey", "accountKey", { unique: false });
        outbox.createIndex("accountEntityId", ["accountKey", "entityId"], {
          unique: false,
        });
      }
      if (!database.objectStoreNames.contains(CREDENTIAL_STORE)) {
        database.createObjectStore(CREDENTIAL_STORE, { keyPath: "accountKey" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      databasePromise = null;
      reject(request.error ?? new Error("باز کردن حافظه محلی ناموفق بود."));
    };
    request.onblocked = () => {
      databasePromise = null;
      reject(new Error("به‌روزرسانی حافظه محلی مسدود شده است."));
    };
  });

  return databasePromise;
}

function requestResult<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("خواندن حافظه محلی ناموفق بود."));
  });
}

function accountKey(userId: string, businessId: string) {
  return `${userId}:${businessId}`;
}

function randomBuffer(byteLength: number) {
  const buffer = new ArrayBuffer(byteLength);
  crypto.getRandomValues(new Uint8Array(buffer));
  return buffer;
}

async function derivePasswordKey(password: string, salt: ArrayBuffer) {
  const passwordKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveKey", "deriveBits"]
  );
  return {
    passwordKey,
    wrappingKey: await crypto.subtle.deriveKey(
      {
        name: "PBKDF2",
        hash: "SHA-256",
        salt: new Uint8Array(salt),
        iterations: OFFLINE_CREDENTIAL_ITERATIONS,
      },
      passwordKey,
      { name: "AES-KW", length: 256 },
      false,
      ["wrapKey", "unwrapKey"]
    ),
  };
}

async function createCredentialRecord(
  account: string,
  password: string
): Promise<OfflineCredentialRecord> {
  const salt = randomBuffer(16);
  const { passwordKey } = await derivePasswordKey(password, salt);
  const verifier = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: new Uint8Array(salt),
      iterations: OFFLINE_CREDENTIAL_ITERATIONS,
    },
    passwordKey,
    256
  );
  return {
    accountKey: account,
    formatVersion: OFFLINE_CREDENTIAL_FORMAT_VERSION,
    salt,
    verifier,
    iterations: OFFLINE_CREDENTIAL_ITERATIONS,
    updatedAt: new Date().toISOString(),
  };
}

function isValidCredentialRecord(
  record: Partial<OfflineCredentialRecord> | undefined
): record is OfflineCredentialRecord {
  return !!record &&
    (record.formatVersion === undefined ||
      record.formatVersion === OFFLINE_CREDENTIAL_FORMAT_VERSION) &&
    record.iterations === OFFLINE_CREDENTIAL_ITERATIONS &&
    record.salt instanceof ArrayBuffer &&
    record.salt.byteLength === 16 &&
    record.verifier instanceof ArrayBuffer &&
    record.verifier.byteLength === 32;
}

async function verifyCredentialRecord(
  password: string,
  credential: OfflineCredentialRecord
) {
  const { passwordKey } = await derivePasswordKey(password, credential.salt);
  const verifier = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: new Uint8Array(credential.salt),
      iterations: credential.iterations,
    },
    passwordKey,
    256
  );
  return equalBytes(
    new Uint8Array(verifier),
    new Uint8Array(credential.verifier)
  );
}

async function wrapDataKey(account: string, password: string, key: CryptoKey) {
  const salt = randomBuffer(16);
  const { wrappingKey } = await derivePasswordKey(password, salt);
  const wrappedKey = await crypto.subtle.wrapKey(
    "raw",
    key,
    wrappingKey,
    "AES-KW"
  );
  return {
    accountKey: account,
    keyId: crypto.randomUUID(),
    formatVersion: OFFLINE_KEY_FORMAT_VERSION,
    wrappingAlgorithm: "PBKDF2-AES-KW" as const,
    salt,
    iterations: OFFLINE_CREDENTIAL_ITERATIONS,
    wrappedKey,
  } satisfies WrappedKeyRecord;
}

function isWrappedKeyRecord(
  record: LegacyKeyRecord | WrappedKeyRecord | undefined
): record is WrappedKeyRecord {
  return !!record &&
    "formatVersion" in record &&
    record.formatVersion === OFFLINE_KEY_FORMAT_VERSION &&
    typeof record.keyId === "string" &&
    record.keyId.length > 0 &&
    record.wrappingAlgorithm === "PBKDF2-AES-KW" &&
    record.iterations === OFFLINE_CREDENTIAL_ITERATIONS &&
    record.salt instanceof ArrayBuffer &&
    record.salt.byteLength === 16 &&
    record.wrappedKey instanceof ArrayBuffer &&
    record.wrappedKey.byteLength === 40;
}

async function unwrapDataKey(
  record: WrappedKeyRecord,
  password: string,
  extractable = false
) {
  const { wrappingKey } = await derivePasswordKey(password, record.salt);
  return crypto.subtle.unwrapKey(
    "raw",
    record.wrappedKey,
    wrappingKey,
    "AES-KW",
    { name: "AES-GCM", length: 256 },
    extractable,
    ["encrypt", "decrypt"]
  );
}

function equalBytes(left: Uint8Array, right: Uint8Array) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left[index] ^ right[index];
  }
  return difference === 0;
}

export async function setOfflineUnlockCredential(
  userId: string,
  businessId: string,
  password: string
) {
  if (!password) throw new Error("رمز عبور برای قفل فضای آفلاین معتبر نیست.");
  const account = accountKey(userId, businessId);
  const database = await openDatabase();
  const { keyRecord } = await getAccountKeyAndCredential(
    database,
    account
  );

  if (isWrappedKeyRecord(keyRecord)) {
    try {
      const key = await unwrapDataKey(keyRecord, password);
      const credential = await createCredentialRecord(account, password);
      await commitCredentialOnly(database, account, credential);
      encryptionKeys.set(account, Promise.resolve(key));
      encryptionKeyIds.set(account, keyRecord.keyId);
      unlockedAccounts.add(account);
      notifyOfflineWorkspaceUnlocked(account);
      return true;
    } catch (error) {
      if (error instanceof DOMException && error.name === "OperationError") {
        return false;
      }
      throw error;
    }
  }

  if (keyRecord && !("key" in keyRecord)) {
    throw new Error("قالب کلید آفلاین پشتیبانی نمی‌شود؛ داده‌ها حفظ شده‌اند.");
  }

  const records = await getAccountEncryptedRecords(database, account);
  const legacyKey = keyRecord?.key;
  if (!legacyKey && (records.responses.length || records.outbox.length)) {
    throw new Error("کلید داده‌های آفلاین پیدا نشد؛ برای جلوگیری از حذف داده‌ها تنظیم متوقف شد.");
  }
  const key = await migrateAccountEncryption(
    database,
    account,
    password,
    legacyKey,
    records,
    keyRecord ? "legacy" : undefined
  );
  encryptionKeys.set(account, Promise.resolve(key));
  encryptionKeyIds.set(account, await getWrappedKeyId(database, account));
  unlockedAccounts.add(account);
  notifyOfflineWorkspaceUnlocked(account);
  return true;
}

export async function verifyOfflineUnlockCredential(
  userId: string,
  businessId: string,
  password: string
) {
  const accountIdentityAvailable = Boolean(userId && businessId);
  const account = accountKey(userId, businessId);
  logOfflineWorkspaceDiagnostic("unlock-attempt", {
    accountIdentityAvailable,
    workspaceUnlockedBeforeAttempt: isOfflineWorkspaceUnlocked(account),
  });
  const database = await openDatabase();
  const { keyRecord, credentialRecord } = await getAccountKeyAndCredential(
    database,
    account
  );
  if (!isValidCredentialRecord(credentialRecord)) {
    logOfflineWorkspaceDiagnostic("unlock-rejected", {
      accountIdentityAvailable,
      workspaceUnlocked: isOfflineWorkspaceUnlocked(account),
      reason: "credential-record-invalid",
    });
    return false;
  }

  let valid: boolean;
  try {
    valid = await verifyCredentialRecord(password, credentialRecord);
  } catch {
    logOfflineWorkspaceDiagnostic("unlock-rejected", {
      accountIdentityAvailable,
      workspaceUnlocked: isOfflineWorkspaceUnlocked(account),
      reason: "credential-verification-error",
    });
    return false;
  }
  if (!valid) {
    logOfflineWorkspaceDiagnostic("unlock-rejected", {
      accountIdentityAvailable,
      workspaceUnlocked: isOfflineWorkspaceUnlocked(account),
      reason: "credential-mismatch",
    });
    return false;
  }

  if (isWrappedKeyRecord(keyRecord)) {
    try {
      const key = await unwrapDataKey(keyRecord, password);
      encryptionKeys.set(account, Promise.resolve(key));
      encryptionKeyIds.set(account, keyRecord.keyId);
      unlockedAccounts.add(account);
      notifyOfflineWorkspaceUnlocked(account);
      return true;
    } catch (error) {
      if (error instanceof DOMException && error.name === "OperationError") {
        logOfflineWorkspaceDiagnostic("unlock-rejected", {
          accountIdentityAvailable,
          workspaceUnlocked: isOfflineWorkspaceUnlocked(account),
          reason: "data-key-unwrapping-failed",
        });
        return false;
      }
      throw error;
    }
  }

  if (!keyRecord || !("key" in keyRecord)) {
    logOfflineWorkspaceDiagnostic("unlock-rejected", {
      accountIdentityAvailable,
      workspaceUnlocked: isOfflineWorkspaceUnlocked(account),
      reason: "key-record-missing",
    });
    return false;
  }
  const records = await getAccountEncryptedRecords(database, account);
  const key = await migrateAccountEncryption(
    database,
    account,
    password,
    keyRecord.key,
    records,
    "legacy"
  );
  encryptionKeys.set(account, Promise.resolve(key));
  encryptionKeyIds.set(account, await getWrappedKeyId(database, account));
  unlockedAccounts.add(account);
  notifyOfflineWorkspaceUnlocked(account);
  return true;
}

export async function changeOfflineUnlockCredential(
  userId: string,
  businessId: string,
  currentPassword: string,
  newPassword: string
) {
  if (!newPassword) throw new Error("رمز عبور جدید معتبر نیست.");
  const account = accountKey(userId, businessId);
  const database = await openDatabase();
  const { keyRecord, credentialRecord } = await getAccountKeyAndCredential(
    database,
    account
  );

  if (!keyRecord) {
    const records = await getAccountEncryptedRecords(database, account);
    if (records.responses.length || records.outbox.length) {
      throw new Error("کلید داده‌های آفلاین پیدا نشد؛ داده‌ها حفظ شده‌اند.");
    }
    return setOfflineUnlockCredential(userId, businessId, newPassword);
  }

  if (!isValidCredentialRecord(credentialRecord) ||
      !(await verifyCredentialRecord(currentPassword, credentialRecord))) {
    throw new Error("رمز فعلی فضای آفلاین معتبر نیست؛ داده‌ها بدون تغییر حفظ شده‌اند.");
  }

  if (isWrappedKeyRecord(keyRecord)) {
    const extractableKey = await unwrapDataKey(keyRecord, currentPassword, true);
    const newKeyRecord = await wrapDataKey(account, newPassword, extractableKey);
    const newCredential = await createCredentialRecord(account, newPassword);
    const key = await unwrapDataKey(newKeyRecord, newPassword);
    await commitKeyAndCredential(
      database,
      account,
      keyRecord.keyId,
      newKeyRecord,
      newCredential
    );
    encryptionKeys.set(account, Promise.resolve(key));
    encryptionKeyIds.set(account, newKeyRecord.keyId);
    unlockedAccounts.add(account);
    notifyOfflineWorkspaceUnlocked(account);
    lockChannel?.postMessage({ account });
    return true;
  }

  if (!("key" in keyRecord)) {
    throw new Error("قالب کلید آفلاین پشتیبانی نمی‌شود؛ داده‌ها حفظ شده‌اند.");
  }
  const records = await getAccountEncryptedRecords(database, account);
  const key = await migrateAccountEncryption(
    database,
    account,
    newPassword,
    keyRecord.key,
    records,
    "legacy"
  );
  encryptionKeys.set(account, Promise.resolve(key));
  encryptionKeyIds.set(account, await getWrappedKeyId(database, account));
  unlockedAccounts.add(account);
  notifyOfflineWorkspaceUnlocked(account);
  return true;
}

async function getWrappedKeyId(database: IDBDatabase, account: string) {
  const transaction = database.transaction(KEY_STORE, "readonly");
  const record = await requestResult(
    transaction.objectStore(KEY_STORE).get(account)
  ) as WrappedKeyRecord | undefined;
  if (!isWrappedKeyRecord(record)) {
    throw new Error("کلید آفلاین پس از انتقال قابل تأیید نیست.");
  }
  return record.keyId;
}

async function getAccountKeyAndCredential(
  database: IDBDatabase,
  account: string
) {
  const transaction = database.transaction([KEY_STORE, CREDENTIAL_STORE], "readonly");
  const [keyRecord, credentialRecord] = await Promise.all([
    requestResult(transaction.objectStore(KEY_STORE).get(account)),
    requestResult(transaction.objectStore(CREDENTIAL_STORE).get(account)),
  ]);
  return {
    keyRecord: keyRecord as LegacyKeyRecord | WrappedKeyRecord | undefined,
    credentialRecord: credentialRecord as OfflineCredentialRecord | undefined,
  };
}

async function getAccountEncryptedRecords(database: IDBDatabase, account: string) {
  const transaction = database.transaction([RESPONSE_STORE, OUTBOX_STORE], "readonly");
  const [responses, outbox] = await Promise.all([
    requestResult(transaction.objectStore(RESPONSE_STORE).index("accountKey").getAll(account)),
    requestResult(transaction.objectStore(OUTBOX_STORE).index("accountKey").getAll(account)),
  ]);
  return {
    responses: responses as CachedApiResponse[],
    outbox: outbox as OfflineOutboxOperation[],
  };
}

async function reencryptRecord<T extends { iv: ArrayBuffer; ciphertext: ArrayBuffer }>(
  record: T,
  oldKey: CryptoKey,
  newKey: CryptoKey
): Promise<T> {
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: new Uint8Array(record.iv) },
    oldKey,
    record.ciphertext
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    newKey,
    plaintext
  );
  return { ...record, iv: iv.buffer, ciphertext };
}

async function migrateAccountEncryption(
  database: IDBDatabase,
  account: string,
  password: string,
  legacyKey: CryptoKey | undefined,
  records: {
    responses: CachedApiResponse[];
    outbox: OfflineOutboxOperation[];
  },
  expectedKeyId: string | undefined
): Promise<CryptoKey> {
  const dataKey = await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    true,
    ["encrypt", "decrypt"]
  );
  const wrappedKey = await wrapDataKey(account, password, dataKey);
  const newKey = await unwrapDataKey(wrappedKey, password);
  const credential = await createCredentialRecord(account, password);
  const migratedResponses = legacyKey
    ? await Promise.all(records.responses.map((record) =>
        reencryptRecord(record, legacyKey, newKey)
      ))
    : [];
  const migratedOutbox = legacyKey
    ? await Promise.all(records.outbox.map((record) =>
        reencryptRecord(record, legacyKey, newKey)
      ))
    : [];

  await commitEncryptionMigration(
    database,
    account,
    expectedKeyId,
    wrappedKey,
    credential,
    records,
    migratedResponses,
    migratedOutbox
  );
  lockChannel?.postMessage({ account });
  return newKey;
}

function commitEncryptionMigration(
  database: IDBDatabase,
  account: string,
  expectedKeyId: string | undefined,
  keyRecord: WrappedKeyRecord,
  credential: OfflineCredentialRecord,
  expectedRecords: {
    responses: CachedApiResponse[];
    outbox: OfflineOutboxOperation[];
  },
  responses: CachedApiResponse[],
  outbox: OfflineOutboxOperation[]
) {
  const transaction = database.transaction(
    [KEY_STORE, CREDENTIAL_STORE, RESPONSE_STORE, OUTBOX_STORE],
    "readwrite"
  );
  const keyStore = transaction.objectStore(KEY_STORE);
  const currentKeyRequest = keyStore.get(account);
  const currentResponsesRequest = transaction
    .objectStore(RESPONSE_STORE)
    .index("accountKey")
    .getAll(account);
  const currentOutboxRequest = transaction
    .objectStore(OUTBOX_STORE)
    .index("accountKey")
    .getAll(account);
  let completedReads = 0;
  const finishRead = () => {
    completedReads += 1;
    if (completedReads !== 3) return;
    const currentKey = currentKeyRequest.result as
      | LegacyKeyRecord
      | WrappedKeyRecord
      | undefined;
    if (
      (expectedKeyId === undefined && currentKey) ||
      (expectedKeyId !== undefined &&
        (!currentKey ||
          ("keyId" in currentKey ? currentKey.keyId : "legacy") !== expectedKeyId)) ||
      !sameEncryptedRecords(
        currentResponsesRequest.result as CachedApiResponse[],
        expectedRecords.responses
      ) ||
      !sameEncryptedRecords(
        currentOutboxRequest.result as OfflineOutboxOperation[],
        expectedRecords.outbox
      )
    ) {
      transaction.abort();
      return;
    }
    keyStore.put(keyRecord);
    transaction.objectStore(CREDENTIAL_STORE).put(credential);
    for (const response of responses) {
      transaction.objectStore(RESPONSE_STORE).put(response);
    }
    for (const operation of outbox) {
      transaction.objectStore(OUTBOX_STORE).put(operation);
    }
  };
  currentKeyRequest.onsuccess = finishRead;
  currentResponsesRequest.onsuccess = finishRead;
  currentOutboxRequest.onsuccess = finishRead;
  return transactionResult(
    transaction,
    "انتقال امن داده‌های آفلاین ناموفق بود؛ نسخه قبلی حفظ شده است."
  );
}

function sameEncryptedRecords(
  current: Array<CachedApiResponse | OfflineOutboxOperation>,
  expected: Array<CachedApiResponse | OfflineOutboxOperation>
) {
  if (current.length !== expected.length) return false;
  const expectedById = new Map(
    expected.map((record) => [
      "key" in record ? record.key : record.operationId,
      record,
    ])
  );
  return current.every((record) => {
    const id = "key" in record ? record.key : record.operationId;
    const previous = expectedById.get(id);
    if (
      !previous ||
      !equalBytes(new Uint8Array(record.iv), new Uint8Array(previous.iv)) ||
      !equalBytes(
        new Uint8Array(record.ciphertext),
        new Uint8Array(previous.ciphertext)
      )
    ) {
      return false;
    }
    if ("key" in record && "key" in previous) {
      return record.savedAt === previous.savedAt;
    }
    if (!("key" in record) && !("key" in previous)) {
      return (
        record.status === previous.status &&
        record.updatedAt === previous.updatedAt &&
        record.attempts === previous.attempts &&
        record.nextAttemptAt === previous.nextAttemptAt &&
        record.lastError === previous.lastError &&
        record.serverId === previous.serverId &&
        record.serverNumber === previous.serverNumber
      );
    }
    return false;
  });
}

function commitKeyAndCredential(
  database: IDBDatabase,
  account: string,
  expectedKeyId: string,
  keyRecord: WrappedKeyRecord,
  credential: OfflineCredentialRecord
) {
  const transaction = database.transaction([KEY_STORE, CREDENTIAL_STORE], "readwrite");
  const currentKeyRequest = transaction.objectStore(KEY_STORE).get(account);
  currentKeyRequest.onsuccess = () => {
    const currentKey = currentKeyRequest.result as
      | LegacyKeyRecord
      | WrappedKeyRecord
      | undefined;
    if (
      !isWrappedKeyRecord(currentKey) ||
      currentKey.keyId !== expectedKeyId
    ) {
      transaction.abort();
      return;
    }
    transaction.objectStore(KEY_STORE).put(keyRecord);
    transaction.objectStore(CREDENTIAL_STORE).put(credential);
  };
  return transactionResult(transaction, "تغییر قفل فضای آفلاین ناموفق بود؛ داده‌ها حفظ شده‌اند.");
}

function commitCredentialOnly(
  database: IDBDatabase,
  account: string,
  credential: OfflineCredentialRecord
) {
  const transaction = database.transaction(CREDENTIAL_STORE, "readwrite");
  transaction.objectStore(CREDENTIAL_STORE).put(credential);
  return transactionResult(transaction, "ذخیره verifier محلی ناموفق بود؛ داده‌ها حفظ شده‌اند.");
}

function transactionResult(transaction: IDBTransaction, message: string) {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error(message));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error(message));
  });
}

function lockOfflineAccountInMemory(account: string) {
  unlockedAccounts.delete(account);
  encryptionKeys.delete(account);
  encryptionKeyIds.delete(account);
  offlineAuthorizations.delete(account);
  if (configuredAccountKey === account) configuredAccountKey = null;
  logOfflineWorkspaceDiagnostic("workspace-locked", {
    accountIdentityAvailable: Boolean(account),
    workspaceUnlocked: isOfflineWorkspaceUnlocked(account),
    reason: "lock-request-applied",
  });
  window.dispatchEvent(new CustomEvent("hirad-offline-workspace-locked", {
    detail: { account },
  }));
}

export function lockOfflineWorkspace(userId: string, businessId: string) {
  const account = accountKey(userId, businessId);
  lockOfflineAccountInMemory(account);
  lockChannel?.postMessage({ account });
}

async function saveResponse(
  account: string,
  url: string,
  payload: unknown,
  responseSize: number,
  snapshotGeneration?: string,
) {
  if (responseSize > MAX_RESPONSE_BYTES) {
    throw new Error(`Offline response exceeds the ${MAX_RESPONSE_BYTES}-byte storage limit.`);
  }

  const key = await getAccountEncryptionKey(account);
  const keyId = encryptionKeyIds.get(account);
  if (!keyId) throw new Error("نسخه کلید محلی مشخص نیست؛ برای امنیت، ذخیره پاسخ متوقف شد.");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const serialized = new TextEncoder().encode(JSON.stringify(payload));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    serialized
  );
  const database = await openDatabase();
  const transaction = database.transaction(
    [KEY_STORE, RESPONSE_STORE, WORKSPACE_STORE],
    "readwrite"
  );
  const savedAt = new Date().toISOString();
  const cachedResponse: CachedApiResponse = {
    key: `${account}|${url}`,
    accountKey: account,
    url,
    iv: iv.buffer,
    ciphertext,
    savedAt,
  };
  const keyRequest = transaction.objectStore(KEY_STORE).get(account);
  await new Promise<void>((resolve, reject) => {
    let callbackError: unknown;
    const abortWith = (error: unknown) => {
      callbackError ??= error;
      try {
        transaction.abort();
      } catch {
        // The transaction may already have aborted due to the original error.
      }
    };

    transaction.oncomplete = () => resolve();
    transaction.onerror = () => {
      callbackError ??= transaction.error;
    };
    transaction.onabort = () => {
      reject(
        callbackError ??
          transaction.error ??
          new DOMException("IndexedDB response transaction aborted.", "AbortError"),
      );
    };
    keyRequest.onerror = () => {
      callbackError ??= keyRequest.error;
    };
    keyRequest.onsuccess = () => {
      if (!isWrappedKeyRecord(keyRequest.result) || keyRequest.result.keyId !== keyId) {
        abortWith(new Error("Account encryption key changed while saving the cached response."));
        return;
      }

      try {
        const responseStore = transaction.objectStore(RESPONSE_STORE);
        if (snapshotGeneration) {
          responseStore.put({
            ...cachedResponse,
            key: snapshotResponseKey(account, snapshotGeneration, url),
            snapshotGeneration,
          } satisfies CachedApiResponse);
        } else {
          responseStore.put(cachedResponse);
        }
        const workspaceRequest = transaction
          .objectStore(WORKSPACE_STORE)
          .get(ACTIVE_WORKSPACE_KEY);
        workspaceRequest.onerror = () => {
          callbackError ??= workspaceRequest.error;
        };
        workspaceRequest.onsuccess = () => {
          const workspace = workspaceRequest.result as
            | (OfflineWorkspace & { key: string })
            | undefined;
          if (workspace?.accountKey === account) {
            try {
              transaction.objectStore(WORKSPACE_STORE).put({
                ...workspace,
                lastOnlineAt: savedAt,
              });
            } catch (error) {
              abortWith(error);
            }
          }
        };
      } catch (error) {
        abortWith(error);
      }
    };
  });
  window.dispatchEvent(new Event("hirad-offline-storage-ready"));
}

function snapshotResponseKey(account: string, generation: string, url: string) {
  return `${account}|snapshot|${generation}|${url}`;
}

async function findResponse(account: string, url: string) {
  const database = await openDatabase();
  const transaction = database.transaction(RESPONSE_STORE, "readonly");
  const cached = (await requestResult(
    transaction.objectStore(RESPONSE_STORE).get(`${account}|${url}`)
  )) as CachedApiResponse | undefined;
  if (!cached) return undefined;

  const key = await getAccountEncryptionKey(account);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: new Uint8Array(cached.iv) },
    key,
    cached.ciphertext
  );
  return {
    ...cached,
    payload: JSON.parse(new TextDecoder().decode(plaintext)) as unknown,
  } satisfies DecryptedCachedApiResponse;
}

async function findSnapshotResponse(
  account: string,
  generation: string,
  url: string,
) {
  const requestUrl = new URL(url, window.location.origin);
  const lookupKey = snapshotKeyDescription(account, generation, requestUrl);
  const database = await openDatabase();
  const transaction = database.transaction(RESPONSE_STORE, "readonly");
  const cached = (await requestResult(
    transaction.objectStore(RESPONSE_STORE).get(
      snapshotResponseKey(account, generation, url),
    ),
  )) as CachedApiResponse | undefined;
  if (!cached) {
    logOfflineSnapshotDiagnostic("snapshot-lookup", requestUrl, {
      generation: generation.slice(0, 8),
      lookupKey,
      result: "miss",
      reason: "indexeddb-key-not-found",
    });
    return undefined;
  }
  if (cached.snapshotGeneration !== generation) {
    logOfflineSnapshotDiagnostic("snapshot-lookup", requestUrl, {
      generation: generation.slice(0, 8),
      lookupKey,
      result: "miss",
      reason: "stored-generation-mismatch",
    });
    return undefined;
  }

  try {
    const key = await getAccountEncryptionKey(account);
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: new Uint8Array(cached.iv) },
      key,
      cached.ciphertext,
    );
    const result = {
      ...cached,
      payload: JSON.parse(new TextDecoder().decode(plaintext)) as unknown,
    } satisfies DecryptedCachedApiResponse;
    logOfflineSnapshotDiagnostic("snapshot-lookup", requestUrl, {
      generation: generation.slice(0, 8),
      lookupKey,
      result: "hit",
    });
    return result;
  } catch (error) {
    logOfflineSnapshotDiagnostic("snapshot-lookup", requestUrl, {
      generation: generation.slice(0, 8),
      lookupKey,
      result: "rejected",
      reason: error instanceof Error ? error.name : "unknown-read-error",
    });
    throw error;
  }
}

function getAccountEncryptionKey(account: string): Promise<CryptoKey> {
  const cachedKey = encryptionKeys.get(account);
  if (!unlockedAccounts.has(account) || !cachedKey) {
    return Promise.reject(new Error("کلید آفلاین باز نیست؛ برای دسترسی به داده‌ها حساب را دوباره Unlock کنید."));
  }
  return cachedKey;
}

export function isOfflineWorkspaceUnlocked(account: string) {
  return unlockedAccounts.has(account) && encryptionKeys.has(account);
}

function decodeCursorJson(rawCursor: string | null) {
  if (!rawCursor) return null;
  try {
    const padded = rawCursor.replace(/-/g, "+").replace(/_/g, "/").padEnd(
      Math.ceil(rawCursor.length / 4) * 4,
      "=",
    );
    return JSON.parse(atob(padded)) as { date?: unknown; id?: unknown };
  } catch {
    return null;
  }
}

export async function getOfflineLedgerFallback(
  account: string,
  url: URL,
) {
  const match = url.pathname.match(/^\/api\/contacts\/([^/]+)\/ledger$/);
  if (!match) return null;
  const contactId = decodeURIComponent(match[1]);
  const workspace = await getActiveOfflineWorkspace();
  if (!workspace || !hasCompleteLedgerSnapshot(workspace, account)) {
    logOfflineSnapshotDiagnostic("ledger-fallback", url, {
      generation: workspace?.ledgerSnapshotGeneration?.slice(0, 8) ?? null,
      result: "rejected",
      reason: "no-valid-active-ledger-snapshot",
      snapshotStatus: workspace?.snapshotStatus ?? "missing",
      snapshotFormatValid: workspace?.ledgerSnapshotFormatVersion === 2,
    });
    return {
      offlineIncomplete: true,
      message: "اطلاعات دفتر حساب آفلاین کامل نیست؛ گردش حساب قطعی قابل نمایش نیست.",
    };
  }

  const responses = await getCachedApiResponses(account);
  const ledgerPages: Array<{
    cursor: string | null;
    nextCursor: string | null;
    payload: unknown;
    generation: string | null;
  }> = [];
  const seenUrls = new Set<string>();
  let pathMatches = 0;
  let generationMatches = 0;
  let queryMatches = 0;
  for (const response of responses) {
    const responseUrl = new URL(response.url, window.location.origin);
    if (
      responseUrl.pathname !== `/api/contacts/${encodeURIComponent(contactId)}/ledger`
    ) {
      continue;
    }
    pathMatches += 1;
    if (
      response.snapshotGeneration !== workspace.ledgerSnapshotGeneration ||
      response.key !== snapshotResponseKey(
        account,
        workspace.ledgerSnapshotGeneration!,
        response.url,
      )
    ) continue;
    generationMatches += 1;
    const params = responseUrl.searchParams;
    if (
      params.has("startDate") ||
      params.has("endDate") ||
      params.get("limit") !== "50"
    ) continue;
    queryMatches += 1;
    const cursor = params.get("cursor");
    if (seenUrls.has(responseUrl.pathname + responseUrl.search)) continue;
    seenUrls.add(responseUrl.pathname + responseUrl.search);
    if (!response.payload || typeof response.payload !== "object" || Array.isArray(response.payload)) {
      return {
        offlineIncomplete: true,
        message: "اطلاعات صفحه دفتر حساب آفلاین نامعتبر است.",
      };
    }
    const payload = response.payload as {
      contact?: unknown;
      entries?: unknown;
      nextCursor?: unknown;
      summary?: unknown;
      customerCredit?: unknown;
    };
    if (
      !Array.isArray(payload.entries) ||
      !payload.summary ||
      typeof payload.summary !== "object" ||
      (payload.nextCursor !== null &&
        typeof payload.nextCursor !== "string")
    ) {
      return {
        offlineIncomplete: true,
        message: "اطلاعات صفحه دفتر حساب آفلاین ناقص است.",
      };
    }
    const summary = payload.summary as { transactionCount?: unknown };
    if (payload.entries.length === 0) {
      if (
        typeof summary.transactionCount !== "number" ||
        summary.transactionCount !== 0
      ) {
        return {
          offlineIncomplete: true,
          message: "صفحه خالی دفتر حساب آفلاین با خلاصه نامعتبر دارد.",
        };
      }
    }
    ledgerPages.push({
      cursor,
      nextCursor: payload.nextCursor as string | null,
      payload,
      generation: typeof response.snapshotGeneration === "string"
        ? response.snapshotGeneration
        : null,
    });
  }

  logOfflineSnapshotDiagnostic("ledger-page-scan", url, {
    generation: workspace.ledgerSnapshotGeneration?.slice(0, 8) ?? null,
    pathMatches,
    generationMatches,
    queryMatches,
    validPages: ledgerPages.length,
    result: ledgerPages.length ? "candidate-pages-found" : "miss",
    ...(ledgerPages.length
      ? {}
      : {
          reason:
            pathMatches === 0
              ? "no-contact-ledger-records"
              : generationMatches === 0
                ? "active-generation-mismatch"
                : queryMatches === 0
                  ? "ledger-query-shape-mismatch"
                  : "no-valid-ledger-pages",
        }),
  });
  if (ledgerPages.length === 0) {
    return {
      offlineIncomplete: true,
      message: "اطلاعات دفتر حساب آفلاین کامل نیست؛ گردش حساب قطعی قابل نمایش نیست.",
    };
  }
  const firstPages = ledgerPages.filter((page) => page.cursor === null);
  if (firstPages.length !== 1) {
    return {
      offlineIncomplete: true,
      message: "صفحه اول دفتر حساب آفلاین پیدا نشد یا تکراری است.",
    };
  }
  const cursorCounts = new Map<string, number>();
  for (const page of ledgerPages) {
    if (!page.cursor) continue;
    cursorCounts.set(page.cursor, (cursorCounts.get(page.cursor) ?? 0) + 1);
  }
  for (const [cursor, count] of cursorCounts) {
    if (count !== 1) {
      return {
        offlineIncomplete: true,
        message: `صفحه تکراری cursor دفتر حساب آفلاین وجود دارد: ${cursor}`,
      };
    }
  }
  const chainValidation = validateOfflineLedgerPageChain(
    ledgerPages.map((page) => ({
      cursor: page.cursor,
      nextCursor: page.nextCursor,
      entries:
        ((page.payload as { entries?: unknown }).entries as unknown[]) ?? [],
      transactionCount:
        (page.payload as { summary?: { transactionCount?: unknown } }).summary
          ?.transactionCount,
    })),
    {
      pageSize: 50,
      requireTransactionCount: true,
      requireCanonicalEntries: true,
    },
  );
  if (!chainValidation.complete) {
    logOfflineSnapshotDiagnostic("ledger-page-validation", url, {
      generation: workspace.ledgerSnapshotGeneration?.slice(0, 8) ?? null,
      result: "rejected",
      reason: "page-chain-incomplete-or-invalid",
    });
    return {
      offlineIncomplete: true,
      message: chainValidation.message,
    };
  }

  const orderedPayloads: unknown[] = [];
  let cursor: string | null = null;
  let finalPageReached = false;
  let guard = 0;
  const seenCursors = new Set<string>();
  while (!finalPageReached) {
    if (++guard > 2000) {
      return {
        offlineIncomplete: true,
        message: "زنجیره صفحه‌بندی دفتر حساب آفلاین نامعتبر است.",
      };
    }
    const page = ledgerPages.find((candidate) => candidate.cursor === cursor);
    if (!page) {
      return {
        offlineIncomplete: true,
        message: "یک یا چند صفحه دفتر حساب آفلاین موجود نیست.",
      };
    }
    if (cursor && seenCursors.has(cursor)) {
      return {
        offlineIncomplete: true,
        message: "زنجیره cursor دفتر حساب آفلاین تکراری است.",
      };
    }
    if (cursor) seenCursors.add(cursor);
    orderedPayloads.push(page.payload);
    if (page.nextCursor === null) {
      finalPageReached = true;
      continue;
    }
    cursor = page.nextCursor;
  }

  const seenEntryIds = new Set<string>();
  let expectedAvailableCredit: string | null = null;
  for (const payload of orderedPayloads) {
    const pagePayload = payload as {
      contact?: unknown;
      entries?: unknown;
      customerCredit?: unknown;
    };
    if (
      !pagePayload.contact ||
      typeof pagePayload.contact !== "object" ||
      Array.isArray(pagePayload.contact) ||
      (pagePayload.contact as { id?: unknown }).id !== contactId ||
      !pagePayload.customerCredit ||
      typeof pagePayload.customerCredit !== "object" ||
      Array.isArray(pagePayload.customerCredit) ||
      typeof (pagePayload.customerCredit as { availableAmount?: unknown })
        .availableAmount !== "string"
    ) {
      return {
        offlineIncomplete: true,
        message: "اطلاعات دفتر حساب برای طرف حساب نامعتبر است.",
      };
    }
    const availableCredit = (
      pagePayload.customerCredit as { availableAmount: string }
    ).availableAmount;
    try {
      if (BigInt(availableCredit) < 0n) throw new Error("negative available credit");
    } catch {
      return {
        offlineIncomplete: true,
        message: "مانده اعتبار مشتری در snapshot آفلاین نامعتبر است.",
      };
    }
    if (
      expectedAvailableCredit !== null &&
      expectedAvailableCredit !== availableCredit
    ) {
      return {
        offlineIncomplete: true,
        message: "مانده اعتبار مشتری در صفحات snapshot یکسان نیست.",
      };
    }
    expectedAvailableCredit = availableCredit;
    for (const entry of pagePayload.entries as unknown[]) {
      if (
        !entry ||
        typeof entry !== "object" ||
        Array.isArray(entry) ||
        typeof (entry as { id?: unknown }).id !== "string" ||
        typeof (entry as { signedAmount?: unknown }).signedAmount !== "string"
      ) {
        return {
          offlineIncomplete: true,
          message: "اطلاعات اثر حسابداری در snapshot آفلاین ناقص است.",
        };
      }
      const id = (entry as { id: string }).id;
      if (seenEntryIds.has(id)) {
        return {
          offlineIncomplete: true,
          message: "ردیف تکراری در snapshot دفتر حساب آفلاین وجود دارد.",
        };
      }
      seenEntryIds.add(id);
    }
  }

  const limit = Number(url.searchParams.get("limit") ?? "50");
  const ledger = buildOfflineLedgerResponse(orderedPayloads, {
    contactId,
    limit: Number.isInteger(limit) && limit >= 1 && limit <= 100 ? limit : 50,
    startDate: url.searchParams.get("startDate"),
    endDate: url.searchParams.get("endDate"),
    cursor: url.searchParams.get("cursor"),
  });
  if ("offlineIncomplete" in ledger) {
    logOfflineSnapshotDiagnostic("ledger-fallback", url, {
      generation: workspace.ledgerSnapshotGeneration?.slice(0, 8) ?? null,
      result: "rejected",
      reason: "offline-ledger-builder-rejected-data",
    });
    return ledger;
  }
  logOfflineSnapshotDiagnostic("ledger-fallback", url, {
    generation: workspace.ledgerSnapshotGeneration?.slice(0, 8) ?? null,
    result: "hit",
    completePages: ledgerPages.length,
  });
  return {
    ...ledger,
    offlineSnapshotGeneration: workspace.ledgerSnapshotGeneration,
    offlineSnapshotAt: workspace.ledgerSnapshotTimestamp ?? null,
    offlineComplete: true,
    offlineConsistencyVerified: false,
  };
}

export async function getOfflineContactInvoicesFallback(
  account: string,
  url: URL,
) {
  const match = url.pathname.match(/^\/api\/contacts\/([^/]+)\/invoices$/);
  if (!match) return null;
  const contactId = decodeURIComponent(match[1]);
  const workspace = await getActiveOfflineWorkspace();
  if (!workspace || !hasCompleteLedgerSnapshot(workspace, account)) {
    return {
      offlineIncomplete: true,
      message: "اطلاعات فاکتورهای طرف حساب آفلاین کامل نیست.",
    };
  }

  const responses = await getCachedApiResponses(account);
  const pages: Array<{
    cursor: string | null;
    nextCursor: string | null;
    payload: unknown;
    generation: string | null;
  }> = [];
  for (const response of responses) {
    const responseUrl = new URL(response.url, window.location.origin);
    if (
      responseUrl.pathname !==
      `/api/contacts/${encodeURIComponent(contactId)}/invoices`
    ) {
      continue;
    }
    if (
      response.snapshotGeneration !== workspace.ledgerSnapshotGeneration ||
      response.key !== snapshotResponseKey(
        account,
        workspace.ledgerSnapshotGeneration!,
        response.url,
      )
    ) continue;
    const params = responseUrl.searchParams;
    if (
      params.has("startDate") ||
      params.has("endDate") ||
      params.get("settlement") !== "all" ||
      params.get("limit") !== "50"
    ) continue;
    if (!response.payload || typeof response.payload !== "object" || Array.isArray(response.payload)) {
      return {
        offlineIncomplete: true,
        message: "اطلاعات صفحه فاکتورهای طرف حساب آفلاین نامعتبر است.",
      };
    }
    const payload = response.payload as {
      invoices?: unknown;
      nextCursor?: unknown;
    };
    if (
      !Array.isArray(payload.invoices) ||
      (payload.nextCursor !== null && typeof payload.nextCursor !== "string")
    ) {
      return {
        offlineIncomplete: true,
        message: "اطلاعات فاکتورهای طرف حساب آفلاین ناقص است.",
      };
    }
    pages.push({
      cursor: responseUrl.searchParams.get("cursor"),
      nextCursor: payload.nextCursor as string | null,
      payload,
      generation: typeof response.snapshotGeneration === "string"
        ? response.snapshotGeneration
        : null,
    });
  }

  if (pages.filter((page) => page.cursor === null).length !== 1) {
    return {
      offlineIncomplete: true,
      message: "صفحه اول فاکتورهای طرف حساب آفلاین پیدا نشد یا تکراری است.",
    };
  }
  const invoiceChainValidation = validateOfflineContactInvoicePageChain(
    pages.map((page) => ({
      cursor: page.cursor,
      nextCursor: page.nextCursor,
      invoices: (page.payload as { invoices: unknown[] }).invoices,
    })),
    50,
  );
  if (!invoiceChainValidation.complete || !invoiceChainValidation.pages) {
    return {
      offlineIncomplete: true,
      message: invoiceChainValidation.message,
    };
  }
  const orderedPayloads = invoiceChainValidation.pages.map((page) =>
    pages.find(
      (candidate) =>
        candidate.cursor === page.cursor &&
        candidate.nextCursor === page.nextCursor,
    )!.payload,
  );
  const limit = Number(url.searchParams.get("limit") ?? "50");
  const safeLimit = Number.isInteger(limit) && limit >= 1 && limit <= 100 ? limit : 50;
  const settlement = url.searchParams.get("settlement");
  const invoiceResponse = buildOfflineContactInvoicesResponse(orderedPayloads, {
    limit: safeLimit,
    settlement:
      settlement === "settled" || settlement === "outstanding"
        ? settlement
        : "all",
    startDate: url.searchParams.get("startDate"),
    endDate: url.searchParams.get("endDate"),
    cursor: url.searchParams.get("cursor"),
  });
  if ("offlineIncomplete" in invoiceResponse) return invoiceResponse;
  return {
    ...invoiceResponse,
    offlineSnapshotGeneration: workspace.ledgerSnapshotGeneration,
    offlineSnapshotAt: workspace.ledgerSnapshotTimestamp ?? null,
    offlineComplete: true,
    offlineConsistencyVerified: false,
  };
}

export function getOfflineAuthorization(account: string) {
  return offlineAuthorizations.get(account) ?? null;
}

export async function saveOfflineAuthorization(
  account: string,
  authorization: OfflineAuthorizationSnapshot,
) {
  if (!authorization || !isValidOfflineAuthorization(authorization, account)) {
    throw new Error("Authorization snapshot is invalid; it was not saved.");
  }
  const serialized = new TextEncoder().encode(JSON.stringify(authorization));
  await saveResponse(
    account,
    "/__offline_authorization",
    authorization,
    serialized.byteLength,
  );
  offlineAuthorizations.set(account, authorization);
}

export async function loadOfflineAuthorization(account: string) {
  const cached = await findResponse(account, "/__offline_authorization");
  const authorization =
    cached?.payload &&
    typeof cached.payload === "object" &&
    !Array.isArray(cached.payload)
      ? cached.payload as OfflineAuthorizationSnapshot
      : null;
  if (!authorization || !isValidOfflineAuthorization(authorization, account)) {
    offlineAuthorizations.delete(account);
    return null;
  }
  offlineAuthorizations.set(account, authorization);
  return authorization;
}

export function isValidOfflineAuthorization(
  authorization: OfflineAuthorizationSnapshot | null | undefined,
  account: string,
  now = new Date(),
) {
  if (!authorization || authorization.version !== 1) return false;
  if (
    authorization.userId.length === 0 ||
    authorization.businessId === null ||
    account !== accountKey(authorization.userId, authorization.businessId)
  ) {
    return false;
  }
  if (
    !authorization.isActive ||
    !authorization.businessActive ||
    authorization.role !== "BUSINESS_OWNER"
  ) {
    return false;
  }
  if (
    authorization.permissions.editFinancialRecords ||
    authorization.permissions.cancelFinancialRecords ||
    authorization.permissions.adjustInventory ||
    authorization.permissions.processReturns ||
    authorization.permissions.clearChecks
  ) {
    return false;
  }
  const capturedAt = Date.parse(authorization.capturedAt);
  if (!Number.isFinite(capturedAt)) return false;
  const age = now.getTime() - capturedAt;
  return age >= 0 && age <= 7 * 24 * 60 * 60 * 1000;
}

export function getOfflineWorkspaceOpenBlockReason(
  account: string,
  authorization: OfflineAuthorizationSnapshot | null | undefined,
) {
  if (!isValidOfflineAuthorization(authorization, account)) {
    return "authorization-invalid" as const;
  }
  if (!isOfflineWorkspaceUnlocked(account)) {
    return "workspace-locked-during-open" as const;
  }
  return null;
}

function notifyNetworkAvailability(available: boolean) {
  window.dispatchEvent(
    new Event(
      available
        ? "hirad-offline-network-restored"
        : "hirad-offline-network-unavailable",
    ),
  );
}

function notifyOfflineWorkspaceUnlocked(account: string) {
  logOfflineWorkspaceDiagnostic("workspace-unlocked", {
    accountIdentityAvailable: Boolean(account),
    workspaceUnlocked: isOfflineWorkspaceUnlocked(account),
    reason: "key-installed-in-memory",
  });
  window.dispatchEvent(new CustomEvent("hirad-offline-workspace-unlocked", {
    detail: { account },
  }));
}

function hasCompleteLedgerSnapshot(
  workspace: OfflineWorkspace | null,
  account: string,
) {
  if (
    !workspace ||
    workspace.accountKey !== account ||
    workspace.ledgerSnapshotFormatVersion !== 2 ||
    typeof workspace.ledgerSnapshotGeneration !== "string" ||
    !workspace.ledgerSnapshotGeneration ||
    typeof workspace.ledgerSnapshotTimestamp !== "string"
  ) {
    return false;
  }
  const timestamp = Date.parse(workspace.ledgerSnapshotTimestamp);
  return Number.isFinite(timestamp) && timestamp <= Date.now();
}

function isBootstrapManagedApiPath(pathname: string) {
  return (
    pathname === "/api/categories" ||
    pathname === "/api/contacts" ||
    pathname === "/api/invoices" ||
    pathname === "/api/payments" ||
    pathname === "/api/expenses" ||
    pathname === "/api/backorders" ||
    pathname === "/api/products" ||
    pathname === "/api/products/needs-review" ||
    pathname === "/api/dashboard" ||
    pathname === "/api/reports" ||
    pathname === "/api/returns" ||
    /^\/api\/contacts\/[^/]+\/(?:ledger|invoices)$/.test(pathname) ||
    /^\/api\/invoices\/[^/]+(?:\/revisions)?$/.test(pathname) ||
    /^\/api\/products\/[^/]+(?:\/movements)?$/.test(pathname) ||
    /^\/api\/returns\/[^/]+$/.test(pathname)
  );
}

function offlineDiagnosticRoute(pathname: string) {
  if (/^\/api\/contacts\/[^/]+\/ledger$/.test(pathname)) {
    return "/api/contacts/:contactId/ledger";
  }
  if (pathname === "/api/products/needs-review") {
    return pathname;
  }
  if (/^\/api\/products\/[^/]+$/.test(pathname)) {
    return "/api/products/:productId";
  }
  if (/^\/api\/products\/[^/]+\/movements$/.test(pathname)) {
    return "/api/products/:productId/movements";
  }
  if (/^\/api\/returns\/[^/]+$/.test(pathname)) {
    return "/api/returns/:returnId";
  }
  if (pathname === "/api/returns") return pathname;
  return null;
}

function logOfflineSnapshotDiagnostic(
  event: string,
  url: URL,
  details: Record<string, unknown> = {},
) {
  const route = offlineDiagnosticRoute(url.pathname);
  if (!route) return;
  const query = [...url.searchParams.entries()].map(([name, value]) => ({
    name,
    value: ["type", "limit", "settlement"].includes(name) ? value : "<redacted>",
  }));
  console.info("[offline-snapshot-diagnostic]", {
    event,
    request: {
      method: typeof details.method === "string" ? details.method : "GET",
      url: `${route}${query.length ? `?${query.map(({ name, value }) =>
        `${encodeURIComponent(name)}=${encodeURIComponent(value)}`).join("&")}` : ""}`,
      query,
      urlFingerprint: diagnosticFingerprint(url.pathname + url.search),
    },
    ...details,
  });
}

function logOfflineWorkspaceDiagnostic(
  event: string,
  details: Record<string, boolean | string | null>,
) {
  console.info("[offline-workspace-diagnostic]", { event, ...details });
}

function diagnosticFingerprint(value: string) {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ code, 0x85ebca6b);
  }
  return `${(first >>> 0).toString(16).padStart(8, "0")}${(second >>> 0)
    .toString(16)
    .padStart(8, "0")}`;
}

function snapshotKeyDescription(account: string, generation: string, url: URL) {
  const route = offlineDiagnosticRoute(url.pathname) ?? url.pathname;
  const query = [...url.searchParams.keys()]
    .map((name) => encodeURIComponent(name))
    .join("&");
  const key = snapshotResponseKey(
    account,
    generation,
    url.pathname + url.search,
  );
  return {
    template: `account:<redacted>|snapshot|${generation.slice(0, 8)}|${route}${query ? `?${query}` : ""}`,
    fingerprint: diagnosticFingerprint(key),
  };
}

export function configureOfflineWorkspace(
  workspace: Omit<OfflineWorkspace, "accountKey" | "lastOnlineAt" | "authorization">,
) {
  if (typeof window === "undefined") return;
  const accountIdentityAvailable = Boolean(workspace.userId && workspace.businessId);
  if (!workspace.businessId) {
    logOfflineWorkspaceDiagnostic("fetch-wrapper-configuration-skipped", {
      accountIdentityAvailable,
      workspaceUnlocked: false,
      reason: "business-identity-missing",
    });
    return;
  }

  const account = accountKey(workspace.userId, workspace.businessId);
  if (configuredAccountKey === account) {
    logOfflineWorkspaceDiagnostic("fetch-wrapper-configuration-reused", {
      accountIdentityAvailable,
      workspaceUnlocked: isOfflineWorkspaceUnlocked(account),
      reason: "same-account-already-configured",
    });
    return;
  }
  configuredAccountKey = account;

  if (!originalFetch) originalFetch = window.fetch.bind(window);
  const networkFetch = originalFetch;
  logOfflineWorkspaceDiagnostic("fetch-wrapper-configured", {
    accountIdentityAvailable,
    workspaceUnlocked: isOfflineWorkspaceUnlocked(account),
    reason: "account-bound",
  });

  window.fetch = async (input, init) => {
    const requestUrl = input instanceof Request ? input.url : String(input);
    const url = new URL(requestUrl, window.location.href);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const ledgerPath = /^\/api\/contacts\/[^/]+\/ledger$/.test(url.pathname);
    if (ledgerPath) {
      logOfflineWorkspaceDiagnostic("ledger-fetch-wrapper-entry", {
        accountIdentityAvailable,
        workspaceUnlocked: isOfflineWorkspaceUnlocked(account),
        sameOrigin: url.origin === window.location.origin,
        apiGetRequest: url.pathname.startsWith("/api/") && method === "GET",
      });
    }
    if (
      url.origin !== window.location.origin ||
      !url.pathname.startsWith("/api/") ||
      method !== "GET"
    ) {
      if (ledgerPath) {
        logOfflineWorkspaceDiagnostic("ledger-fallback-skipped", {
          accountIdentityAvailable,
          workspaceUnlocked: isOfflineWorkspaceUnlocked(account),
          reason:
            url.origin !== window.location.origin
              ? "cross-origin-request"
              : !url.pathname.startsWith("/api/")
                ? "non-api-request"
                : "non-get-method",
        });
      }
      return networkFetch(input, init);
    }

    logOfflineSnapshotDiagnostic("ui-request", url, {
      method,
      online: navigator.onLine,
    });
    let response: Response;
    try {
      response = await networkFetch(input, init);
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      logOfflineSnapshotDiagnostic("ui-network-failure", url, {
        method,
        online: navigator.onLine,
        errorType: error instanceof Error ? error.name : "unknown",
      });
      notifyNetworkAvailability(false);
      try {
        const workspaceUnlocked = isOfflineWorkspaceUnlocked(account);
        const ledgerRequest = /^\/api\/contacts\/[^/]+\/ledger$/.test(url.pathname);
        if (ledgerRequest) {
          logOfflineWorkspaceDiagnostic("ledger-offline-fallback-decision", {
            accountIdentityAvailable,
            workspaceUnlocked,
            requestMatchesLedgerRoute: true,
            fallbackReached: workspaceUnlocked,
            skippedReason: workspaceUnlocked ? "none" : "workspace-locked",
          });
          if (!workspaceUnlocked) {
            void getActiveOfflineWorkspace()
              .then((activeWorkspace) => {
                logOfflineWorkspaceDiagnostic("ledger-account-identity-match", {
                  accountIdentityAvailable,
                  workspaceIdentityAvailable: Boolean(activeWorkspace?.accountKey),
                  requestedAccountMatchesWorkspace:
                    activeWorkspace?.accountKey === account,
                  workspaceUnlocked: isOfflineWorkspaceUnlocked(account),
                  reason: "active-workspace-identity-read",
                });
              })
              .catch(() => {
                logOfflineWorkspaceDiagnostic("ledger-account-identity-match", {
                  accountIdentityAvailable,
                  workspaceIdentityAvailable: false,
                  requestedAccountMatchesWorkspace: false,
                  workspaceUnlocked: isOfflineWorkspaceUnlocked(account),
                  reason: "active-workspace-read-failed",
                });
              });
          }
        }
        logOfflineSnapshotDiagnostic("offline-lookup-start", url, {
          method,
          workspaceUnlocked,
        });
        if (workspaceUnlocked) {
          const invoiceRequest =
            /^\/api\/contacts\/[^/]+\/invoices$/.test(url.pathname);
          const invoiceDetailMatch =
            url.pathname.match(/^\/api\/invoices\/([^/]+)$/);
          const workspace = await getActiveOfflineWorkspace();
          if (ledgerRequest) {
            logOfflineWorkspaceDiagnostic("ledger-account-identity-match", {
              accountIdentityAvailable,
              workspaceIdentityAvailable: Boolean(workspace?.accountKey),
              requestedAccountMatchesWorkspace:
                workspace?.accountKey === account,
              workspaceUnlocked,
              reason: "active-workspace-identity-read",
            });
          }

          if (ledgerRequest) {
            logOfflineWorkspaceDiagnostic("ledger-offline-fallback-entered", {
              accountIdentityAvailable,
              workspaceUnlocked,
              requestMatchesLedgerRoute: true,
              fallbackReached: true,
              skippedReason: "none",
            });
            const ledgerFallback = await getOfflineLedgerFallback(account, url);
            logOfflineWorkspaceDiagnostic("ledger-offline-fallback-returned", {
              accountIdentityAvailable,
              workspaceUnlocked,
              fallbackReturned: ledgerFallback !== null,
              snapshotIncomplete: ledgerFallback?.offlineIncomplete ?? false,
              reason:
                ledgerFallback === null
                  ? "ledger-route-not-recognized"
                  : ledgerFallback.offlineIncomplete
                    ? "snapshot-incomplete-or-unavailable"
                    : "snapshot-data-returned",
            });
            if (ledgerFallback) {
              return Response.json(ledgerFallback, {
                status: 200,
                headers: {
                  "X-Hirad-Offline-Cache": "fallback",
                  ...(ledgerFallback.offlineIncomplete
                    ? { "X-Hirad-Offline-Incomplete": "true" }
                    : {}),
                },
              });
            }
          }

          if (invoiceRequest) {
            const invoiceFallback = await getOfflineContactInvoicesFallback(account, url);
            if (invoiceFallback) {
              return Response.json(invoiceFallback, {
                status: 200,
                headers: {
                  "X-Hirad-Offline-Cache": "fallback",
                  ...(invoiceFallback.offlineIncomplete
                    ? { "X-Hirad-Offline-Incomplete": "true" }
                    : {}),
                },
              });
            }
          }

          if (invoiceDetailMatch) {
            if (!workspace || !hasCompleteLedgerSnapshot(workspace, account)) {
              return Response.json({
                offlineIncomplete: true,
                message: "جزئیات فاکتور در snapshot کامل آفلاین موجود نیست.",
              }, {
                status: 200,
                headers: {
                  "X-Hirad-Offline-Cache": "unverified",
                  "X-Hirad-Offline-Incomplete": "true",
                },
              });
            }
            const cachedDetail = await findSnapshotResponse(
              account,
              workspace!.ledgerSnapshotGeneration!,
              url.pathname + url.search,
            );
            const invoice =
              cachedDetail?.payload &&
              typeof cachedDetail.payload === "object" &&
              !Array.isArray(cachedDetail.payload)
                ? (cachedDetail.payload as { invoice?: unknown }).invoice
                : null;
            if (
              cachedDetail &&
              invoice &&
              typeof invoice === "object" &&
              !Array.isArray(invoice) &&
              (invoice as { id?: unknown }).id ===
                decodeURIComponent(invoiceDetailMatch[1])
            ) {
              return Response.json(cachedDetail.payload, {
                status: 200,
                headers: { "X-Hirad-Offline-Cache": "snapshot" },
              });
            }
            return Response.json({
              offlineIncomplete: true,
              message: "جزئیات فاکتور در snapshot کامل آفلاین موجود نیست.",
            }, {
              status: 200,
              headers: {
                "X-Hirad-Offline-Cache": "unverified",
                "X-Hirad-Offline-Incomplete": "true",
              },
            });
          }

          if (ledgerRequest || invoiceRequest) {
            return Response.json({
              offlineIncomplete: true,
              message: "اطلاعات دفتر حساب آفلاین کامل و قابل تأیید نیست.",
            }, {
              status: 200,
              headers: {
                "X-Hirad-Offline-Cache": "unverified",
                "X-Hirad-Offline-Incomplete": "true",
              },
            });
          }

          const validActiveSnapshot = hasCompleteLedgerSnapshot(workspace, account);
          logOfflineSnapshotDiagnostic("snapshot-generation-check", url, {
            generation:
              workspace?.ledgerSnapshotGeneration?.slice(0, 8) ?? null,
            snapshotStatus: workspace?.snapshotStatus ?? "missing",
            valid: validActiveSnapshot,
            reason: validActiveSnapshot
              ? "active-snapshot-valid"
              : "no-valid-active-snapshot",
          });
          if (validActiveSnapshot) {
            const snapshotResponse = await findSnapshotResponse(
              account,
              workspace!.ledgerSnapshotGeneration!,
              url.pathname + url.search,
            );
            if (snapshotResponse) {
              return Response.json(snapshotResponse.payload, {
                status: 200,
                headers: { "X-Hirad-Offline-Cache": "snapshot" },
              });
            }
          }
        }

        const activeWorkspace = isOfflineWorkspaceUnlocked(account)
          ? await getActiveOfflineWorkspace()
          : null;
        const activeSnapshotManagesPath =
          hasCompleteLedgerSnapshot(activeWorkspace, account) &&
          isBootstrapManagedApiPath(url.pathname);
        const cached = isOfflineWorkspaceUnlocked(account) && !activeSnapshotManagesPath
          ? await findResponse(account, url.pathname + url.search)
          : null;
        if (cached) {
          return new Response(JSON.stringify(cached.payload), {
            status: 200,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "X-Hirad-Offline-Cache": "true",
            },
          });
        }
        logOfflineSnapshotDiagnostic("offline-fallback-result", url, {
          method,
          result: "miss",
          reason: activeSnapshotManagesPath
            ? "active-snapshot-managed-path-not-found"
            : "no-cached-response",
          activeSnapshotManagesPath,
        });
      } catch (cacheError) {
        reportOfflineStorageError(cacheError, {
          accountKey: account,
          operation: "read-api-cache",
          url: url.pathname + url.search,
        });
        return Response.json(
          { message: "خواندن پاسخ ذخیره‌شده آفلاین ناموفق بود." },
          { status: 503, headers: { "X-Hirad-Offline-Cache": "miss" } },
        );
      }

      const offlineCacheMiss = new TypeError(
        "این درخواست در حافظه آفلاین موجود نیست؛ پس از اتصال دوباره تلاش کنید."
      );
      Object.defineProperty(offlineCacheMiss, "cause", { value: error });
      throw offlineCacheMiss;
    }

    notifyNetworkAvailability(true);
    if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) {
      if (ledgerPath) {
        logOfflineWorkspaceDiagnostic("ledger-fallback-skipped", {
          accountIdentityAvailable,
          workspaceUnlocked: isOfflineWorkspaceUnlocked(account),
          fallbackReached: false,
          skippedReason: !response.ok
            ? "http-response-not-ok"
            : "non-json-response",
        });
      }
      logOfflineSnapshotDiagnostic("ui-response-not-cache-fallback", url, {
        method,
        status: response.status,
        contentType: response.headers.get("content-type") ?? "missing",
        reason: !response.ok ? "http-response-not-ok" : "non-json-response",
        fallbackAttempted: false,
      });
      return response;
    }

    if (!isOfflineWorkspaceUnlocked(account)) return response;

    try {
      const payload = await response.clone().json();
      const responseSize = new TextEncoder().encode(JSON.stringify(payload)).byteLength;
      await saveResponse(account, url.pathname + url.search, payload, responseSize);
    } catch (error) {
      responseStorageFailures.set(response, {
        url: url.pathname + url.search,
        error,
      });
      reportOfflineStorageError(error, {
        accountKey: account,
        operation: "cache-api-response",
        url: url.pathname + url.search,
      });
    }
    return response;
  };

  void (async () => {
    const database = await openDatabase();
    const transaction = database.transaction(WORKSPACE_STORE, "readwrite");
    const store = transaction.objectStore(WORKSPACE_STORE);
    const request = store.get(ACTIVE_WORKSPACE_KEY);
    request.onsuccess = () => {
      const previous = request.result as
        | (OfflineWorkspace & { key: string })
        | undefined;
      store.put({
        key: ACTIVE_WORKSPACE_KEY,
        ...workspace,
        accountKey: account,
        lastOnlineAt: new Date().toISOString(),
        ...(previous?.accountKey === account
          ? {
              snapshotStatus: previous.snapshotStatus,
              lastSnapshotAt: previous.lastSnapshotAt,
              lastSnapshotError: previous.lastSnapshotError,
              lastSuccessfulSyncAt: previous.lastSuccessfulSyncAt,
              ledgerSnapshotGeneration: previous.ledgerSnapshotGeneration,
              ledgerSnapshotTimestamp: previous.ledgerSnapshotTimestamp,
              ledgerSnapshotFormatVersion: previous.ledgerSnapshotFormatVersion,
              ledgerSnapshotCandidateGeneration:
                previous.ledgerSnapshotCandidateGeneration,
            }
          : {}),
      } satisfies OfflineWorkspace & { key: string });
    };
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () =>
        reject(transaction.error ?? new Error("ذخیره فضای آفلاین ناموفق بود."));
    });
  })().catch((error: unknown) => {
    reportOfflineStorageError(error, {
      accountKey: account,
      operation: "save-active-workspace",
    });
  });
}

export async function getActiveOfflineWorkspace() {
  const database = await openDatabase();
  const transaction = database.transaction(WORKSPACE_STORE, "readonly");
  const workspace = await requestResult(
    transaction.objectStore(WORKSPACE_STORE).get(ACTIVE_WORKSPACE_KEY)
  );
  return (workspace as OfflineWorkspace & { key: string } | undefined) ?? null;
}

export async function setOfflineSnapshotStatus(
  account: string,
  status: NonNullable<OfflineWorkspace["snapshotStatus"]>,
  lastSnapshotAt?: string,
  lastSnapshotError?: string | null,
) {
  const database = await openDatabase();
  const transaction = database.transaction(WORKSPACE_STORE, "readwrite");
  const store = transaction.objectStore(WORKSPACE_STORE);
  const request = store.get(ACTIVE_WORKSPACE_KEY);
  request.onsuccess = () => {
    const workspace = request.result as
      | (OfflineWorkspace & { key: string })
      | undefined;
    if (workspace?.accountKey !== account) return;
    store.put({
      ...workspace,
      snapshotStatus: status,
      ...(lastSnapshotAt ? { lastSnapshotAt } : {}),
      ...(lastSnapshotError !== undefined
        ? { lastSnapshotError }
        : status === "pending"
          ? { lastSnapshotError: null }
          : {}),
    });
  };
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("وضعیت دریافت داده‌ها ذخیره نشد."));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("ذخیره وضعیت دریافت داده‌ها لغو شد."));
  });
  window.dispatchEvent(new Event("hirad-offline-snapshot-updated"));
}

export async function setOfflineLastSuccessfulSync(account: string) {
  const database = await openDatabase();
  const transaction = database.transaction(WORKSPACE_STORE, "readwrite");
  const store = transaction.objectStore(WORKSPACE_STORE);
  const request = store.get(ACTIVE_WORKSPACE_KEY);
  request.onsuccess = () => {
    const workspace = request.result as
      | (OfflineWorkspace & { key: string })
      | undefined;
    if (workspace?.accountKey !== account) return;
    store.put({
      ...workspace,
      lastSuccessfulSyncAt: new Date().toISOString(),
    });
  };
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("زمان همگام‌سازی ذخیره نشد."));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("ذخیره زمان همگام‌سازی لغو شد."));
  });
  window.dispatchEvent(new Event("hirad-offline-sync-succeeded"));
}

async function beginLedgerSnapshotGeneration(account: string) {
  const generation = crypto.randomUUID();
  const database = await openDatabase();
  const transaction = database.transaction(WORKSPACE_STORE, "readwrite");
  const store = transaction.objectStore(WORKSPACE_STORE);
  const request = store.get(ACTIVE_WORKSPACE_KEY);
  request.onsuccess = () => {
    const workspace = request.result as
      | (OfflineWorkspace & { key: string })
      | undefined;
    if (!workspace || workspace.accountKey !== account) return;
    store.put({
      ...workspace,
      snapshotStatus: "pending",
      ledgerSnapshotCandidateGeneration: generation,
      lastSnapshotError: null,
    });
  };
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("شروع snapshot دفتر حساب ناموفق بود."));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("شروع snapshot دفتر حساب لغو شد."));
  });
  try {
    const workspace = await getActiveOfflineWorkspace();
    if (
      workspace?.accountKey !== account ||
      workspace.ledgerSnapshotCandidateGeneration !== generation
    ) {
      throw new Error("شروع snapshot دفتر حساب با اجرای هم‌زمان جایگزین شد.");
    }
    console.info("[offline-snapshot-diagnostic]", {
      event: "bootstrap-generation-start",
      candidateGeneration: generation.slice(0, 8),
      previousActiveGeneration:
        workspace.ledgerSnapshotGeneration?.slice(0, 8) ?? null,
      status: workspace.snapshotStatus ?? "missing",
    });
    return {
      generation,
      previousActiveGeneration: workspace.ledgerSnapshotGeneration ?? null,
    };
  } catch (error) {
    const message = error instanceof Error
      ? error.message
      : "Offline snapshot initialization did not complete.";
    try {
      await failLedgerSnapshotGeneration(account, generation, message);
    } catch (statusError) {
      throw new AggregateError(
        [error, statusError],
        "Offline snapshot initialization failed and its status could not be saved.",
        { cause: error },
      );
    }
    throw error;
  }
}

async function publishLedgerSnapshot(account: string, generation: string) {
  const database = await openDatabase();
  const transaction = database.transaction(WORKSPACE_STORE, "readwrite");
  const store = transaction.objectStore(WORKSPACE_STORE);
  const request = store.get(ACTIVE_WORKSPACE_KEY);
  request.onsuccess = () => {
    const workspace = request.result as
      | (OfflineWorkspace & { key: string })
      | undefined;
    if (
      workspace?.accountKey !== account ||
      workspace.ledgerSnapshotCandidateGeneration !== generation
    ) {
      try {
        transaction.abort();
      } catch {
        // The transaction may already have completed or aborted.
      }
      return;
    }
    const capturedAt = new Date().toISOString();
    store.put({
      ...workspace,
      snapshotStatus: "complete",
      lastSnapshotAt: capturedAt,
      lastSnapshotError: null,
      ledgerSnapshotGeneration: generation,
      ledgerSnapshotTimestamp: capturedAt,
      ledgerSnapshotFormatVersion: 2,
      ledgerSnapshotCandidateGeneration: null,
    });
  };
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => {
      console.info("[offline-snapshot-diagnostic]", {
        event: "bootstrap-published",
        activeGeneration: generation.slice(0, 8),
        status: "complete",
      });
      resolve();
    };
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("انتشار snapshot دفتر حساب ناموفق بود."));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("انتشار snapshot دفتر حساب لغو شد."));
  });
  window.dispatchEvent(new Event("hirad-offline-snapshot-updated"));
}

async function failLedgerSnapshotGeneration(
  account: string,
  generation: string,
  message: string,
) {
  const database = await openDatabase();
  const transaction = database.transaction(WORKSPACE_STORE, "readwrite");
  const store = transaction.objectStore(WORKSPACE_STORE);
  const request = store.get(ACTIVE_WORKSPACE_KEY);
  request.onsuccess = () => {
    const workspace = request.result as
      | (OfflineWorkspace & { key: string })
      | undefined;
    if (
      workspace?.accountKey !== account ||
      workspace.ledgerSnapshotCandidateGeneration !== generation
    ) return;
    store.put({
      ...workspace,
      snapshotStatus: "error",
      lastSnapshotError: message,
      ledgerSnapshotCandidateGeneration: null,
    });
  };
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("ذخیره خطای snapshot ناموفق بود."));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("ذخیره خطای snapshot لغو شد."));
  });
  window.dispatchEvent(new Event("hirad-offline-snapshot-updated"));
}

export async function bootstrapOfflineWorkspace(account: string) {
  if (!isOfflineWorkspaceUnlocked(account)) return;
  const activeRun = workspaceBootstrapRuns.get(account);
  if (activeRun) return activeRun;

  const run = performWorkspaceBootstrap(account);
  workspaceBootstrapRuns.set(account, run);
  try {
    await run;
  } finally {
    if (workspaceBootstrapRuns.get(account) === run) {
      workspaceBootstrapRuns.delete(account);
    }
  }
}

async function performWorkspaceBootstrap(account: string) {
  if (!isOfflineWorkspaceUnlocked(account)) return;
  const { generation, previousActiveGeneration } =
    await beginLedgerSnapshotGeneration(account);
  const requireWorkspaceUnlocked = () => {
    if (!isOfflineWorkspaceUnlocked(account)) {
      throw new Error("Offline workspace was locked during snapshot bootstrap.");
    }
  };
  let lastBootstrapTarget = "none";
  let ledgerBootstrapRequestCount = 0;
  const invoiceIds = new Set<string>();
  const invoiceDetailsFetched = new Set<string>();
  const contactIds = new Set<string>();
  const productIds = new Set<string>();
  const returnIds = new Set<string>();
  let expectedContactTotal: number | null = null;
  const datasets: {
    path: string;
    params: Record<string, string>;
    collection: string;
  }[] = [
    { path: "/api/products", params: { includeArchived: "true" }, collection: "products" },
    { path: "/api/contacts", params: { type: "ALL", status: "all" }, collection: "contacts" },
    { path: "/api/invoices", params: { settlement: "all" }, collection: "invoices" },
    { path: "/api/payments", params: {}, collection: "payments" },
    { path: "/api/expenses", params: { status: "ALL" }, collection: "expenses" },
    { path: "/api/backorders", params: {}, collection: "backorders" },
  ];

  const assertResponseWasSaved = (response: Response, url: string) => {
    const failure = responseStorageFailures.get(response);
    if (!failure) return;
    const cause = failure.error;
    const causeMessage = cause instanceof Error
      ? `${cause.name}: ${cause.message}`
      : String(cause);
    throw new Error(
      `Offline response ${url} could not be saved: ${causeMessage}`,
      { cause },
    );
  };
  const bootstrapNetworkFetch = originalFetch;
  const bootstrapFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!bootstrapNetworkFetch) {
      throw new Error("Offline workspace network fetch is not configured.");
    }
    const requestUrl = new URL(
      input instanceof Request ? input.url : String(input),
      window.location.href,
    );
    const cacheUrl = requestUrl.pathname + requestUrl.search;
    if (offlineDiagnosticRoute(requestUrl.pathname)) {
      lastBootstrapTarget = offlineDiagnosticRoute(requestUrl.pathname)!;
      if (requestUrl.pathname.endsWith("/ledger")) {
        ledgerBootstrapRequestCount += 1;
      }
      logOfflineSnapshotDiagnostic("bootstrap-request", requestUrl, {
        generation: generation.slice(0, 8),
      });
    }
    const requestController = new AbortController();
    const sourceSignal =
      init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const abortFromSource = () => requestController.abort(sourceSignal?.reason);
    if (sourceSignal?.aborted) {
      abortFromSource();
    } else {
      sourceSignal?.addEventListener("abort", abortFromSource, { once: true });
    }

    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        requestController.abort();
        reject(new Error("Offline bootstrap request timed out."));
      }, BOOTSTRAP_REQUEST_TIMEOUT_MS);
    });
    const request = (async () => {
      const response = await bootstrapNetworkFetch(input, {
        ...init,
        signal: requestController.signal,
      });
      let cacheResult: "stored" | "not-stored" | "failed" = "not-stored";
      let cacheReason: string | undefined;
      let responseSize: number | undefined;
      if (
        response.ok &&
        response.headers.get("content-type")?.includes("application/json") &&
        isOfflineWorkspaceUnlocked(account)
      ) {
        try {
          const payload: unknown = await response.clone().json();
          responseSize = new TextEncoder()
            .encode(JSON.stringify(payload))
            .byteLength;
          await saveResponse(
            account,
            cacheUrl,
            payload,
            responseSize,
            generation,
          );
          cacheResult = "stored";
        } catch (error) {
          cacheResult = "failed";
          cacheReason = error instanceof Error ? error.name : "unknown-storage-error";
          responseStorageFailures.set(response, { url: cacheUrl, error });
          reportOfflineStorageError(error, {
            accountKey: account,
            operation: "cache-bootstrap-response",
            url: cacheUrl,
          });
        }
      } else {
        cacheReason = !response.ok
          ? "http-response-not-ok"
          : !response.headers.get("content-type")?.includes("application/json")
            ? "non-json-response"
            : "offline-workspace-locked";
      }
      logOfflineSnapshotDiagnostic("bootstrap-cache-write", requestUrl, {
        generation: generation.slice(0, 8),
        result: cacheResult,
        ...(cacheReason ? { reason: cacheReason } : {}),
        ...(responseSize === undefined ? {} : { responseBytes: responseSize }),
        status: response.status,
      });
      return response;
    })();

    try {
      return await Promise.race([request, timeout]);
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
      sourceSignal?.removeEventListener("abort", abortFromSource);
    }
  };
  try {
    await setOfflineSnapshotStatus(account, "pending");
    requireWorkspaceUnlocked();
    const categoriesResponse = await bootstrapFetch("/api/categories", {
      cache: "no-store",
    });
    requireWorkspaceUnlocked();
    assertResponseWasSaved(categoriesResponse, "/api/categories");
    if (!categoriesResponse.ok) {
      throw new Error(`Offline bootstrap failed for /api/categories: ${categoriesResponse.status}`);
    }
    const categoriesPayload: unknown = await categoriesResponse.json();
    if (
      !categoriesPayload ||
      typeof categoriesPayload !== "object" ||
      !Array.isArray((categoriesPayload as { categories?: unknown }).categories)
    ) {
      throw new Error("Invalid offline bootstrap response from /api/categories");
    }
    for (const dataset of datasets) {
      let cursor: string | null = null;
      let pages = 0;
      do {
        const params = new URLSearchParams({
          ...dataset.params,
          limit: "25",
        });
        if (cursor) params.set("cursor", cursor);
        const requestUrl = `${dataset.path}?${params}`;
        const response = await bootstrapFetch(requestUrl, {
          cache: "no-store",
        });
        requireWorkspaceUnlocked();
        assertResponseWasSaved(response, requestUrl);
        if (!response.ok) {
          throw new Error(`Offline bootstrap failed for ${dataset.path}: ${response.status}`);
        }
        const result: unknown = await response.json();
        if (!result || typeof result !== "object" || Array.isArray(result)) {
          throw new Error(`Invalid offline bootstrap response from ${dataset.path}`);
        }
        if (
          !Array.isArray((result as Record<string, unknown>)[dataset.collection]) ||
          !Object.hasOwn(result, "nextCursor")
        ) {
          throw new Error(`Incomplete offline bootstrap response from ${dataset.path}`);
        }
        const records = (result as Record<string, unknown>)[dataset.collection] as unknown[];
        if (dataset.collection === "contacts") {
          const total = (result as { total?: unknown }).total;
          if (
            typeof total !== "number" ||
            !Number.isSafeInteger(total) ||
            total < 0 ||
            (expectedContactTotal !== null && total !== expectedContactTotal)
          ) {
            throw new Error("Offline contact page totals are missing or inconsistent.");
          }
          expectedContactTotal = total;
        }
        if (
          dataset.collection === "invoices" ||
          dataset.collection === "contacts" ||
          dataset.collection === "products"
        ) {
          const ids =
            dataset.collection === "invoices"
              ? invoiceIds
              : dataset.collection === "contacts"
                ? contactIds
                : productIds;
          for (const record of records) {
            if (
              record &&
              typeof record === "object" &&
              !Array.isArray(record) &&
              typeof (record as { id?: unknown }).id === "string"
            ) {
              ids.add((record as { id: string }).id);
            }
          }
        }
        const nextCursor = (result as { nextCursor?: unknown }).nextCursor;
        if (nextCursor !== null && nextCursor !== undefined && typeof nextCursor !== "string") {
          throw new Error(`Invalid pagination cursor from ${dataset.path}`);
        }
        if (dataset.collection === "contacts" && typeof nextCursor === "string") {
          const lastContact = records.at(-1);
          if (
            records.length !== 25 ||
            !lastContact ||
            typeof lastContact !== "object" ||
            Array.isArray(lastContact) ||
            (lastContact as { id?: unknown }).id !== nextCursor
          ) {
            throw new Error("Offline contact page cursor does not match its last contact.");
          }
        }
        cursor = typeof nextCursor === "string" ? nextCursor : null;
        pages += 1;
        if (pages >= 1000 && cursor) {
          throw new Error(`Offline bootstrap page limit reached for ${dataset.path}`);
        }
      } while (cursor);
      if (
        dataset.collection === "contacts" &&
        contactIds.size !== expectedContactTotal
      ) {
        throw new Error("Offline contact pagination did not retrieve the reported total.");
      }
    }

    const fetchedProductDetails = new Set<string>();
    const fetchProductDetails = async (productId: string) => {
      requireWorkspaceUnlocked();
      const detailUrl = `/api/products/${encodeURIComponent(productId)}`;
      const detailResponse = await bootstrapFetch(detailUrl, { cache: "no-store" });
      requireWorkspaceUnlocked();
      assertResponseWasSaved(detailResponse, detailUrl);
      if (!detailResponse.ok) {
        throw new Error(`Offline bootstrap failed for ${detailUrl}: ${detailResponse.status}`);
      }
      const detailResult: unknown = await detailResponse.json();
      const product =
        detailResult &&
        typeof detailResult === "object" &&
        !Array.isArray(detailResult)
          ? (detailResult as Record<string, unknown>).product
          : null;
      if (
        !product ||
        typeof product !== "object" ||
        Array.isArray(product) ||
        (product as { id?: unknown }).id !== productId
      ) {
        throw new Error(`Invalid offline product detail response from ${detailUrl}`);
      }

      const requestUrl = `/api/products/${encodeURIComponent(productId)}/movements`;
      const response = await bootstrapFetch(requestUrl, { cache: "no-store" });
      requireWorkspaceUnlocked();
      assertResponseWasSaved(response, requestUrl);
      if (!response.ok) {
        throw new Error(`Offline bootstrap failed for ${requestUrl}: ${response.status}`);
      }
      const result: unknown = await response.json();
      if (
        !result ||
        typeof result !== "object" ||
        Array.isArray(result) ||
        !Array.isArray((result as Record<string, unknown>).movements)
      ) {
        throw new Error(`Invalid offline bootstrap response from ${requestUrl}`);
      }
      fetchedProductDetails.add(productId);
    };

    for (const productId of productIds) {
      await fetchProductDetails(productId);
      requireWorkspaceUnlocked();
    }

    for (const invoiceId of invoiceIds) {
      requireWorkspaceUnlocked();
      const requestUrl = `/api/invoices/${encodeURIComponent(invoiceId)}`;
      const response = await bootstrapFetch(requestUrl, { cache: "no-store" });
      requireWorkspaceUnlocked();
      assertResponseWasSaved(response, requestUrl);
      if (!response.ok) {
        throw new Error(`Offline bootstrap failed for ${requestUrl}: ${response.status}`);
      }
      const result: unknown = await response.json();
      const invoice =
        result && typeof result === "object" && !Array.isArray(result)
          ? (result as Record<string, unknown>).invoice
          : null;
      if (
        !invoice ||
        typeof invoice !== "object" ||
        Array.isArray(invoice) ||
        (invoice as Record<string, unknown>).id !== invoiceId ||
        !Array.isArray((invoice as Record<string, unknown>).items)
      ) {
        throw new Error(`Invalid offline bootstrap response from ${requestUrl}`);
      }

      const revisionsUrl = `/api/invoices/${encodeURIComponent(invoiceId)}/revisions`;
      const revisionsResponse = await bootstrapFetch(revisionsUrl, { cache: "no-store" });
      requireWorkspaceUnlocked();
      assertResponseWasSaved(revisionsResponse, revisionsUrl);
      if (!revisionsResponse.ok) {
        throw new Error(`Offline bootstrap failed for ${revisionsUrl}: ${revisionsResponse.status}`);
      }
      const revisionsResult: unknown = await revisionsResponse.json();
      if (
        !revisionsResult ||
        typeof revisionsResult !== "object" ||
        Array.isArray(revisionsResult) ||
        !Array.isArray((revisionsResult as Record<string, unknown>).revisions)
      ) {
        throw new Error(`Invalid offline revision response from ${revisionsUrl}`);
      }
      invoiceDetailsFetched.add(invoiceId);
    }

    const fetchContactPages = async (
      contactId: string,
      endpoint: "ledger" | "invoices",
      collection: "entries" | "invoices",
      baseParams: Record<string, string>,
    ) => {
      let cursor: string | null = null;
      let pages = 0;
      const pageRecords: Array<{
        cursor: string | null;
        nextCursor: string | null;
        payload: Record<string, unknown>;
      }> = [];
      do {
        const requestedCursor = cursor;
        const params = new URLSearchParams(baseParams);
        if (cursor) params.set("cursor", cursor);
        const requestUrl =
          `/api/contacts/${encodeURIComponent(contactId)}/${endpoint}?${params}`;
        const response = await bootstrapFetch(requestUrl, { cache: "no-store" });
        requireWorkspaceUnlocked();
        assertResponseWasSaved(response, requestUrl);
        if (!response.ok) {
          throw new Error(`Offline bootstrap failed for ${requestUrl}: ${response.status}`);
        }
        const result: unknown = await response.json();
        if (
          !result ||
          typeof result !== "object" ||
          Array.isArray(result) ||
          !Array.isArray((result as Record<string, unknown>)[collection]) ||
          !Object.hasOwn(result, "nextCursor")
        ) {
          throw new Error(`Incomplete offline bootstrap response from ${requestUrl}`);
        }
        const nextCursor = (result as { nextCursor?: unknown }).nextCursor;
        if (nextCursor !== null && nextCursor !== undefined && typeof nextCursor !== "string") {
          throw new Error(`Invalid pagination cursor from ${requestUrl}`);
        }
        cursor = typeof nextCursor === "string" ? nextCursor : null;
        pageRecords.push({
          cursor: requestedCursor,
          nextCursor: cursor,
          payload: result as Record<string, unknown>,
        });
        if (endpoint === "invoices") {
          for (const invoice of (result as { invoices: unknown[] }).invoices) {
            if (
              invoice &&
              typeof invoice === "object" &&
              !Array.isArray(invoice) &&
              typeof (invoice as { id?: unknown }).id === "string"
            ) {
              invoiceIds.add((invoice as { id: string }).id);
            }
          }
        }
        pages += 1;
        if (pages >= 1000 && cursor) {
          throw new Error(`Offline bootstrap page limit reached for ${requestUrl}`);
        }
      } while (cursor);

      if (endpoint === "ledger") {
        const ledgerValidation = validateOfflineLedgerPageChain(
          pageRecords.map((page) => {
            const payload = page.payload;
            const summary = payload.summary as
              | { transactionCount?: unknown }
              | undefined;
            return {
              cursor: page.cursor,
              nextCursor: page.nextCursor,
              entries: (payload.entries as unknown[]) ?? [],
              transactionCount: summary?.transactionCount,
            };
          }),
          {
            pageSize: 50,
            requireTransactionCount: true,
            requireCanonicalEntries: true,
          },
        );
        if (!ledgerValidation.complete) {
          throw new Error(
            `Offline ledger pages for contact ${contactId} are incomplete: ${ledgerValidation.message}`,
          );
        }
        let expectedAvailableCredit: string | null = null;
        for (const page of pageRecords) {
          const contact = page.payload.contact;
          const summary = page.payload.summary as
            | { transactionCount?: unknown }
            | undefined;
          const customerCredit = page.payload.customerCredit as
            | { availableAmount?: unknown }
            | undefined;
          if (
            !contact ||
            typeof contact !== "object" ||
            (contact as { id?: unknown }).id !== contactId ||
            !summary ||
            !customerCredit ||
            typeof customerCredit.availableAmount !== "string"
          ) {
            throw new Error(
              `Offline ledger dependencies for contact ${contactId} are incomplete.`,
            );
          }
          try {
            if (BigInt(customerCredit.availableAmount) < 0n) {
              throw new Error("negative available credit");
            }
          } catch {
            throw new Error(
              `Offline customer credit for contact ${contactId} is invalid.`,
            );
          }
          if (
            expectedAvailableCredit !== null &&
            expectedAvailableCredit !== customerCredit.availableAmount
          ) {
            throw new Error(
              `Offline customer credit changed across pages for contact ${contactId}.`,
            );
          }
          expectedAvailableCredit = customerCredit.availableAmount;
        }
      } else {
        const invoiceValidation = validateOfflineContactInvoicePageChain(
          pageRecords.map((page) => ({
            cursor: page.cursor,
            nextCursor: page.nextCursor,
            invoices: (page.payload.invoices as unknown[]) ?? [],
          })),
          Number(baseParams.limit ?? "50"),
        );
        if (!invoiceValidation.complete) {
          throw new Error(
            `Offline invoice pages for contact ${contactId} are incomplete: ${invoiceValidation.message}`,
          );
        }
      }
      return pageRecords.map((page) => page.payload);
    };

    for (const contactId of contactIds) {
      requireWorkspaceUnlocked();
      await fetchContactPages(contactId, "ledger", "entries", { limit: "50" });
      await fetchContactPages(
        contactId,
        "invoices",
        "invoices",
        { limit: "50", settlement: "all" },
      );
    }

    for (const invoiceId of invoiceIds) {
      if (invoiceDetailsFetched.has(invoiceId)) continue;
      requireWorkspaceUnlocked();
      const requestUrl = `/api/invoices/${encodeURIComponent(invoiceId)}`;
      const response = await bootstrapFetch(requestUrl, { cache: "no-store" });
      requireWorkspaceUnlocked();
      assertResponseWasSaved(response, requestUrl);
      if (!response.ok) {
        throw new Error(`Offline bootstrap failed for ${requestUrl}: ${response.status}`);
      }
      const result: unknown = await response.json();
      const invoice =
        result && typeof result === "object" && !Array.isArray(result)
          ? (result as Record<string, unknown>).invoice
          : null;
      if (
        !invoice ||
        typeof invoice !== "object" ||
        Array.isArray(invoice) ||
        (invoice as Record<string, unknown>).id !== invoiceId ||
        !Array.isArray((invoice as Record<string, unknown>).items)
      ) {
        throw new Error(`Invalid offline bootstrap response from ${requestUrl}`);
      }
      const revisionsUrl = `/api/invoices/${encodeURIComponent(invoiceId)}/revisions`;
      const revisionsResponse = await bootstrapFetch(revisionsUrl, {
        cache: "no-store",
      });
      requireWorkspaceUnlocked();
      assertResponseWasSaved(revisionsResponse, revisionsUrl);
      if (!revisionsResponse.ok) {
        throw new Error(
          `Offline bootstrap failed for ${revisionsUrl}: ${revisionsResponse.status}`,
        );
      }
      const revisionsResult: unknown = await revisionsResponse.json();
      if (
        !revisionsResult ||
        typeof revisionsResult !== "object" ||
        Array.isArray(revisionsResult) ||
        !Array.isArray((revisionsResult as Record<string, unknown>).revisions)
      ) {
        throw new Error(`Invalid offline revision response from ${revisionsUrl}`);
      }
      invoiceDetailsFetched.add(invoiceId);
    }

    const needsReviewResponse = await bootstrapFetch("/api/products/needs-review", {
      cache: "no-store",
    });
    requireWorkspaceUnlocked();
    assertResponseWasSaved(needsReviewResponse, "/api/products/needs-review");
    if (!needsReviewResponse.ok) {
      throw new Error(
        `Offline bootstrap failed for needs-review: ${needsReviewResponse.status}`,
      );
    }
    const needsReviewResult: unknown = await needsReviewResponse.json();
    const needsReviewData =
      needsReviewResult &&
      typeof needsReviewResult === "object" &&
      !Array.isArray(needsReviewResult)
        ? needsReviewResult as Record<string, unknown>
        : null;
    const needsReviewCounts =
      needsReviewData?.counts &&
      typeof needsReviewData.counts === "object" &&
      !Array.isArray(needsReviewData.counts)
        ? needsReviewData.counts as Record<string, unknown>
        : null;
    if (
      !needsReviewData ||
      !Array.isArray(needsReviewData.lowStock) ||
      !Array.isArray(needsReviewData.backorderGroups) ||
      !needsReviewCounts ||
      ![
        "lowStockActive",
        "lowStockArchived",
        "backorderActive",
        "backorderArchived",
        "needsReviewActive",
      ].every((key) =>
        typeof needsReviewCounts[key] === "number" &&
        Number.isSafeInteger(needsReviewCounts[key]) &&
        (needsReviewCounts[key] as number) >= 0
      )
    ) {
      throw new Error("Invalid offline bootstrap response from /api/products/needs-review");
    }

    for (const entry of [
      ...needsReviewData.lowStock,
      ...needsReviewData.backorderGroups,
    ]) {
      const product =
        entry &&
        typeof entry === "object" &&
        !Array.isArray(entry)
          ? (entry as Record<string, unknown>).product
          : null;
      const productId =
        product &&
        typeof product === "object" &&
        !Array.isArray(product)
          ? (product as { id?: unknown }).id
          : null;
      if (typeof productId !== "string" || !productId) {
        throw new Error("Invalid product reference in /api/products/needs-review");
      }
      if (!fetchedProductDetails.has(productId)) {
        await fetchProductDetails(productId);
        requireWorkspaceUnlocked();
      }
    }

    let returnCursor: string | null = null;
    let returnPages = 0;
    const returnRecords: unknown[] = [];
    do {
      const params = new URLSearchParams({ type: "ALL", limit: "100" });
      if (returnCursor) params.set("cursor", returnCursor);
      const requestUrl = `/api/returns?${params}`;
      const returnsResponse = await bootstrapFetch(requestUrl, { cache: "no-store" });
      requireWorkspaceUnlocked();
      assertResponseWasSaved(returnsResponse, requestUrl);
      if (!returnsResponse.ok) {
        throw new Error(`Offline bootstrap failed for ${requestUrl}: ${returnsResponse.status}`);
      }
      const returnsResult: unknown = await returnsResponse.json();
      if (
        !returnsResult ||
        typeof returnsResult !== "object" ||
        Array.isArray(returnsResult) ||
        !Array.isArray((returnsResult as Record<string, unknown>).returns) ||
        !Object.hasOwn(returnsResult, "nextCursor")
      ) {
        throw new Error(`Incomplete offline bootstrap response from ${requestUrl}`);
      }
      const pageRecords = (returnsResult as { returns: unknown[] }).returns;
      returnRecords.push(...pageRecords);
      for (const record of pageRecords) {
        if (
          record &&
          typeof record === "object" &&
          !Array.isArray(record) &&
          typeof (record as { id?: unknown }).id === "string" &&
          ((record as { type?: unknown }).type === "SALE" ||
            (record as { type?: unknown }).type === "PURCHASE")
        ) {
          returnIds.add((record as { id: string }).id);
        }
      }
      const nextCursor = (returnsResult as { nextCursor?: unknown }).nextCursor;
      if (nextCursor !== null && nextCursor !== undefined && typeof nextCursor !== "string") {
        throw new Error(`Invalid pagination cursor from ${requestUrl}`);
      }
      returnCursor = typeof nextCursor === "string" ? nextCursor : null;
      returnPages += 1;
      if (returnPages >= 1000 && returnCursor) {
        throw new Error("Offline bootstrap page limit reached for /api/returns");
      }
    } while (returnCursor);

    for (const returnId of returnIds) {
      const returnRecord = returnRecords.find(
        (record) =>
          record &&
          typeof record === "object" &&
          (record as { id?: unknown }).id === returnId,
      ) as { type?: unknown } | undefined;
      if (!returnRecord || (returnRecord.type !== "SALE" && returnRecord.type !== "PURCHASE")) {
        throw new Error("Invalid return record in offline snapshot.");
      }
      const requestUrl =
        `/api/returns/${encodeURIComponent(returnId)}?type=${returnRecord.type}`;
      const response = await bootstrapFetch(requestUrl, { cache: "no-store" });
      requireWorkspaceUnlocked();
      assertResponseWasSaved(response, requestUrl);
      if (!response.ok) {
        throw new Error(`Offline bootstrap failed for ${requestUrl}: ${response.status}`);
      }
      const result: unknown = await response.json();
      const returnDetail =
        result &&
        typeof result === "object" &&
        !Array.isArray(result)
          ? (result as Record<string, unknown>).return
          : null;
      if (
        !returnDetail ||
        typeof returnDetail !== "object" ||
        Array.isArray(returnDetail) ||
        (returnDetail as { id?: unknown }).id !== returnId ||
        (returnDetail as { type?: unknown }).type !== returnRecord.type ||
        !Array.isArray((returnDetail as { items?: unknown }).items) ||
        !Array.isArray((returnDetail as { payments?: unknown }).payments)
      ) {
        throw new Error(`Invalid offline return detail response from ${requestUrl}`);
      }
    }

    const dashboardResponse = await bootstrapFetch("/api/dashboard", { cache: "no-store" });
    requireWorkspaceUnlocked();
    assertResponseWasSaved(dashboardResponse, "/api/dashboard");
    if (!dashboardResponse.ok) {
      throw new Error(`Offline bootstrap failed for dashboard: ${dashboardResponse.status}`);
    }
    await dashboardResponse.json();

    const reportsResponse = await bootstrapFetch("/api/reports?", { cache: "no-store" });
    requireWorkspaceUnlocked();
    assertResponseWasSaved(reportsResponse, "/api/reports");
    if (!reportsResponse.ok) {
      throw new Error(`Offline bootstrap failed for reports: ${reportsResponse.status}`);
    }
    const reportsResult: unknown = await reportsResponse.json();
    if (
      !reportsResult ||
      typeof reportsResult !== "object" ||
      Array.isArray(reportsResult) ||
      !Array.isArray((reportsResult as Record<string, unknown>).monthlyPerformance)
    ) {
      throw new Error("Invalid offline bootstrap response from /api/reports");
    }
    const reportMonths = (reportsResult as {
      monthlyPerformance: { month?: unknown }[];
    }).monthlyPerformance;
    for (const item of reportMonths) {
      if (typeof item.month !== "string" || !/^\d{4}-\d{2}$/.test(item.month)) {
        throw new Error("Invalid month in offline report snapshot.");
      }
      const [year, month] = item.month.split("-").map(Number);
      const from = new Date(Date.UTC(year, month - 1, 1));
      const to = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));
      const params = new URLSearchParams({
        from: from.toISOString(),
        to: to.toISOString(),
      });
      const requestUrl = `/api/reports?${params}`;
      const response = await bootstrapFetch(requestUrl, { cache: "no-store" });
      requireWorkspaceUnlocked();
      assertResponseWasSaved(response, requestUrl);
      if (!response.ok) {
        throw new Error(`Offline bootstrap failed for ${requestUrl}: ${response.status}`);
      }
      const result: unknown = await response.json();
      if (
        !result ||
        typeof result !== "object" ||
        Array.isArray(result) ||
        !Array.isArray((result as Record<string, unknown>).productPerformance)
      ) {
        throw new Error(`Invalid offline report detail response from ${requestUrl}`);
      }
    }

    await publishLedgerSnapshot(account, generation);
    console.info("[offline-snapshot-diagnostic]", {
      event: "bootstrap-coverage",
      generation: generation.slice(0, 8),
      ledgerBootstrapRequestCount,
    });
  } catch (error) {
    console.info("[offline-snapshot-diagnostic]", {
      event: "bootstrap-failed",
      candidateGeneration: generation.slice(0, 8),
      previousActiveGeneration: previousActiveGeneration?.slice(0, 8) ?? null,
      lastTargetStage: lastBootstrapTarget,
      ledgerBootstrapRequestCount,
      errorType: error instanceof Error ? error.name : "unknown",
    });
    try {
      const message =
        error instanceof Error
          ? error.message
          : "دریافت کامل اطلاعات آفلاین ناموفق بود.";
      await failLedgerSnapshotGeneration(account, generation, message);
    } catch (statusError) {
      throw new AggregateError(
        [error, statusError],
        "Offline bootstrap failed and its error status could not be saved.",
        { cause: error },
      );
    }
    throw error;
  }
}

export async function getCachedApiResponses(account: string) {
  const key = await getAccountEncryptionKey(account);
  const database = await openDatabase();
  const transaction = database.transaction(RESPONSE_STORE, "readonly");
  const responses = await requestResult(
    transaction.objectStore(RESPONSE_STORE).index("accountKey").getAll(account)
  );
  return Promise.all(
    (responses as CachedApiResponse[])
      .sort((left, right) => left.savedAt.localeCompare(right.savedAt))
      .map(async (response) => {
        const plaintext = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: new Uint8Array(response.iv) },
          key,
          response.ciphertext
        );
        return {
          ...response,
          payload: JSON.parse(new TextDecoder().decode(plaintext)) as unknown,
        } satisfies DecryptedCachedApiResponse;
      })
  );
}

export function getOfflineAccountKey(userId: string, businessId: string) {
  return accountKey(userId, businessId);
}

export async function enqueueOfflineOperation<T>(
  account: string,
  operation: {
    entityType: string;
    entityId: string;
    dependsOnOperationIds?: string[];
    idempotencyKey: string;
    payload: T;
  }
) {
  const authorization = offlineAuthorizations.get(account);
  if (!isValidOfflineAuthorization(authorization, account)) {
    throw new Error("مجوز آفلاین معتبر نیست؛ عملیات محلی مجاز نیست.");
  }
  if (
    !authorization?.permissions.createOfflineRecords ||
    !["invoice", "contact", "payment", "expense"].includes(operation.entityType)
  ) {
    throw new Error("این عملیات در حالت آفلاین مجاز نیست.");
  }
  const payload = operation.payload as { path?: unknown; method?: unknown };
  const allowedPaths: Record<string, string> = {
    invoice: "/api/invoices",
    contact: "/api/contacts",
    payment: "/api/payments",
    expense: "/api/expenses",
  };
  if (
    payload.path !== allowedPaths[operation.entityType] ||
    payload.method !== "POST"
  ) {
    throw new Error("این مسیر عملیات در صف آفلاین مجاز نیست.");
  }
  const key = await getAccountEncryptionKey(account);
  const keyId = encryptionKeyIds.get(account);
  if (!keyId) throw new Error("نسخه کلید محلی مشخص نیست؛ برای حفظ عملیات، ذخیره در صف متوقف شد.");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(JSON.stringify(operation.payload))
  );
  const now = new Date().toISOString();
  const record: OfflineOutboxOperation = {
    operationId: operation.idempotencyKey,
    accountKey: account,
    entityType: operation.entityType,
    entityId: operation.entityId,
    dependsOnOperationIds: operation.dependsOnOperationIds ?? [],
    idempotencyKey: operation.idempotencyKey,
    iv: iv.buffer,
    ciphertext,
    status: "pending",
    attempts: 0,
    nextAttemptAt: now,
    lastError: null,
    createdAt: now,
    updatedAt: now,
    serverId: null,
    serverNumber: null,
  };
  const database = await openDatabase();
  const transaction = database.transaction([KEY_STORE, OUTBOX_STORE], "readwrite");
  const keyRequest = transaction.objectStore(KEY_STORE).get(account);
  keyRequest.onsuccess = () => {
    if (!isWrappedKeyRecord(keyRequest.result) || keyRequest.result.keyId !== keyId) {
      transaction.abort();
      return;
    }
    transaction.objectStore(OUTBOX_STORE).add(record);
  };
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("ذخیره عملیات آفلاین ناموفق بود."));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("ذخیره عملیات آفلاین لغو شد."));
  });
  window.dispatchEvent(new Event("hirad-offline-outbox-updated"));
  return record.operationId;
}

export async function getOfflineOutboxOperations(account: string) {
  const key = await getAccountEncryptionKey(account);
  const database = await openDatabase();
  const transaction = database.transaction(OUTBOX_STORE, "readonly");
  const records = (await requestResult(
    transaction.objectStore(OUTBOX_STORE).index("accountKey").getAll(account)
  )) as OfflineOutboxOperation[];
  return Promise.all(
    records
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
      .map(async (record): Promise<DecryptedOfflineOutboxOperation> => {
        const plaintext = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: new Uint8Array(record.iv) },
          key,
          record.ciphertext
        );
        return {
          ...record,
          payload: JSON.parse(new TextDecoder().decode(plaintext)) as unknown,
        };
      })
  );
}

export async function getOfflineDependencyOperationIds(
  account: string,
  entityIds: Array<string | null | undefined>,
) {
  const wantedIds = new Set(entityIds.filter((id): id is string => Boolean(id)));
  if (!wantedIds.size) return [];
  const operations = await getOfflineOutboxOperations(account);
  return operations
    .filter((operation) => wantedIds.has(operation.entityId))
    .map((operation) => operation.operationId);
}

export async function updateOfflineOutboxOperation(
  operationId: string,
  account: string,
  update: Partial<
    Pick<
      OfflineOutboxOperation,
      | "status"
      | "attempts"
      | "nextAttemptAt"
      | "lastError"
      | "serverId"
      | "serverNumber"
    >
  >
) {
  const database = await openDatabase();
  const transaction = database.transaction(OUTBOX_STORE, "readwrite");
  const store = transaction.objectStore(OUTBOX_STORE);
  const request = store.get(operationId);
  request.onsuccess = () => {
    const operation = request.result as OfflineOutboxOperation | undefined;
    if (!operation || operation.accountKey !== account) return;
    store.put({ ...operation, ...update, updatedAt: new Date().toISOString() });
  };
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("به‌روزرسانی وضعیت عملیات ناموفق بود."));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("به‌روزرسانی وضعیت عملیات لغو شد."));
  });
  window.dispatchEvent(new Event("hirad-offline-outbox-updated"));
}

export async function claimOfflineOutboxOperation(
  operationId: string,
  account: string,
  now: Date
) {
  const database = await openDatabase();
  const transaction = database.transaction(OUTBOX_STORE, "readwrite");
  const store = transaction.objectStore(OUTBOX_STORE);
  const request = store.get(operationId);
  let claimed = false;
  request.onsuccess = () => {
    const operation = request.result as OfflineOutboxOperation | undefined;
    if (!operation || operation.accountKey !== account) return;
    const staleSending =
      operation.status === "syncing" &&
      now.getTime() - Date.parse(operation.updatedAt) > 2 * 60 * 1000;
    const ready = operation.status === "pending" && Date.parse(operation.nextAttemptAt) <= now.getTime();
    if (!ready && !staleSending) return;
    claimed = true;
    store.put({
      ...operation,
      status: "syncing",
      updatedAt: now.toISOString(),
    } satisfies OfflineOutboxOperation);
  };
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("دریافت عملیات صف ناموفق بود."));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("دریافت عملیات صف لغو شد."));
  });
  if (claimed) window.dispatchEvent(new Event("hirad-offline-outbox-updated"));
  return claimed;
}

export async function removeOfflineOutboxOperation(
  operationId: string,
  account: string,
  notify = true
) {
  const database = await openDatabase();
  const transaction = database.transaction(OUTBOX_STORE, "readwrite");
  const store = transaction.objectStore(OUTBOX_STORE);
  const request = store.index("accountKey").getAll(account);
  request.onsuccess = () => {
    const operations = request.result as OfflineOutboxOperation[];
    const operation = operations.find((entry) => entry.operationId === operationId);
    if (!operation) return;
    const hasPendingDependents = operations.some(
      (entry) =>
        entry.status !== "synced" &&
        entry.dependsOnOperationIds?.includes(operationId),
    );
    if (!hasPendingDependents) store.delete(operationId);
  };
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("پاک‌سازی عملیات همگام‌شده ناموفق بود."));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("پاک‌سازی عملیات همگام‌شده لغو شد."));
  });
  if (notify) window.dispatchEvent(new Event("hirad-offline-outbox-updated"));
}

export async function getCachedEndpointPayloads(account: string, endpoint: string) {
  const responses = await getCachedApiResponses(account);
  const workspace = await getActiveOfflineWorkspace();
  const activeGeneration =
    workspace?.accountKey === account &&
    hasCompleteLedgerSnapshot(workspace, account)
      ? workspace.ledgerSnapshotGeneration
      : null;
  const snapshotResponses = activeGeneration
    ? responses.filter((response) =>
        response.snapshotGeneration === activeGeneration &&
        new URL(response.url, window.location.origin).pathname === endpoint &&
        response.key === snapshotResponseKey(
          account,
          activeGeneration,
          response.url,
        )
      )
    : [];
  const selectedResponses = snapshotResponses.length > 0
    ? snapshotResponses
    : responses.filter((response) =>
        response.key === `${account}|${response.url}` &&
        new URL(response.url, window.location.origin).pathname === endpoint
      );
  return selectedResponses
    .sort((left, right) => left.savedAt.localeCompare(right.savedAt))
    .map((response) => response.payload);
}

export async function getCachedEndpointCollection(
  account: string,
  endpoint: string,
  collection: string
) {
  const payloads = await getCachedEndpointPayloads(account, endpoint);
  const records = new Map<string, Record<string, unknown>>();
  for (const payload of payloads) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) continue;
    const values = (payload as Record<string, unknown>)[collection];
    if (!Array.isArray(values)) continue;
    for (const value of values) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const record = value as Record<string, unknown>;
      if (typeof record.id === "string") records.set(record.id, record);
    }
  }
  return [...records.values()];
}
