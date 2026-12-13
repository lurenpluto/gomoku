import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const temp = mkdtempSync(join(tmpdir(), "gomoku-"));
try {
  execFileSync("tar", ["-xzf", "dapp_dist/script.tar.gz", "-C", temp]);
  execFileSync(process.env.BUCKYOS_TOOL_ROOT + "/runtime/deno", [
    "run",
    "--no-config",
    "--cached-only",
    "--allow-env",
    "--allow-net=127.0.0.1",
    "--allow-read=" + temp,
    "--allow-write=" + temp,
    "tests/packed.mjs",
    temp,
  ], { stdio: "inherit", timeout: 20000 });
} finally {
  rmSync(temp, { recursive: true, force: true });
}
