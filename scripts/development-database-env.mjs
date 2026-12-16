import { readFileSync } from "node:fs";
import { config as loadDotEnv, parse as parseDotEnv } from "dotenv";
import { tmpdir } from "node:os";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";

const developmentEnvPath = ".env.development.local";
const dotenvOptions = { quiet: true };

function readEnvFile(path) {
  try {
    return parseDotEnv(readFileSync(path));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function databaseIdentity(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") return null;
    return JSON.stringify([
      url.protocol,
      url.hostname.toLowerCase(),
      url.port || "5432",
      url.pathname,
      decodeURIComponent(url.username),
    ]);
  } catch {
    return null;
  }
}

function supabaseProjectIdentity(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") return null;

    const usernameProject = decodeURIComponent(url.username).match(/^postgres\.([a-z0-9]+)$/i);
    if (usernameProject) return usernameProject[1].toLowerCase();

    const hostProject = url.hostname.match(/^db\.([a-z0-9]+)\.supabase\.co$/i);
    return hostProject ? hostProject[1].toLowerCase() : null;
  } catch {
    return null;
  }
}

function sameDatabaseTarget(first, second) {
  const firstIdentity = databaseIdentity(first);
  const secondIdentity = databaseIdentity(second);
  if (firstIdentity && firstIdentity === secondIdentity) return true;

  const firstProject = supabaseProjectIdentity(first);
  return Boolean(firstProject && firstProject === supabaseProjectIdentity(second));
}

function configureIsolatedTestDatabaseEnvironment() {
  if (
    process.env.NODE_ENV === "production" ||
    process.env.VERCEL === "1"
  ) {
    throw new Error("An isolated test database cannot be used in Production.");
  }

  const rawUrl = process.env.HIRAD_TEST_DATABASE_URL;
  const rawDataDirectory = process.env.HIRAD_TEST_DATA_DIRECTORY;
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("HIRAD_TEST_DATABASE_URL must be an explicit local PostgreSQL URL.");
  }

  const port = Number(url.port);
  const databaseName = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (
    (url.protocol !== "postgres:" && url.protocol !== "postgresql:") ||
    url.hostname !== "127.0.0.1" ||
    !Number.isInteger(port) ||
    port < 1024 ||
    port === 5432 ||
    url.username !== "hirad_test_admin" ||
    !url.password ||
    url.search ||
    url.hash ||
    !/^hirad_test_[a-z0-9_]+$/.test(databaseName)
  ) {
    throw new Error("HIRAD_TEST_DATABASE_URL is not a permitted isolated test target.");
  }

  if (!rawDataDirectory || !isAbsolute(rawDataDirectory)) {
    throw new Error("HIRAD_TEST_DATA_DIRECTORY must identify the isolated cluster directory.");
  }
  const dataDirectory = resolve(rawDataDirectory);
  const relativeDirectory = relative(resolve(tmpdir()), dataDirectory);
  if (
    !relativeDirectory ||
    relativeDirectory === ".." ||
    relativeDirectory.startsWith(`..${sep}`) ||
    isAbsolute(relativeDirectory) ||
    !basename(dataDirectory).startsWith("hirad-accounting-pg-test-")
  ) {
    throw new Error("The isolated PostgreSQL cluster must be inside the system temporary directory.");
  }

  try {
    if (readFileSync(resolve(dataDirectory, "PG_VERSION"), "utf8").trim() !== "17") {
      throw new Error();
    }
    if (
      readFileSync(resolve(dataDirectory, "hirad-test-cluster.marker"), "utf8").trim() !==
      `${databaseName}:${port}`
    ) {
      throw new Error();
    }
    const processFile = readFileSync(resolve(dataDirectory, "postmaster.pid"), "utf8")
      .split(/\r?\n/);
    if (
      !/^\d+$/.test(processFile[0] ?? "") ||
      resolve(processFile[1] ?? "").toLowerCase() !== dataDirectory.toLowerCase() ||
      Number(processFile[3]) !== port ||
      processFile[5] !== "127.0.0.1"
    ) {
      throw new Error();
    }
  } catch {
    throw new Error("The isolated PostgreSQL data directory does not match the test target.");
  }

  const identity = databaseIdentity(rawUrl);
  for (const [name, value] of [
    ["DATABASE_URL", process.env.DATABASE_URL],
    ["DIRECT_URL", process.env.DIRECT_URL],
  ]) {
    if (value && databaseIdentity(value) !== identity) {
      throw new Error(`${name} conflicts with the explicit isolated test target.`);
    }
  }

  for (const envPath of [".env", developmentEnvPath]) {
    const file = readEnvFile(envPath);
    for (const name of ["DATABASE_URL", "DIRECT_URL"]) {
      if (file && databaseIdentity(file[name]) === identity) {
        throw new Error(`The isolated test target must not match ${name} in ${envPath}.`);
      }
    }
  }

  process.env.DATABASE_URL = rawUrl;
  process.env.DIRECT_URL = rawUrl;
}

