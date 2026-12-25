import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, "..");

const htmlTemplatePath = path.join(projectRoot, "src", "ui", "index.html");
const appEntryPath = path.join(projectRoot, "src", "ui", "app.mjs");
const outDir = path.join(projectRoot, "dist");
const outHtmlPath = path.join(outDir, "app.html");

fs.mkdirSync(outDir, { recursive: true });

const buildResult = await esbuild.build({
  entryPoints: [appEntryPath],
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  minify: true,
  sourcemap: false,
});

const bundledJs = buildResult.outputFiles[0].text;
// 防止打包后的 JS 内部包含字面量 "</script>" 提前截断 HTML script 标签
const safeInlineJs = bundledJs.replace(/<\/script/gi, () => "<\\/script");

const templateHtml = fs.readFileSync(htmlTemplatePath, "utf8");
if (!templateHtml.includes("<!-- INLINE_BUNDLE_SCRIPT -->")) {
  throw new Error("index.html 缺少 <!-- INLINE_BUNDLE_SCRIPT --> 注入占位符");
}

// 必须使用函数回调替换，避免 JS 源码里的 $` / $& / $' / $$（如 Zod 正则模板）被 String.prototype.replace 展开破坏语法
const finalHtml = templateHtml.replace(
  "<!-- INLINE_BUNDLE_SCRIPT -->",
  () => `<script>\n${safeInlineJs}\n</script>`
);

// 构建期硬门禁：校验最终 HTML 未重复注入文档头，且提取出的内联脚本可通过 JS 语法编译
const doctypeMatches = finalHtml.match(/<!DOCTYPE html>/gi) || [];
if (doctypeMatches.length !== 1) {
  throw new Error(
    `构建产物异常：<!DOCTYPE html> 出现 ${doctypeMatches.length} 次（应为 1 次）`
  );
}

const scriptMatch = finalHtml.match(/<script>([\s\S]*)<\/script>/);
if (!scriptMatch || !scriptMatch[1].trim()) {
  throw new Error("构建产物异常：未提取到内联 <script> 代码块");
}
new vm.Script(scriptMatch[1], { filename: "dist/app.html#inline" });

fs.writeFileSync(outHtmlPath, finalHtml, "utf8");

const sizeBytes = fs.statSync(outHtmlPath).size;
const sizeKb = (sizeBytes / 1024).toFixed(1);
if (sizeBytes > 10 * 1024 * 1024) {
  throw new Error(`单文件 HTML 超过 10 MiB 限制: ${sizeKb} KB`);
}
console.log(
  `[build:ui] Single-file HTML ready & vm.Script verified -> ${outHtmlPath} (${sizeKb} KB)`
);
