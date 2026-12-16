import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { configureDevelopmentDatabaseEnvironment } from "../scripts/development-database-env.mjs";

const originalDirectory = process.cwd();
const originalEnvironment = Object.fromEntries(
  [
    "NODE_ENV",
    "HIRAD_DATABASE_ENV",
    "DATABASE_URL",
    "DIRECT_URL",
    "HIRAD_TEST_DATABASE_URL",
    "HIRAD_TEST_DATA_DIRECTORY",
    "VERCEL",
    "VERCEL_ENV",
  ].map((key) => [key, process.env[key]]),
);

function inTemporaryDirectory(
  callback,
  { development = true, sameTarget = false, sameSupabaseProject = false } = {},
) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "hirad-db-env-"));
  const productionPooler = "postgresql://postgres.prodref:secret@aws-0-region.pooler.supabase.com:5432/postgres";
  const productionDirect = "postgresql://postgres:secret@db.prodref.supabase.co:5432/postgres";
  writeFileSync(
    path.join(directory, ".env"),
    `DATABASE_URL="${productionPooler}"\nDIRECT_URL="${productionDirect}"\n`,
  );
  if (development) {
    const developmentPooler = sameTarget
      ? productionPooler
      : sameSupabaseProject
        ? "postgresql://postgres.prodref:secret@aws-0-region.pooler.supabase.com:6543/postgres?pgbouncer=true"
        : "postgresql://postgres.devref:secret@aws-0-region.pooler.supabase.com:6543/postgres";
    const developmentDirect = sameTarget
      ? productionDirect
      : sameSupabaseProject
        ? productionDirect
        : "postgresql://postgres:secret@db.devref.supabase.co:5432/postgres";
    writeFileSync(
      path.join(directory, ".env.development.local"),
      `HIRAD_DATABASE_ENV=development\nDATABASE_URL="${developmentPooler}"\nDIRECT_URL="${developmentDirect}"\n`,
    );
  }
  process.chdir(directory);
  try {
    return callback();
  } finally {
    process.chdir(originalDirectory);
    rmSync(directory, { recursive: true, force: true });
  }
}

