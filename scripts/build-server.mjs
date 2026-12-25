import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, "..");

const entryFile = path.join(projectRoot, "src", "server.mjs");
const outDir = path.join(projectRoot, "dist");
const outFile = path.join(outDir, "server.cjs");

fs.mkdirSync(outDir, { recursive: true });

await esbuild.build({
  entryPoints: [entryFile],
  outfile: outFile,
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  sourcemap: false,
  minify: false,
  banner: {
    js: "// Bundled MCP App server for Antigravity next-prompt-predictor",
  },
  define: {
    "import.meta.url": "__importMetaUrl",
  },
  inject: [],
});

// 为 CJS 注入 __importMetaUrl 兼容 fileURLToPath(import.meta.url)
const raw = fs.readFileSync(outFile, "utf8");
const patched =
  `const __importMetaUrl = require("node:url").pathToFileURL(__filename).href;\n` +
  raw;
fs.writeFileSync(outFile, patched, "utf8");

const sizeKb = (fs.statSync(outFile).size / 1024).toFixed(1);
console.log(`[build:server] Bundled -> ${outFile} (${sizeKb} KB)`);
