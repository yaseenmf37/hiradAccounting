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

  const staticFiles = await collectFiles(staticDirectory);
  const publicFiles = (await collectFiles(publicDirectory)).filter(
    (file) => file.split(path.sep).join("/") !== "sw.js"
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

  const manifestPath = path.join(staticDirectory, "offline-assets.json");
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
