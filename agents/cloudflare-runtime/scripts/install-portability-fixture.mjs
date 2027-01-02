// Test-only: build a real npm tarball and unpack it into the fixture project.
// No registry requests, package installation scripts, or changes to the lockfile.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../test/portable-package/", import.meta.url));
const target = fileURLToPath(new URL("../test/packed-project/node_modules/@ohagent/standardagent-portability-fixture/", import.meta.url));
const temporary = await mkdtemp(join(tmpdir(), "ohagent-npm-pack-"));
try {
  const npm = process.env.npm_execpath;
  const [pack] = JSON.parse(execFileSync(npm ? process.execPath : "npm",
    [...(npm ? [npm] : []), "pack", "--offline", "--ignore-scripts", "--json", "--cache", join(temporary, "cache"), "--pack-destination", temporary],
    { cwd: source, encoding: "utf8" }));
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  execFileSync("tar", ["-xzf", join(temporary, pack.filename), "-C", target, "--strip-components=1"]);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
