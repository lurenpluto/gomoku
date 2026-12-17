import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const tool = process.env.BUCKYOS_TOOL_ROOT ||
  "/opt/buckyos/libexec/buckyos-tool";
const root = resolve(tool, "dist");
const version = JSON.parse(readFileSync(join(tool, "package.json"))).version;
const destination = "app/sdk";
cpSync(root, ".local/types", {
  recursive: true,
  filter: (path) => path.endsWith(".d.ts") || statSync(path).isDirectory(),
});
const browser = [];
for (const entry of ["node.mjs", "app-frame.mjs", "xllm.mjs"]) {
  const graph = JSON.parse(execFileSync(join(tool, "runtime/deno"), [
    "info",
    "--no-config",
    "--json",
    join(root, entry),
  ], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }));
  for (const mod of graph.modules) {
    if (mod.specifier.startsWith("node:")) continue;
    if (mod.error) throw Error(mod.error);
    const from = fileURLToPath(mod.specifier);
    const path = relative(root, from);
    if (path.startsWith("..") || !path.endsWith(".mjs")) {
      throw Error(`SDK 文件不在分发目录中 ${from}`);
    }
    const target = join(destination, path);
    if (entry === "app-frame.mjs") browser.push(path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(from, target);
  }
}
for (const name of ["LICENSE", "NOTICE"]) {
  if (existsSync(join(tool, name))) {
    copyFileSync(join(tool, name), join(destination, name));
  }
}
const manifest = JSON.parse(readFileSync("dapp_meta/app.json", "utf8"));
writeFileSync(
  join(destination, "gomoku-build.json"),
  JSON.stringify({ version: manifest.version, did: manifest.did, name: manifest.name, browser }) + "\n",
);
console.log(`BuckyOS SDK ${version} · offline`);
