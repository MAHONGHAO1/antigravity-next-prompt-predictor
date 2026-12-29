import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, "..");

const PLUGIN_DIR_NAME = "next-prompt-predictor";
const targetPluginDir = path.join(
  os.homedir(),
  ".gemini",
  "config",
  "plugins",
  PLUGIN_DIR_NAME
);
const targetPluginDataDir = path.join(
  os.homedir(),
  ".gemini",
  "antigravity",
  "plugin_data",
  PLUGIN_DIR_NAME
);

const args = new Set(process.argv.slice(2));
const isUninstall = args.has("--uninstall");
const purgeData = args.has("--purge-data");

function copyFileEnsureDir(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function postLsRpc(methodPath, bodyObj) {
  return new Promise((resolve) => {
    const lsAddr = (process.env.ANTIGRAVITY_LS_ADDRESS || "").trim();
    const csrf = (process.env.ANTIGRAVITY_CSRF_TOKEN || "").trim();
    if (!lsAddr || !csrf) {
      resolve({ ok: false, reason: "missing_ls_env" });
      return;
    }
    const clean = lsAddr.replace(/^https?:\/\//i, "");
    const [hostPart, portPart] = clean.split(":");
    const hostname =
      !hostPart || hostPart === "localhost" ? "127.0.0.1" : hostPart;
    const port = Number(portPart);
    const body = JSON.stringify(bodyObj);

    const req = http.request(
      {
        hostname,
        port,
        path: methodPath,
        method: "POST",
        agent: false,
        timeout: 4000,
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "Content-Length": Buffer.byteLength(body),
          "x-codeium-csrf-token": csrf,
          "x-antigravity-csrf-token": csrf,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (d) => chunks.push(d));
        res.on("end", () => {
          resolve({
            ok: res.statusCode === 200,
            statusCode: res.statusCode,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false, reason: "timeout" });
    });
    req.on("error", (err) => {
      resolve({ ok: false, reason: err.message });
    });
    req.write(body);
    req.end();
  });
}

if (isUninstall) {
  if (fs.existsSync(targetPluginDir)) {
    fs.rmSync(targetPluginDir, { recursive: true, force: true });
    console.log(`[uninstall:plugin] Removed plugin dir -> ${targetPluginDir}`);
  } else {
    console.log(`[uninstall:plugin] Plugin dir not found -> ${targetPluginDir}`);
  }

  if (purgeData) {
    if (fs.existsSync(targetPluginDataDir)) {
      fs.rmSync(targetPluginDataDir, { recursive: true, force: true });
      console.log(`[uninstall:plugin] Purged plugin data dir -> ${targetPluginDataDir}`);
    }
  } else if (fs.existsSync(targetPluginDataDir)) {
    console.log(
      `[uninstall:plugin] Preserved custom persona data at -> ${targetPluginDataDir} (pass --purge-data to remove)`
    );
  }

  const refreshAll = await postLsRpc(
    "/exa.language_server_pb.LanguageServerService/RefreshMcpServers",
    {}
  );
  console.log(
    `[uninstall:plugin] RefreshMcpServers all=${refreshAll.ok} (${refreshAll.statusCode ?? refreshAll.reason})`
  );
  process.exit(0);
}

const distHtml = path.join(projectRoot, "dist", "app.html");
const distServer = path.join(projectRoot, "dist", "server.cjs");
if (!fs.existsSync(distHtml) || !fs.existsSync(distServer)) {
  throw new Error("缺少 dist/app.html 或 dist/server.cjs，请先运行 npm run build");
}

function installMcpConfigPreservingEnv(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const incoming = JSON.parse(fs.readFileSync(src, "utf8"));
  if (fs.existsSync(dest)) {
    try {
      const existing = JSON.parse(fs.readFileSync(dest, "utf8"));
      const existingEnv = existing?.mcpServers?.app?.env;
      const incomingEnv = incoming?.mcpServers?.app?.env;
      if (
        existingEnv &&
        typeof existingEnv === "object" &&
        incomingEnv &&
        typeof incomingEnv === "object"
      ) {
        for (const [k, v] of Object.entries(existingEnv)) {
          if (typeof v === "string" && v.trim()) {
            incomingEnv[k] = v;
          }
        }
      }
    } catch {
      // 现有配置解析失败时直接写入新模板
    }
  }
  fs.writeFileSync(dest, `${JSON.stringify(incoming, null, 2)}\n`, "utf8");
}

copyFileEnsureDir(
  path.join(projectRoot, "plugin", "plugin.json"),
  path.join(targetPluginDir, "plugin.json")
);
installMcpConfigPreservingEnv(
  path.join(projectRoot, "plugin", "mcp_config.json"),
  path.join(targetPluginDir, "mcp_config.json")
);
copyFileEnsureDir(
  path.join(projectRoot, "plugin", "README.md"),
  path.join(targetPluginDir, "README.md")
);
copyFileEnsureDir(
  path.join(projectRoot, "plugin", "assets", "logo.svg"),
  path.join(targetPluginDir, "assets", "logo.svg")
);
copyFileEnsureDir(distServer, path.join(targetPluginDir, "bin", "server.cjs"));
copyFileEnsureDir(distHtml, path.join(targetPluginDir, "dist", "app.html"));
copyFileEnsureDir(
  path.join(projectRoot, "config", "persona_prompt.md"),
  path.join(targetPluginDir, "config", "persona_prompt.md")
);

console.log(`[install:plugin] Installed plugin files -> ${targetPluginDir}`);
console.log(
  `[install:plugin] User persona persists at -> ${path.join(targetPluginDataDir, "persona_prompt.md")}`
);

const refreshNamed = await postLsRpc(
  "/exa.language_server_pb.LanguageServerService/RefreshMcpServers",
  { serverName: "next-prompt-predictor_app" }
);
const refreshAll = await postLsRpc(
  "/exa.language_server_pb.LanguageServerService/RefreshMcpServers",
  {}
);

console.log(
  `[install:plugin] RefreshMcpServers named=${refreshNamed.ok} (${refreshNamed.statusCode ?? refreshNamed.reason}), all=${refreshAll.ok} (${refreshAll.statusCode ?? refreshAll.reason})`
);
