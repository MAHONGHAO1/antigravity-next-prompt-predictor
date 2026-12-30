import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { inspectTranscriptSummary } from "./transcript.mjs";

export const DEFAULT_BRAIN_DIR =
  process.env.ANTIGRAVITY_BRAIN_DIR ||
  path.join(os.homedir(), ".gemini", "antigravity", "brain");

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let cachedLsList = { key: "", checkedAt: 0, result: null };

/**
 * 直连本地回环调用 Antigravity ConversationService/ListConversations（绝不走系统 HTTP 代理）
 */
export function callListConversationsRpc({
  lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS,
  csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN,
  timeoutMs = 1800,
} = {}) {
  return new Promise((resolve) => {
    if (!lsAddress || !csrfToken) {
      resolve({ ok: false, reason: "missing_ls_env", conversations: [] });
      return;
    }

    const cacheKey = `${lsAddress}|${csrfToken}`;
    const now = Date.now();
    if (
      cachedLsList.result &&
      cachedLsList.key === cacheKey &&
      now - cachedLsList.checkedAt < 2200
    ) {
      resolve(cachedLsList.result);
      return;
    }

    const cleanAddr = lsAddress.replace(/^https?:\/\//i, "");
    const [hostPart, portPart] = cleanAddr.split(":");
    const hostname =
      !hostPart || hostPart === "localhost" ? "127.0.0.1" : hostPart;
    const port = Number(portPart);
    if (!port) {
      resolve({ ok: false, reason: "invalid_ls_port", conversations: [] });
      return;
    }

    const payload = JSON.stringify({
      pageSize: 40,
      parentConversationId: "",
      includeArchived: false,
    });

    const req = http.request(
      {
        hostname,
        port,
        path: "/product.v1.ConversationService/ListConversations",
        method: "POST",
        agent: false,
        timeout: timeoutMs,
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "Content-Length": Buffer.byteLength(payload),
          "x-antigravity-csrf-token": csrfToken,
          "x-codeium-csrf-token": csrfToken,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          if (res.statusCode !== 200) {
            resolve({
              ok: false,
              reason: `http_${res.statusCode}`,
              conversations: [],
            });
            return;
          }
          try {
            const parsed = JSON.parse(raw);
            const result = {
              ok: true,
              reason: "ok",
              conversations: Array.isArray(parsed.conversations)
                ? parsed.conversations
                : [],
            };
            cachedLsList = { key: cacheKey, checkedAt: Date.now(), result };
            resolve(result);
          } catch {
            resolve({ ok: false, reason: "bad_json", conversations: [] });
          }
        });
      }
    );

    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false, reason: "timeout", conversations: [] });
    });
    req.on("error", () => {
      resolve({ ok: false, reason: "connect_error", conversations: [] });
    });
    req.write(payload);
    req.end();
  });
}

function isSideOrChildConversationMeta(conv) {
  if (!conv || !conv.id) return true;
  if (conv.annotations?.archived === true) return true;
  const meta = conv.metadata || {};
  if (meta.parentConversationId) return true;
  if (meta.rootConversationId && meta.rootConversationId !== conv.id) {
    return true;
  }
  const allTags = [
    ...(Array.isArray(meta.tags) ? meta.tags : []),
    ...(Array.isArray(conv.annotations?.tags) ? conv.annotations.tags : []),
  ].map((t) => String(t).toLowerCase());
  if (allTags.some((t) => t === "btw" || t.includes("side"))) {
    return true;
  }
  return false;
}

export function getTranscriptPath(conversationId, brainDir = DEFAULT_BRAIN_DIR) {
  if (!UUID_RE.test(String(conversationId || ""))) return null;
  return path.join(
    brainDir,
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl"
  );
}

/**
 * 列出最近更新的顶层主对话（结合 ConversationService.ListConversations 与本地 transcript.jsonl 真实人机对话时间，过滤 /btw 与子代理）
 */
export async function listTopLevelConversations({
  brainDir = DEFAULT_BRAIN_DIR,
  lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS,
  csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN,
  limit = 20,
} = {}) {
  const rpc = await callListConversationsRpc({ lsAddress, csrfToken });
  const items = [];

  if (rpc.ok && rpc.conversations.length > 0) {
    for (const conv of rpc.conversations) {
      if (isSideOrChildConversationMeta(conv)) continue;
      const tPath = getTranscriptPath(conv.id, brainDir);
      if (!tPath) continue;
      const summary = inspectTranscriptSummary(tPath);
      if (!summary || !summary.isTopLevelUserConversation) continue;

      const rawTitle = (
        conv.annotations?.title ||
        conv.state?.summary ||
        summary.fallbackTitle ||
        ""
      )
        .replace(/\s+/g, " ")
        .trim();
      const title =
        rawTitle.length > 42
          ? `${rawTitle.slice(0, 42)}…`
          : rawTitle || summary.fallbackTitle;

      const runState = conv.state?.runState || "RUN_STATE_UNKNOWN";
      items.push({
        id: conv.id,
        title,
        runState,
        latestStepIndex: summary.latestStepIndex,
        latestReadyPlannerStepIndex: summary.latestReadyPlannerStepIndex,
        lastCompletedPlannerStepIndex: summary.lastCompletedPlannerStepIndex,
        turnStatus:
          runState === "RUN_STATE_RUNNING" &&
          summary.latestReadyPlannerStepIndex === null
            ? "running"
            : summary.turnStatus,
        updatedAtMs:
          summary.lastDialogueAtMs ||
          summary.lastActivityAtMs ||
          summary.mtimeMs,
        source: "conversation_service",
      });
    }
  } else {
    let entries = [];
    try {
      entries = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      entries = [];
    }

    const candidates = [];
    for (const ent of entries) {
      if (!ent.isDirectory() || !UUID_RE.test(ent.name)) continue;
      const tPath = getTranscriptPath(ent.name, brainDir);
      if (!tPath) continue;
      try {
        const st = fs.statSync(tPath);
        candidates.push({ id: ent.name, tPath, mtimeMs: st.mtimeMs });
      } catch {
        // 无 transcript.jsonl 的目录跳过
      }
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const c of candidates.slice(0, 45)) {
      const summary = inspectTranscriptSummary(c.tPath);
      if (!summary || !summary.isTopLevelUserConversation) continue;
      items.push({
        id: c.id,
        title: summary.fallbackTitle,
        runState:
          summary.turnStatus === "ready"
            ? "RUN_STATE_IDLE"
            : "RUN_STATE_RUNNING",
        latestStepIndex: summary.latestStepIndex,
        latestReadyPlannerStepIndex: summary.latestReadyPlannerStepIndex,
        lastCompletedPlannerStepIndex: summary.lastCompletedPlannerStepIndex,
        turnStatus: summary.turnStatus,
        updatedAtMs:
          summary.lastDialogueAtMs ||
          summary.lastActivityAtMs ||
          summary.mtimeMs,
        source: "brain_transcript",
      });
    }
  }

  items.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  return {
    discoverySource: rpc.ok ? "conversation_service" : "brain_transcript",
    lsStatus: rpc.reason,
    conversations: items.slice(0, limit),
  };
}
