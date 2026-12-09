
import { spawn } from "node:child_process";
import {
  appendFile,
  readFile,
  writeFile,
  mkdir,
} from "node:fs/promises";
import path from "node:path";

const PORT = Number(process.env.PORT) || 3000;

const ROOT = import.meta.dirname;
const BIN_DIR = path.join(ROOT, "bin");

const BIN = path.join(BIN_DIR, "baihu-linux-amd64");
const SHELL_BIN = path.join(BIN_DIR, "sh");
const CURL_BIN = path.join(BIN_DIR, "curl");

const LOG_FILE = "/tmp/baihu-out.log";
const ROOT_DIR = "/tmp/baihu-root";

const sleep = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

// ==================================================
// 1. 配置项目自带的 Shell 和系统工具
// ==================================================

process.env.PATH = [
  BIN_DIR,
  process.env.PATH || "",
].filter(Boolean).join(":");

process.env.SHELL = SHELL_BIN;
process.env.HOME = ROOT_DIR;

await mkdir(ROOT_DIR, { recursive: true });
await writeFile(LOG_FILE, "");

console.log("========== BAIHU ENVIRONMENT ==========");
console.log("PORT:", PORT);
console.log("PATH:", process.env.PATH);
console.log("SHELL:", process.env.SHELL);
console.log("CURL:", CURL_BIN);

// ==================================================
// 2. 启动前检查 Shell 和 curl 是否真的可执行
// ==================================================

function runProbe(command, args, label) {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, {
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    proc.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });

    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    proc.on("error", (err) => {
      reject(
        new Error(`${label} spawn failed: ${err.message}`)
      );
    });

    proc.on("close", (code) => {
      if (code !== 0) {
        reject(
          new Error(
            `${label} failed, exit=${code}, stderr=${stderr}`
          )
        );
      } else {
        console.log(`${label}: OK`);

        if (stdout.trim()) {
          console.log(stdout.trim().split("\n")[0]);
        }

        resolve();
      }
    });
  });
}

console.log("========== RUNTIME PREFLIGHT ==========");

// 验证 BusyBox sh 和 pipefail
await runProbe(
  SHELL_BIN,
  [
    "-c",
    "set -eo pipefail; printf 'SHELL_OK\\n'",
  ],
  "SHELL TEST"
);

// 验证真正的 curl 二进制
await runProbe(
  CURL_BIN,
  ["--version"],
  "CURL TEST"
);

console.log("ALL PREFLIGHT CHECKS PASSED");
console.log("=======================================");

// ==================================================
// 3. 启动 Baihu
// ==================================================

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

child.on("error", (err) => {
  console.error("Baihu spawn error:", err.message);
  process.exit(1);
});

child.on("exit", (code) => {
  console.log(`Baihu exited with code ${code}`);
  process.exit(code ?? 1);
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => child.kill(signal));
}

// ==================================================
// 4. 等待 Baihu HTTP 服务
// ==================================================

console.log("Waiting for Baihu...");

let up = false;

for (let i = 0; i < 60; i++) {
  if (child.exitCode !== null) {
    console.error("ERROR: Baihu process exited");
    process.exit(1);
  }

  try {
    const res = await fetch(
      `http://127.0.0.1:${PORT}/`,
      { redirect: "manual" }
    );

    if (res.status > 0) {
      up = true;
      break;
    }
  } catch {
    // Service not ready
  }

  await sleep(1000);
}

if (!up) {
  console.error("ERROR: Baihu startup timeout");
  process.exit(1);
}

await sleep(2000);

// ==================================================
// 5. 提取初始管理员密码
// ==================================================

console.log("Extracting initial admin password...");

const log = await readFile(LOG_FILE, "utf8").catch(() => "");

const lastLines = log.split("\n").slice(-100).join("\n");

const matches = [
  ...lastLines.matchAll(/密\s*码:\s*([^\s,]+)/g),
];

const defaultPassword = matches.length
  ? matches[matches.length - 1][1]
  : "";

if (!defaultPassword) {
  console.error("ERROR: Initial password not found");
} else if (!process.env.BAIHU_ADMIN_PASSWORD) {
  console.error("ERROR: BAIHU_ADMIN_PASSWORD is empty");
} else {
  console.log("Initial admin password found.");

  const base = `http://127.0.0.1:${PORT}`;

  const loginRes = await fetch(
    `${base}/api/v1/auth/login`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        username: "admin",
        password: defaultPassword,
      }),
    }
  ).catch(() => null);

  const cookies =
    loginRes?.headers.getSetCookie?.().join("; ") ?? "";

  if (cookies.includes("BHToken")) {
    console.log("Admin login successful.");
    console.log("Resetting admin password...");

    const resetRes = await fetch(
      `${base}/api/v1/settings/password`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookies,
        },
        body: JSON.stringify({
          old_password: defaultPassword,
          new_password: process.env.BAIHU_ADMIN_PASSWORD,
        }),
      }
    ).catch(() => null);

    if (resetRes?.status === 200) {
      console.log("SUCCESS: Admin password reset completed.");
    } else {
      console.error("ERROR: Password reset failed.");
      console.error(
        `HTTP status: ${resetRes?.status ?? "no response"}`
      );
    }
  } else {
    console.error("ERROR: Admin login failed.");
  }
}

// ==================================================
// 6. 保持 Baihu 运行
// ==================================================

console.log(`Baihu is listening on port ${PORT}`);

await new Promise(() => {});
