// Start step for Prisma Compute: runs as `node start.js` (node runs Bun).
// There is no shell and no system tool on Compute, so the old start.sh
// logic (wget/tar/curl/grep) is reimplemented here with Bun/Node APIs.
// - Serves on 0.0.0.0:${PORT} (via the binary's BH_SERVER_* env vars).
// - Writes nothing inside the Service folder: data goes to /tmp via BH_ROOT_DIR.

import { spawn } from "node:child_process";
import { appendFile, readFile, access } from "node:fs/promises";
import path from "node:path";

// ===== Prisma Compute 环境诊断 =====
console.log("========== SYSTEM DIAGNOSTIC ==========");

for (const file of [
  "/bin/sh",
  "/usr/bin/sh",
  "/bin/bash",
  "/usr/bin/bash",
  "/usr/bin/curl",
  "/usr/bin/env",
]) {
  try {
    await access(file);
    console.log(`EXISTS: ${file}`);
  } catch {
    console.log(`MISSING: ${file}`);
  }
}

console.log("PATH:", process.env.PATH ?? "(empty)");
console.log("=======================================");

// ===== 原来的启动代码从这里继续 =====


const PORT = Number(process.env.PORT) || 3000;
const LOG_FILE = "/tmp/baihu-out.log";
const ROOT_DIR = "/tmp/baihu-root";
const BIN = path.join(import.meta.dirname, "bin", "baihu-linux-amd64");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log(`SERVER_PORT=${process.env.SERVER_PORT ?? ""}`);
console.log(`Starting Baihu on port: ${PORT}`);

const child = spawn(BIN, ["server"], {
  env: {
    ...process.env,
    BH_SERVER_HOST: "0.0.0.0",
    BH_SERVER_PORT: String(PORT),
    BH_ROOT_DIR: ROOT_DIR,
  },
  stdio: ["ignore", "pipe", "pipe"],
});

for (const stream of [child.stdout, child.stderr]) {
  stream.on("data", (chunk) => {
    appendFile(LOG_FILE, chunk).catch(() => {});
  });
}

child.on("exit", (code) => {
  console.log(`Baihu exited with code ${code}`);
  process.exit(code ?? 1);
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => child.kill(signal));
}

console.log("Waiting for Baihu...");

let up = false;
for (let i = 0; i < 60; i++) {
  if (child.exitCode !== null) {
    console.error("ERROR: Baihu process exited");
    process.exit(1);
  }
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/`, { redirect: "manual" });
    if (res.status > 0) {
      up = true;
      break;
    }
  } catch {
    // not up yet
  }
  await sleep(1000);
}

if (!up) {
  console.error("ERROR: Baihu startup timeout");
  process.exit(1);
}

await sleep(2000);

// Extract initial admin password from startup logs (same as start.sh did).
console.log("Extracting initial admin password...");

const log = await readFile(LOG_FILE, "utf8").catch(() => "");
const lastLines = log.split("\n").slice(-100).join("\n");
const matches = [...lastLines.matchAll(/密\s*码:\s*([^\s,]+)/g)];
const defaultPassword = matches.length ? matches[matches.length - 1][1] : "";

if (!defaultPassword) {
  console.error("ERROR: Initial password not found in startup logs");
} else {
  console.log("Initial admin password found.");

  const base = `http://127.0.0.1:${PORT}`;
  const loginRes = await fetch(`${base}/api/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: defaultPassword }),
  }).catch(() => null);

  const cookies = loginRes?.headers
    .getSetCookie?.()
    .join("; ") ?? "";

  if (cookies.includes("BHToken")) {
    console.log("Admin login successful.");
    console.log("Resetting admin password...");

    const resetRes = await fetch(`${base}/api/v1/settings/password`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: cookies,
      },
      body: JSON.stringify({
        old_password: defaultPassword,
        new_password: process.env.BAIHU_ADMIN_PASSWORD ?? "",
      }),
    }).catch(() => null);

    if (resetRes?.status === 200) {
      console.log("SUCCESS: Admin password reset completed.");
    } else {
      console.error("ERROR: Password reset failed.");
      console.error(`HTTP status: ${resetRes?.status ?? "no response"}`);
    }
  } else {
    console.error("ERROR: Admin login failed.");
  }
}

console.log(`Baihu is listening on http://0.0.0.0:${PORT}`);
