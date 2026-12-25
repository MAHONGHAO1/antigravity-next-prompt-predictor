import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

export const FIXTURE_IDS = {
  mainReady: "11111111-1111-4111-8111-111111111111",
  mainAltRunning: "22222222-2222-4222-8222-222222222222",
  btwSide: "33333333-3333-4333-8333-333333333333",
  subagent: "44444444-4444-4444-8444-444444444444",
};

function writeTranscript(brainDir, convId, lines) {
  const dir = path.join(brainDir, convId, ".system_generated", "logs");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "transcript.jsonl"), lines.join("\n"), "utf8");
}

/**
 * 创建跨平台临时 brain 夹具目录：
 * - mainReady: 7 轮完整对话（含敏感工具参数/输出/系统块/超长文本，真实人机对话时间最新）
 * - mainAltRunning: 1 轮已发问、后台仍在跑工具（工具时间比 mainReady 更晚，用于验证不抢焦点）
 * - btwSide: /btw 分叉侧边提问（首行 step_index = 42 > 0）
 * - subagent: 子代理轨迹（首行 source = SYSTEM）
 */
export function createFixtureBrainDir() {
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), "npp-fixture-"));
  const baseMs = Date.parse("2026-12-25T08:00:00Z");

  // 1) 主对话（ready，7 轮）
  const mainLines = [];
  let stepIdx = 0;
  for (let turn = 1; turn <= 7; turn++) {
    const tMs = baseMs + turn * 60_000;
    const hugeTail = turn === 7 ? "甲".repeat(1800) : "";
    mainLines.push(
      JSON.stringify({
        step_index: stepIdx++,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(tMs).toISOString(),
        content: `<USER_REQUEST>\n第${turn}轮用户提问 ${hugeTail}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nSECRET_TIME_META_${turn}\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nMODEL_SWITCH_META\n</USER_SETTINGS_CHANGE>`,
      })
    );
    mainLines.push(
      JSON.stringify({
        step_index: stepIdx++,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(tMs + 1000).toISOString(),
        thinking: "INTERNAL_THINKING_MUST_NOT_LEAK",
        content: "我先调工具查一下内部文件",
        tool_calls: [
          {
            name: "run_command",
            args: { CommandLine: "SECRET_TOOL_ARG_TOKEN_12345" },
          },
        ],
      })
    );
    mainLines.push(
      JSON.stringify({
        step_index: stepIdx++,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: new Date(tMs + 2000).toISOString(),
        content: "TERMINAL_STDOUT_FULL_FILE_DUMP_99999",
      })
    );
    mainLines.push(
      JSON.stringify({
        step_index: stepIdx++,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: new Date(tMs + 3000).toISOString(),
        content: "<SYSTEM_MESSAGE>INTERNAL_SYSTEM_WAKEUP_88888</SYSTEM_MESSAGE>",
      })
    );
    mainLines.push(
      JSON.stringify({
        step_index: stepIdx++,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(tMs + 4000).toISOString(),
        thinking: "FINAL_THINKING_MUST_NOT_LEAK",
        content: `第${turn}轮AI最终结论回复`,
      })
    );
  }
  writeTranscript(brainDir, FIXTURE_IDS.mainReady, mainLines);

  // 2) 另一条后台执行中对话（人机对话时间早于 mainReady，但工具输出时间晚于 mainReady）
  const altDialogueTime = new Date(baseMs + 2 * 60_000).toISOString();
  const altLateToolTime = new Date(baseMs + 30 * 60_000).toISOString();
  writeTranscript(brainDir, FIXTURE_IDS.mainAltRunning, [
    JSON.stringify({
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: altDialogueTime,
      content: "<USER_REQUEST>\n后台长任务日志检查\n</USER_REQUEST>",
    }),
    JSON.stringify({
      step_index: 1,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      created_at: altLateToolTime,
      content: "background tool output still streaming",
    }),
  ]);

  // 3) /btw 侧边分叉对话（step_index 从 42 开始，必须被过滤）
  writeTranscript(brainDir, FIXTURE_IDS.btwSide, [
    JSON.stringify({
      step_index: 42,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: new Date(baseMs + 40 * 60_000).toISOString(),
      content: "<USER_REQUEST>\n顺便问一下侧边问题\n</USER_REQUEST>",
    }),
  ]);

  // 4) 子代理轨迹（SYSTEM 起步，必须被过滤）
  writeTranscript(brainDir, FIXTURE_IDS.subagent, [
    JSON.stringify({
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: new Date(baseMs + 45 * 60_000).toISOString(),
      content: "<SYSTEM_MESSAGE>subagent start</SYSTEM_MESSAGE>",
    }),
  ]);

  return brainDir;
}

/**
 * 跨平台探测本机 Chrome / Edge / Chromium 可执行文件路径
 */
export function resolveBrowserExecutable() {
  const envBin = (process.env.CHROME_BIN || "").trim();
  if (envBin && fs.existsSync(envBin)) {
    return envBin;
  }

  const candidates = [];
  if (process.platform === "win32") {
    const pf = process.env["ProgramFiles"] || "C:\\Program Files";
    const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const localApp = process.env.LOCALAPPDATA || "";
    candidates.push(
      path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
      localApp ? path.join(localApp, "Google", "Chrome", "Application", "chrome.exe") : "",
      path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe")
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"
    );
  } else {
    for (const cmd of ["google-chrome", "chromium", "chromium-browser", "microsoft-edge"]) {
      try {
        const out = execFileSync("which", [cmd], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        if (out) candidates.push(out.split(/\r?\n/)[0]);
      } catch {
        // ignore missing binary
      }
    }
  }

  return candidates.find((p) => p && fs.existsSync(p)) || null;
}
