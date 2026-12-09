// Build step: download the prebuilt Baihu Panel binary and extract it into bin/,
// so the build output ships the binary and the start command needs no shell,
// wget, tar or curl (none of which exist on Prisma Compute).
import { mkdir, rm, writeFile } from "node:fs/promises";
import { x } from "tar";

const DOWNLOAD_URL =
  "https://github.com/engigu/baihu-panel/releases/download/v1.7.0/baihu-linux-amd64.tar.gz";
const TARBALL = "/tmp/baihu.tar.gz";
const DEST = new URL("../bin/", import.meta.url).pathname;

console.log(`Downloading ${DOWNLOAD_URL} ...`);
const res = await fetch(DOWNLOAD_URL, { redirect: "follow" });
if (!res.ok) {
  throw new Error(`Download failed with status ${res.status}`);
}
await writeFile(TARBALL, Buffer.from(await res.arrayBuffer()));

await rm(DEST, { recursive: true, force: true });
await mkdir(DEST, { recursive: true });
await x({ f: TARBALL, C: DEST, gzip: true });
await rm(TARBALL, { force: true });

console.log("Baihu binary extracted to bin/");
