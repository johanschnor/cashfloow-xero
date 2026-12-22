// Builds dist/cashfloow-xero.mcpb, the Claude Desktop extension (free). The name has no version, so the link
// releases/latest/download/cashfloow-xero.mcpb always gets the newest release.
// Stages the runtime files with production dependencies only (the open-source "cashfloow" package is copied in,
// not linked), fills in the version and the tool list from the running server, then validates and packs.
//   npm run build:mcpb
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const stage = path.join(root, "build", "mcpb");
const dist = path.join(root, "dist");
const mcpb = path.join(root, "node_modules", ".bin", "mcpb");

fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });
fs.mkdirSync(dist, { recursive: true });
for (const f of ["mcp-server.js", "lib", "package.json", ".npmrc", "LICENSE", "README.md", "icon.png"]) {
  fs.cpSync(path.join(root, f), path.join(stage, f), { recursive: true });
}
// A local "file:" dependency (e.g. a core checkout while developing) must point at the same folder from the staging directory.
const staged = JSON.parse(fs.readFileSync(path.join(stage, "package.json"), "utf8"));
for (const [name, spec] of Object.entries(staged.dependencies)) {
  if (spec.startsWith("file:")) staged.dependencies[name] = "file:" + path.resolve(root, spec.slice(5));
}
delete staged.devDependencies;
fs.writeFileSync(path.join(stage, "package.json"), JSON.stringify(staged, null, 2) + "\n");
execFileSync("npm", ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock"], { cwd: stage, stdio: "inherit" });
if (fs.lstatSync(path.join(stage, "node_modules", "cashfloow")).isSymbolicLink()) throw new Error("node_modules/cashfloow is a link, not a copy");

// Tool names and descriptions straight from the server.
const client = new Client({ name: "build", version: "1.0.0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(stage, "mcp-server.js")], cwd: stage,
  env: { PATH: process.env.PATH } }));
const { tools } = await client.listTools();
await client.close();

const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
manifest.version = pkg.version;
manifest.tools = tools.map((t) => ({ name: t.name, description: t.description }));
fs.writeFileSync(path.join(stage, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
fs.rmSync(path.join(stage, ".npmrc"));

const out = path.join(dist, "cashfloow-xero.mcpb");
execFileSync(mcpb, ["validate", path.join(stage, "manifest.json")], { stdio: "inherit" });
execFileSync(mcpb, ["pack", stage, out], { stdio: "inherit" });
console.log(`\n${tools.length} tools, ${out}`);
