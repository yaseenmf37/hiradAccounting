import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

async function collectFiles(directory, relativeDirectory = "") {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    const relativePath = path.join(relativeDirectory, entry.name);
    const absolutePath = path.join(directory, entry.name);

    if (entry.isDirectory()) {
      files.push(...(await collectFiles(absolutePath, relativePath)));
    } else if (entry.isFile()) {
      files.push(relativePath);
    }
  }

  return files;
}

export async function generateOfflineAssetManifest(projectDirectory = process.cwd()) {
  const nextDirectory = path.join(projectDirectory, ".next");
  const staticDirectory = path.join(nextDirectory, "static");
  const publicDirectory = path.join(projectDirectory, "public");
  const buildId = (await readFile(path.join(nextDirectory, "BUILD_ID"), "utf8")).trim();

  if (!/^[\w-]+$/.test(buildId)) {
    throw new Error("Next.js build ID is invalid.");
  }

  const staticFiles = (await collectFiles(staticDirectory)).filter((file) => {
    const normalized = file.split(path.sep).join("/");
    return (
      (normalized.startsWith("chunks/") || normalized.startsWith("media/")) &&
      normalized !== "offline-assets.json" &&
      !normalized.endsWith("/_buildManifest.js") &&
      !normalized.endsWith("/_clientMiddlewareManifest.js") &&
      !normalized.endsWith("/_ssgManifest.js")
    );
  });
  const publicFiles = (await collectFiles(publicDirectory)).filter(
    (file) => {
      const normalized = file.split(path.sep).join("/");
      return normalized !== "sw.js" && normalized !== "offline-assets.json";
    }
  );
  const assets = [
    ...staticFiles
      .filter((file) => file.split(path.sep).join("/") !== "offline-assets.json")
      .map((file) => `/_next/static/${file.split(path.sep).join("/")}`),
    ...publicFiles.map((file) => `/${file.split(path.sep).join("/")}`),
  ].sort();

  if (assets.length === 0) {
    throw new Error("No offline assets were found in the completed Next.js build.");
  }

  for (const asset of assets) {
    const assetPath = asset.startsWith("/_next/static/")
      ? path.join(
          staticDirectory,
          asset.slice("/_next/static/".length).split("/").join(path.sep),
        )
      : path.join(
          publicDirectory,
          asset.slice(1).split("/").join(path.sep),
        );
    try {
      await readFile(assetPath);
    } catch (error) {
      throw new Error(`Offline manifest asset is missing: ${asset}`, { cause: error });
    }
  }

  const manifestPath = path.join(publicDirectory, "offline-assets.json");
  await writeFile(
    manifestPath,
    `${JSON.stringify({ buildId, assets })}\n`,
    "utf8"
  );

  return { buildId, assetCount: assets.length, manifestPath };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await generateOfflineAssetManifest();
    console.log(
      `Generated offline asset manifest for build ${result.buildId} with ${result.assetCount} assets.`
    );
  } catch (error) {
    console.error("Offline asset manifest generation failed:", error);
    process.exitCode = 1;
  }
}
