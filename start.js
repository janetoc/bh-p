import { spawn } from "node:child_process";
import {
  appendFile,
  readFile,
  writeFile,
  mkdir,
} from "node:fs/promises";
import http from "node:http";
import path from "node:path";

const PUBLIC_PORT = Number(process.env.PORT) || 3000;
const INTERNAL_PORT =
  Number(process.env.BAIHU_INTERNAL_PORT) || 3001;
const INTERNAL_HOST = "127.0.0.1";

const ROOT = import.meta.dirname;
const BIN_DIR = path.join(ROOT, "bin");

const BIN = path.join(BIN_DIR, "baihu-linux-amd64");
const SHELL_BIN = path.join(BIN_DIR, "sh");
const CURL_BIN = path.join(BIN_DIR, "curl");

const LOG_FILE = "/tmp/baihu-out.log";
const ROOT_DIR = "/tmp/baihu-root";

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const sleep = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

function sanitizeHeaders(rawHeaders, extra = {}) {
  const headers = {};
  for (const [key, value] of Object.entries(rawHeaders || {})) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    headers[key] = value;
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) continue;
    headers[key] = value;
  }
  return headers;
}

function buildForwardedHeaders(req) {
  const clientIp =
    req.socket?.remoteAddress || "127.0.0.1";
  const existingXff = req.headers["x-forwarded-for"];
  const forwardedFor = existingXff
    ? `${existingXff}, ${clientIp}`
    : clientIp;

  const forwardedProto =
    req.headers["x-forwarded-proto"] ||
    (req.socket?.encrypted ? "https" : "http");

  const originalHost =
    req.headers["x-forwarded-host"] ||
    req.headers.host ||
    `${INTERNAL_HOST}:${INTERNAL_PORT}`;

  return {
    "x-forwarded-for": forwardedFor,
    "x-forwarded-proto": forwardedProto,
    "x-forwarded-host": originalHost,
  };
}

// ==================================================
// 1. 配置项目自带的 Shell 和系统工具
// ==================================================

process.env.PATH = [
  BIN_DIR,
  process.env.PATH || "",
]
  .filter(Boolean)
  .join(":");

process.env.SHELL = SHELL_BIN;
process.env.HOME = ROOT_DIR;

await mkdir(ROOT_DIR, { recursive: true });
await writeFile(LOG_FILE, "");

console.log("========== BAIHU ENVIRONMENT ==========");
console.log("PUBLIC_PORT:", PUBLIC_PORT);
console.log("INTERNAL_PORT:", INTERNAL_PORT);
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

await runProbe(
  SHELL_BIN,
  ["-c", "set -eo pipefail; printf 'SHELL_OK\\n'"],
  "SHELL TEST"
);

await runProbe(CURL_BIN, ["--version"], "CURL TEST");

console.log("ALL PREFLIGHT CHECKS PASSED");
console.log("=======================================");

// ==================================================
// 3. 启动 Baihu 后端（绑定内部端口）
// ==================================================

console.log(
  `Starting Baihu on ${INTERNAL_HOST}:${INTERNAL_PORT}`
);

