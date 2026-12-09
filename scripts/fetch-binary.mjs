
import {
  mkdir,
  rm,
  writeFile,
  chmod,
  symlink,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { x } from "tar";

// Prisma Compute 当前部署的 Baihu 是 Linux AMD64。
// 不允许架构不匹配时继续部署。
if (process.platform !== "linux" || process.arch !== "x64") {
  throw new Error(
    `Unsupported platform: ${process.platform}/${process.arch}. Expected linux/x64.`
  );
}

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);

const DEST = path.join(ROOT, "bin");
const TMP = "/tmp/baihu-download";

const BAIHU_URL =
  "https://github.com/engigu/baihu-panel/releases/download/v1.7.0/baihu-linux-amd64.tar.gz";

// BusyBox 官方静态 Linux AMD64 二进制
const BUSYBOX_URL =
  "https://busybox.net/downloads/binaries/1.35.0-x86_64-linux-musl/busybox";

// 静态 curl，GitHub 官方发布资产
const CURL_URL =
  "https://github.com/moparisthebest/static-curl/releases/latest/download/curl-amd64";

async function download(url, output, minSize = 1000) {
  console.log(`Downloading: ${url}`);

  const response = await fetch(url, {
    redirect: "follow",
  });

  if (!response.ok) {
    throw new Error(
      `Download failed: HTTP ${response.status}: ${url}`
    );
  }

  const data = Buffer.from(await response.arrayBuffer());

  if (data.length < minSize) {
    throw new Error(`Downloaded file too small: ${url}`);
  }

  // Linux ELF magic
  if (
    output.endsWith("/busybox") ||
    output.endsWith("/curl")
  ) {
    if (
      data[0] !== 0x7f ||
      data[1] !== 0x45 ||
      data[2] !== 0x4c ||
      data[3] !== 0x46
    ) {
      throw new Error(`Downloaded file is not ELF: ${url}`);
    }
  }

  await writeFile(output, data);
  console.log(`Downloaded ${data.length} bytes`);
}

console.log("========== BUILD BAIHU ==========");

await rm(DEST, { recursive: true, force: true });
await rm(TMP, { recursive: true, force: true });

await mkdir(DEST, { recursive: true });
await mkdir(TMP, { recursive: true });

// 1. 下载 Baihu
const baihuArchive = path.join(TMP, "baihu.tar.gz");

await download(BAIHU_URL, baihuArchive);

await x({
  file: baihuArchive,
  cwd: DEST,
  gzip: true,
});

const baihuBin = path.join(DEST, "baihu-linux-amd64");
await chmod(baihuBin, 0o755);

// 2. 下载 BusyBox
const busyboxBin = path.join(DEST, "busybox");

await download(BUSYBOX_URL, busyboxBin);
await chmod(busyboxBin, 0o755);

// BusyBox 通过程序名识别对应的 applet。
// sh 是必须的，其他命令用于提供基本 Linux 工具。
const applets = [
  "sh",
  "ash",
  "ls",
  "cat",
  "cp",
  "mv",
  "rm",
  "mkdir",
  "rmdir",
  "touch",
  "chmod",
  "pwd",
  "echo",
  "printf",
  "env",
  "grep",
  "egrep",
  "fgrep",
  "sed",
  "awk",
  "find",
  "xargs",
  "head",
  "tail",
  "cut",
  "tr",
  "sort",
  "uniq",
  "wc",
  "date",
  "sleep",
  "id",
  "uname",
  "ps",
  "kill",
  "df",
  "du",
  "tar",
  "gzip",
  "gunzip",
  "which",
  "wget",
];

for (const applet of applets) {
  await symlink("busybox", path.join(DEST, applet));
}

// 3. 下载真正的静态 curl
const curlBin = path.join(DEST, "curl");

await download(CURL_URL, curlBin);
await chmod(curlBin, 0o755);

// 4. 清理临时文件
await rm(TMP, { recursive: true, force: true });

console.log("========== BUILD COMPLETE ==========");
console.log("Baihu binary: OK");
console.log("BusyBox: OK");
console.log("Shell: bin/sh");
console.log("curl: bin/curl");
console.log("====================================");
