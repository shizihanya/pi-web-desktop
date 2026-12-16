#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "node_modules", "electron-builder", "cli.js");
if (!existsSync(cli)) {
  throw new Error(`Missing electron-builder CLI at ${cli}`);
}

const requestedTargets = process.argv
  .slice(2)
  .filter((arg) => arg === "nsis" || arg === "portable");
const winArgs = requestedTargets.length > 0 ? ["--win", ...requestedTargets] : ["--win"];

const stageDir = join(tmpdir(), `pi-web-desktop-dist-${Date.now()}`);
const releaseDir = join(root, "release");

if (existsSync(releaseDir)) {
  rmSync(releaseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}

mkdirSync(stageDir, { recursive: true });
console.log(`Staging electron-builder output (${winArgs.join(" ")}) in ${stageDir} ...`);

try {
  const res = spawnSync(
    process.execPath,
    [cli, ...winArgs, `--config.directories.output=${stageDir}`],
    { cwd: root, stdio: "inherit" },
  );
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }

  if (existsSync(releaseDir)) {
    rmSync(releaseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
  cpSync(stageDir, releaseDir, { recursive: true });
  console.log(`Release copied to ${releaseDir}`);
} finally {
  rmSync(stageDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
}