function restoreEnvironment() {
  for (const [key, value] of Object.entries(originalEnvironment)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function configureTestDatabase(directory) {
  const dataDirectory = mkdtempSync(
    path.join(directory, "hirad-accounting-pg-test-"),
  );
  const databaseName = "hirad_test_unit";
  const port = 55439;
  writeFileSync(path.join(dataDirectory, "PG_VERSION"), "17\n");
  writeFileSync(
    path.join(dataDirectory, "hirad-test-cluster.marker"),
    `${databaseName}:${port}\n`,
  );
  writeFileSync(
    path.join(dataDirectory, "postmaster.pid"),
    `1234\n${dataDirectory}\n1700000000\n${port}\n${dataDirectory}\n127.0.0.1\n`,
  );
  process.env.HIRAD_DATABASE_ENV = "test";
  process.env.HIRAD_TEST_DATABASE_URL =
    `postgresql://hirad_test_admin:test-only@127.0.0.1:${port}/${databaseName}`;
  process.env.HIRAD_TEST_DATA_DIRECTORY = dataDirectory;
  return { dataDirectory, databaseName, port };
}

test("development config allows DATABASE_URL and DIRECT_URL to target different projects", () => {
  restoreEnvironment();
  inTemporaryDirectory(() => {
    const envPath = path.join(process.cwd(), ".env.development.local");
    const contents = readFileSync(envPath, "utf8").replace(
      /^DIRECT_URL=.*$/m,
      'DIRECT_URL="postgresql://postgres.directref@db.directref.supabase.co:5432/postgres"',
    );
    writeFileSync(envPath, contents);
    configureDevelopmentDatabaseEnvironment();
    assert.equal(process.env.HIRAD_DATABASE_ENV, "development");
    assert.match(process.env.DATABASE_URL, /devref/);
    assert.match(process.env.DIRECT_URL, /directref/);
  });
  restoreEnvironment();
});

test("development config refuses missing local env and production-equivalent targets", () => {
  restoreEnvironment();
  inTemporaryDirectory(
    () => assert.throws(configureDevelopmentDatabaseEnvironment, /Missing \.env\.development\.local/),
    { development: false },
  );
  restoreEnvironment();
  inTemporaryDirectory(
    () => assert.throws(
      configureDevelopmentDatabaseEnvironment,
      /same database target or Supabase project as \.env/,
    ),
    { sameTarget: true },
  );
  restoreEnvironment();
});

test("development config refuses the same Supabase project across pooler endpoints", () => {
  restoreEnvironment();
  inTemporaryDirectory(
    () => assert.throws(
      configureDevelopmentDatabaseEnvironment,
      /same database target or Supabase project as \.env/,
    ),
    { sameSupabaseProject: true },
  );
  restoreEnvironment();
});

test("test database mode only accepts a separately marked local PostgreSQL cluster", () => {
  restoreEnvironment();
  inTemporaryDirectory(() => {
    const target = configureTestDatabase(process.cwd());
    configureDevelopmentDatabaseEnvironment();
    assert.equal(process.env.DATABASE_URL, process.env.HIRAD_TEST_DATABASE_URL);
    assert.equal(process.env.DIRECT_URL, process.env.HIRAD_TEST_DATABASE_URL);

    process.env.DATABASE_URL =
      "postgresql://postgres.live:secret@db.prodref.supabase.co:5432/postgres";
    assert.throws(
      configureDevelopmentDatabaseEnvironment,
      /DATABASE_URL conflicts with the explicit isolated test target/,
    );

    process.env.DATABASE_URL = process.env.HIRAD_TEST_DATABASE_URL;
    process.env.HIRAD_TEST_DATABASE_URL =
      `postgresql://hirad_test_admin:test-only@localhost:${target.port}/${target.databaseName}`;
    assert.throws(
      configureDevelopmentDatabaseEnvironment,
      /not a permitted isolated test target/,
    );

  });
  restoreEnvironment();
});

test("Prisma generate replaces inherited database URLs with non-routable placeholders", () => {
  restoreEnvironment();
  process.env.DATABASE_URL =
    "postgresql://postgres.devref:secret@aws-0-region.pooler.supabase.com:6543/postgres";
  process.env.DIRECT_URL =
    "postgresql://postgres:secret@db.devref.supabase.co:5432/postgres";
  inTemporaryDirectory(
    () => {
      configureDevelopmentDatabaseEnvironment({ command: "generate" });
      assert.equal(process.env.HIRAD_DATABASE_ENV, undefined);
      assert.equal(
        process.env.DATABASE_URL,
        "postgresql://prisma:generate-only@127.0.0.1:5432/prisma_generate",
      );
      assert.equal(process.env.DIRECT_URL, process.env.DATABASE_URL);
      assert.doesNotMatch(process.env.DATABASE_URL, /prodref/);
      assert.doesNotMatch(process.env.DATABASE_URL, /devref/);
    },
    { development: false },
  );
  restoreEnvironment();
});

test("production Prisma generate requires production marker but needs no DB URL", () => {
  restoreEnvironment();
  process.env.NODE_ENV = "production";
  assert.throws(
    () => configureDevelopmentDatabaseEnvironment({ command: "generate" }),
    /HIRAD_DATABASE_ENV=production/,
  );
  restoreEnvironment();

  process.env.NODE_ENV = "production";
  process.env.HIRAD_DATABASE_ENV = "production";
  inTemporaryDirectory(
    () => {
      configureDevelopmentDatabaseEnvironment({ command: "generate" });
      assert.equal(process.env.HIRAD_DATABASE_ENV, "production");
      assert.equal(
        process.env.DATABASE_URL,
        "postgresql://prisma:generate-only@127.0.0.1:5432/prisma_generate",
      );
      assert.equal(process.env.DIRECT_URL, process.env.DATABASE_URL);
    },
    { development: false },
  );
  restoreEnvironment();
});

test("Vercel production requires its marker even if NODE_ENV is unset", () => {
  restoreEnvironment();
  process.env.VERCEL = "1";
  process.env.VERCEL_ENV = "production";
  inTemporaryDirectory(
    () => {
      assert.throws(
        () => configureDevelopmentDatabaseEnvironment({ command: "generate" }),
        /HIRAD_DATABASE_ENV=production/,
      );
      process.env.HIRAD_DATABASE_ENV = "production";
      configureDevelopmentDatabaseEnvironment({ command: "generate" });
      assert.equal(process.env.HIRAD_DATABASE_ENV, "production");
      assert.equal(
        process.env.DIRECT_URL,
        "postgresql://prisma:generate-only@127.0.0.1:5432/prisma_generate",
      );
    },
    { development: false },
  );
  restoreEnvironment();
});

test("production Prisma operations require injected URLs and do not load .env", () => {
  restoreEnvironment();
  process.env.NODE_ENV = "production";
  process.env.HIRAD_DATABASE_ENV = "production";
  inTemporaryDirectory(() => {
    assert.throws(
      () => configureDevelopmentDatabaseEnvironment({ command: "migrate" }),
      /DATABASE_URL to be provided explicitly/,
    );
    process.env.DATABASE_URL =
      "postgresql://postgres.live:secret@aws-0-region.pooler.supabase.com:6543/postgres";
    process.env.DIRECT_URL =
      "postgresql://postgres:secret@db.live.supabase.co:5432/postgres";
    configureDevelopmentDatabaseEnvironment({ command: "migrate" });
    assert.match(process.env.DATABASE_URL, /live/);
    assert.match(process.env.DIRECT_URL, /live/);
    assert.doesNotMatch(process.env.DATABASE_URL, /prodref/);
  }, { development: false });
  restoreEnvironment();
});

test("production Prisma config requires an explicit production marker", () => {
  restoreEnvironment();
  process.env.NODE_ENV = "production";
  assert.throws(
    () => configureDevelopmentDatabaseEnvironment(),
    /HIRAD_DATABASE_ENV=production/,
  );
  restoreEnvironment();
});
