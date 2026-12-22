// npm test: runs the tests when they are on this machine. They use a copy of Xero's Demo Company and are kept
// out of the public repository, so a fresh clone has none.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const file = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), "test", "xero.test.mjs");
if (!fs.existsSync(file)) {
  console.log("The tests are not in the repository, so there is nothing to run here.");
  process.exit(0);
}
process.exit(spawnSync(process.execPath, [file], { stdio: "inherit" }).status ?? 1);