export function configureDevelopmentDatabaseEnvironment({
  forceDevelopment = false,
  command: requestedCommand,
} = {}) {
  const command = requestedCommand ?? process.argv.find((argument) =>
    ["generate", "migrate", "db", "studio", "validate"].includes(argument)
  );
  const productionDeployment =
    process.env.NODE_ENV === "production" ||
    (process.env.VERCEL === "1" && process.env.VERCEL_ENV === "production");

  if (process.env.HIRAD_DATABASE_ENV === "test") {
    if (productionDeployment) {
      throw new Error("An isolated test database cannot be used in Production.");
    }
    configureIsolatedTestDatabaseEnvironment();
    return;
  }

  if (productionDeployment) {
    if (forceDevelopment) {
      throw new Error(
        "A development database check cannot run while NODE_ENV is production.",
      );
    }
    if (process.env.HIRAD_DATABASE_ENV !== "production") {
      throw new Error(
        "Production Prisma commands require HIRAD_DATABASE_ENV=production to be set explicitly.",
      );
    }
    if (command === "generate") {
      process.env.DATABASE_URL =
        "postgresql://prisma:generate-only@127.0.0.1:5432/prisma_generate";
      process.env.DIRECT_URL =
        "postgresql://prisma:generate-only@127.0.0.1:5432/prisma_generate";
      return;
    }
    for (const name of ["DATABASE_URL", "DIRECT_URL"]) {
      if (!databaseIdentity(process.env[name])) {
        throw new Error(
          `Production Prisma operations require ${name} to be provided explicitly by the deployment environment.`,
        );
      }
    }
    return;
  }

  if (command === "generate") {
    process.env.DATABASE_URL =
      "postgresql://prisma:generate-only@127.0.0.1:5432/prisma_generate";
    process.env.DIRECT_URL =
      "postgresql://prisma:generate-only@127.0.0.1:5432/prisma_generate";
    return;
  }

  if (
    process.env.HIRAD_DATABASE_ENV &&
    process.env.HIRAD_DATABASE_ENV !== "development"
  ) {
    throw new Error(
      "A development process cannot use a non-development HIRAD_DATABASE_ENV.",
    );
  }

  const development = readEnvFile(developmentEnvPath);
  if (!development) {
    throw new Error(
      `Missing ${developmentEnvPath}. Create it with a separate Supabase Development project's credentials before starting the development server or running Prisma commands.`,
    );
  }
  if (development.HIRAD_DATABASE_ENV !== "development") {
    throw new Error(
      `${developmentEnvPath} must contain HIRAD_DATABASE_ENV=development.`,
    );
  }

  for (const name of ["DATABASE_URL", "DIRECT_URL"]) {
    if (!databaseIdentity(development[name])) {
      throw new Error(
        `${developmentEnvPath} must contain a valid PostgreSQL ${name}.`,
      );
    }
  }

  const base = readEnvFile(".env");
  if (base) {
    for (const name of ["DATABASE_URL", "DIRECT_URL"]) {
      if (sameDatabaseTarget(base[name], development[name])) {
        throw new Error(
          `${name} in ${developmentEnvPath} resolves to the same database target or Supabase project as .env. Use a separate Supabase Development project.`,
        );
      }
    }
  }

  for (const name of ["DATABASE_URL", "DIRECT_URL"]) {
    const inheritedValue = process.env[name];
    if (inheritedValue && inheritedValue !== development[name]) {
      throw new Error(
        `The process ${name} does not match ${developmentEnvPath}; refusing to select an ambiguous database target.`,
      );
    }
    process.env[name] = development[name];
  }
  process.env.HIRAD_DATABASE_ENV = "development";

  loadDotEnv({ path: developmentEnvPath, override: true, ...dotenvOptions });
}

if (process.argv[1]?.replaceAll("\\", "/").endsWith("/scripts/development-database-env.mjs")) {
  try {
    configureDevelopmentDatabaseEnvironment({ forceDevelopment: true });
    console.log("Development database configuration is valid; connection details were not printed.");
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Development database configuration is invalid.");
    process.exitCode = 1;
  }
}
