import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const srcUiDir = path.join(rootDir, "src", "ui");
const distUiDir = path.join(rootDir, "dist", "ui");

const STATIC_ASSETS = ["index.html", "styles.css", "app.js"];

async function main() {
  await fs.mkdir(distUiDir, { recursive: true });
  for (const file of STATIC_ASSETS) {
    await fs.copyFile(path.join(srcUiDir, file), path.join(distUiDir, file));
  }
}

main().catch((err) => {
  console.error("Failed to build UI assets:", err instanceof Error ? err.message : err);
  process.exit(1);
});