const child = spawn(BIN, ["server"], {
  env: {
    ...process.env,
    BH_SERVER_HOST: INTERNAL_HOST,
    BH_SERVER_PORT: String(INTERNAL_PORT),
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

// ==================================================
// 4. 启动反向代理（监听公网入口端口）
// ==================================================

const proxyServer = http.createServer((req, res) => {
  const upstreamHeaders = sanitizeHeaders(
    req.headers,
    buildForwardedHeaders(req)
  );

  const proxyReq = http.request(
    {
      hostname: INTERNAL_HOST,
      port: INTERNAL_PORT,
      path: req.url || "/",
      method: req.method || "GET",
      headers: upstreamHeaders,
    },
    (upstreamRes) => {
      const contentType = String(
        upstreamRes.headers["content-type"] || ""
      ).toLowerCase();
      const isSSE = contentType.includes("text/event-stream");

      const responseHeaders = sanitizeHeaders(
        upstreamRes.headers
      );

      if (isSSE) {
        responseHeaders["content-type"] =
          "text/event-stream; charset=utf-8";
        responseHeaders["cache-control"] =
          "no-cache, no-transform";
        responseHeaders["x-accel-buffering"] = "no";
        delete responseHeaders["content-length"];
      }

      res.writeHead(
        upstreamRes.statusCode || 502,
        responseHeaders
      );

      if (typeof res.flushHeaders === "function") {
        res.flushHeaders();
      }

      upstreamRes.on("data", (chunk) => {
        if (res.writableEnded || res.destroyed) return;
        res.write(chunk);
        if (isSSE && typeof res.flush === "function") {
          res.flush();
        }
      });

      upstreamRes.on("end", () => {
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      });

      upstreamRes.on("error", (err) => {
        console.error(
          "[Proxy] Upstream response error:",
          err.message
        );
        if (!res.headersSent && !res.writableEnded) {
          res.writeHead(502, {
            "content-type": "text/plain; charset=utf-8",
          });
        }
        if (!res.writableEnded && !res.destroyed) {
          res.end("Bad Gateway");
        }
      });

      res.on("close", () => {
        if (!upstreamRes.destroyed) {
          upstreamRes.destroy();
        }
      });
    }
  );

  proxyReq.on("error", (err) => {
    console.error(
      `[Proxy] Request error (${req.method} ${req.url}):`,
      err.message
    );
    if (!res.headersSent && !res.writableEnded) {
      res.writeHead(502, {
        "content-type": "text/plain; charset=utf-8",
      });
    }
    if (!res.writableEnded && !res.destroyed) {
      res.end("Bad Gateway");
    }
  });

  req.on("aborted", () => {
    proxyReq.destroy();
  });

  res.on("close", () => {
    if (!res.writableFinished) {
      proxyReq.destroy();
    }
  });

  req.pipe(proxyReq);
});

proxyServer.on("upgrade", (req, clientSocket, head) => {
  const upgradeHeaders = {};
  for (const [k, v] of Object.entries(req.headers || {})) {
    if (v === undefined) continue;
    if (k.toLowerCase() === "proxy-connection") continue;
    upgradeHeaders[k] = v;
  }
  upgradeHeaders.connection = "upgrade";
  if (!upgradeHeaders.upgrade) {
    upgradeHeaders.upgrade = "websocket";
  }
  Object.assign(upgradeHeaders, buildForwardedHeaders(req));

  const upstreamReq = http.request({
    hostname: INTERNAL_HOST,
    port: INTERNAL_PORT,
    path: req.url || "/",
    method: req.method || "GET",
    headers: upgradeHeaders,
  });

  upstreamReq.on(
    "upgrade",
    (upstreamRes, upstreamSocket, upstreamHead) => {
      let rawHead = `HTTP/1.1 ${upstreamRes.statusCode || 101} ${
        upstreamRes.statusMessage || "Switching Protocols"
      }\r\n`;

      for (const [k, v] of Object.entries(upstreamRes.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) {
            rawHead += `${k}: ${item}\r\n`;
          }
        } else {
          rawHead += `${k}: ${v}\r\n`;
        }
      }
      rawHead += "\r\n";

      clientSocket.write(rawHead);
      if (upstreamHead && upstreamHead.length > 0) {
        clientSocket.write(upstreamHead);
      }
      if (head && head.length > 0) {
        upstreamSocket.write(head);
      }

      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);

      const cleanup = () => {
        if (!upstreamSocket.destroyed) upstreamSocket.destroy();
        if (!clientSocket.destroyed) clientSocket.destroy();
      };

      upstreamSocket.on("error", cleanup);
      clientSocket.on("error", cleanup);
      upstreamSocket.on("close", () => {
        if (!clientSocket.destroyed) clientSocket.end();
      });
      clientSocket.on("close", () => {
        if (!upstreamSocket.destroyed) upstreamSocket.end();
      });
    }
  );

  upstreamReq.on("response", (upstreamRes) => {
    clientSocket.write(
      `HTTP/1.1 ${upstreamRes.statusCode || 502} ${
        upstreamRes.statusMessage || "Bad Gateway"
      }\r\nConnection: close\r\n\r\n`
    );
    clientSocket.destroy();
  });

  upstreamReq.on("error", (err) => {
    console.error("[Proxy] WebSocket upgrade error:", err.message);
    if (!clientSocket.destroyed) {
      clientSocket.write(
        "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n"
      );
      clientSocket.destroy();
    }
  });

  upstreamReq.end();
});

proxyServer.on("error", (err) => {
  console.error("[Proxy] Server error:", err.message);
  process.exit(1);
});

await new Promise((resolve, reject) => {
  proxyServer.once("error", reject);
  proxyServer.listen(PUBLIC_PORT, "0.0.0.0", () => {
    proxyServer.off("error", reject);
    console.log(
      `Reverse proxy listening on 0.0.0.0:${PUBLIC_PORT}`
    );
    resolve();
  });
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    proxyServer.close(() => {});
    child.kill(signal);
  });
}

// ==================================================
// 5. 等待内部 Baihu HTTP 服务就绪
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
      `http://${INTERNAL_HOST}:${INTERNAL_PORT}/`,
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
// 6. 提取初始管理员密码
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

  const base = `http://${INTERNAL_HOST}:${INTERNAL_PORT}`;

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
// 7. 保持运行
// ==================================================

console.log(
  `Ready: public :${PUBLIC_PORT} -> internal ${INTERNAL_HOST}:${INTERNAL_PORT}`
);

await new Promise(() => {});
