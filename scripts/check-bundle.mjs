// The published plugin must run with no node_modules: ClawHub installs do not install dependencies.
// So dist/index.js may import only OpenClaw's SDK (supplied by the host) and Node built-ins.
import { readFileSync } from "node:fs";
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const entry = pkg.openclaw.extensions[0];
const code = readFileSync(new URL(`../${entry}`, import.meta.url), "utf8");
const specifiers = [...code.matchAll(/(?:^|\n)\s*import\s[^;]*?from\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1] ?? m[2]);
const bad = specifiers.filter((s) => !s.startsWith("openclaw/plugin-sdk/") && !s.startsWith("node:") && !s.startsWith("."));
const relative = specifiers.filter((s) => s.startsWith("."));
const problems = [];
if (bad.length) problems.push(`imports packages that will not be installed: ${[...new Set(bad)].join(", ")}`);
if (relative.length) problems.push(`imports other files (${[...new Set(relative)].join(", ")}); the entry must be one bundled file`);
if (Object.keys(pkg.dependencies ?? {}).length) problems.push(`package.json has runtime dependencies: ${Object.keys(pkg.dependencies).join(", ")}`);
if (problems.length) {
  console.error(`check-bundle failed for ${entry}:\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
console.log(`check-bundle ok: ${entry} imports only ${[...new Set(specifiers)].join(", ")}`);
