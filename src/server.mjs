import fs from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  DEFAULT_BRAIN_DIR,
  DEFAULT_TEMPLATE_PERSONA_PATH,
  PROJECT_ROOT,
  THINKING_LEVEL_OPTIONS,
  ensurePersonaFile,
  getModelOptions,
  getTranscriptPath,
  inspectTranscriptSummary,
  listTopLevelConversations,
  loadUiPrefs,
  predictNextSentences,
  redactSecrets,
  resolveDeepSeekApiKey,
  resolveGeminiApiKey,
  resolvePersonaPaths,
  resolvePrefsPath,
  resolveProviderConfig,
  saveUiPrefs,
} from "./core.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const APP_URI = "ui://next-prompt-predictor/app.html";
export const APP_MIME_TYPE = "text/html;profile=mcp-app";

function parseCliArgs(argv) {
  let personaArg = "";
  let defaultPersonaArg = "";
  let prefsArg = "";
  let appHtmlPath =
    process.env.PREDICTOR_APP_HTML ||
    path.resolve(PROJECT_ROOT, "dist", "app.html");
  let brainDir = DEFAULT_BRAIN_DIR;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--app-html" && argv[i + 1]) {
      appHtmlPath = path.resolve(argv[++i]);
    } else if (arg.startsWith("--app-html=")) {
      appHtmlPath = path.resolve(arg.slice("--app-html=".length));
    } else if (arg === "--persona" && argv[i + 1]) {
      personaArg = argv[++i];
    } else if (arg.startsWith("--persona=")) {
      personaArg = arg.slice("--persona=".length);
    } else if (arg === "--default-persona" && argv[i + 1]) {
      defaultPersonaArg = argv[++i];
    } else if (arg.startsWith("--default-persona=")) {
      defaultPersonaArg = arg.slice("--default-persona=".length);
    } else if (arg === "--prefs" && argv[i + 1]) {
      prefsArg = argv[++i];
    } else if (arg.startsWith("--prefs=")) {
      prefsArg = arg.slice("--prefs=".length);
    } else if (arg === "--brain-dir" && argv[i + 1]) {
      brainDir = path.resolve(argv[++i]);
    } else if (arg.startsWith("--brain-dir=")) {
      brainDir = path.resolve(arg.slice("--brain-dir=".length));
    }
  }

  const { personaPath, defaultPersonaPath } = resolvePersonaPaths({
    personaArg,
    defaultPersonaArg,
  });
  const prefsPath = resolvePrefsPath({ prefsArg, personaPath });

  return {
    appHtmlPath,
    personaPath,
    defaultPersonaPath,
    prefsPath,
    brainDir,
  };
}

const HOST_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function scanMetaForConversationId(obj, depth = 0, visited = new Set()) {
  if (!obj || typeof obj !== "object" || depth > 4 || visited.has(obj)) {
    return null;
  }
  visited.add(obj);
  for (const [k, v] of Object.entries(obj)) {
    if (
      typeof v === "string" &&
      /conversation|cascade|root/i.test(k) &&
      HOST_UUID_RE.test(v.trim())
    ) {
      return v.trim();
    }
    if (v && typeof v === "object") {
      const nested = scanMetaForConversationId(v, depth + 1, visited);
      if (nested) return nested;
    }
  }
  return null;
}

function extractHostConversationIdFromMeta(meta) {
  if (!meta || typeof meta !== "object") return null;
  const directCandidates = [
    meta.conversationId,
    meta.trajectoryId,
    meta["com.google.antigravity/conversationId"],
    meta["com.google.antigravity/conversation"]?.conversationId,
    meta["com.google.antigravity/context"]?.conversationId,
  ];
  for (const val of directCandidates) {
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return scanMetaForConversationId(meta);
}

async function buildPollState(
  config,
  { selectedConversationId = "", followLatest = true, hostMeta = null } = {}
) {
  const listing = await listTopLevelConversations({
    brainDir: config.brainDir,
    limit: 25,
  });

  const conversations = listing.conversations;
  const hostConversationId =
    extractHostConversationIdFromMeta(hostMeta) ||
    (process.env.ANTIGRAVITY_CONVERSATION_ID || "").trim() ||
    null;

  let activeConv = null;
  if (!followLatest && selectedConversationId) {
    activeConv =
      conversations.find((c) => c.id === selectedConversationId) || null;
    if (!activeConv) {
      const tPath = getTranscriptPath(selectedConversationId, config.brainDir);
      const summary = tPath ? inspectTranscriptSummary(tPath) : null;
      if (summary) {
        activeConv = {
          id: selectedConversationId,
          title: summary.fallbackTitle,
          runState:
            summary.turnStatus === "ready"
              ? "RUN_STATE_IDLE"
              : "RUN_STATE_RUNNING",
          latestStepIndex: summary.latestStepIndex,
          latestReadyPlannerStepIndex: summary.latestReadyPlannerStepIndex,
          lastCompletedPlannerStepIndex: summary.lastCompletedPlannerStepIndex,
          turnStatus: summary.turnStatus,
          updatedAtMs: summary.lastActivityAtMs || summary.mtimeMs,
          source: "manual_selected",
        };
      }
    }
  }

  if (!activeConv && conversations.length > 0) {
    activeConv = conversations[0];
  }

  const effectivePersonaPath = ensurePersonaFile(
    config.personaPath,
    config.defaultPersonaPath || DEFAULT_TEMPLATE_PERSONA_PATH
  );
  const prefs = loadUiPrefs(config.prefsPath);
  const providerConfig = resolveProviderConfig();

  return {
    conversations,
    discoverySource: listing.discoverySource,
    lsStatus: listing.lsStatus,
    hostConversationId,
    activeConversationId: activeConv?.id || null,
    activeTitle: activeConv?.title || "暂无活跃主对话",
    latestStepIndex: activeConv?.latestStepIndex ?? null,
    latestReadyPlannerStepIndex:
      activeConv?.latestReadyPlannerStepIndex ?? null,
    lastCompletedPlannerStepIndex:
      activeConv?.lastCompletedPlannerStepIndex ?? null,
    turnStatus: activeConv?.turnStatus || "empty",
    provider: providerConfig.provider,
    hasApiKey:
      providerConfig.provider === "deepseek"
        ? Boolean(resolveDeepSeekApiKey())
        : Boolean(resolveGeminiApiKey()),
    model: prefs.model,
    modelOptions: getModelOptions(),
    thinkingLevel: prefs.thinkingLevel,
    thinkingLevelOptions: THINKING_LEVEL_OPTIONS,
    prefs,
    personaPath: effectivePersonaPath,
    personaFileUri: pathToFileURL(effectivePersonaPath).href,
    checkedAt: new Date().toISOString(),
  };
}

export function createPredictorServer(customOpts = {}) {
  const cliOpts = parseCliArgs(process.argv.slice(2));
  const config = { ...cliOpts, ...customOpts };
  config.personaPath = ensurePersonaFile(
    config.personaPath,
    config.defaultPersonaPath || DEFAULT_TEMPLATE_PERSONA_PATH
  );
  if (!config.prefsPath) {
    config.prefsPath = resolvePrefsPath({ personaPath: config.personaPath });
  }

  const server = new Server(
    {
      name: "next-prompt-predictor",
      version: "0.4.3",
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    }
  );

  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    return {
      resources: [
        {
          uri: APP_URI,
          name: "下一句预测侧边栏",
          description:
            "Antigravity 右侧边栏下一句输入预测单文件应用（MCP App）",
          mimeType: APP_MIME_TYPE,
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    };
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    if (request.params.uri !== APP_URI) {
      throw new Error(`未知的 UI 资源 URI: ${request.params.uri}`);
    }
    if (!fs.existsSync(config.appHtmlPath)) {
      throw new Error(
        `未找到打包后的前端单文件 HTML: ${config.appHtmlPath}（请先运行 npm run build）`
      );
    }
    const html = fs.readFileSync(config.appHtmlPath, "utf8");
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: APP_MIME_TYPE,
          text: html,
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    };
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: [
        {
          name: "open_panel",
          title: "下一句预测",
          description:
            "在右侧边栏打开「下一句预测」面板，自动跟随最近更新的顶层主对话并生成 3 条真人语气的候选下一句。",
          inputSchema: {
            type: "object",
            properties: {
              conversationId: {
                type: "string",
                description: "可选：初始锁定的会话 ID（留空则自动跟随最新顶层主对话）",
              },
            },
          },
          annotations: {
            readOnlyHint: true,
          },
          _meta: {
            ui: {
              resourceUri: APP_URI,
              visibility: ["model", "app"],
            },
            "ui/resourceUri": APP_URI,
            "com.google.antigravity/ui": {
              entrypoints: [
                {
                  type: "aux_pane",
                  title: "下一句预测",
                  hideFloatingComposer: true,
                },
              ],
            },
          },
        },
        {
          name: "app_poll_state",
          title: "轻量检查主对话 step_index",
          description:
            "仅供侧边栏前端定时轻量检查会话列表与最新 step_index，不调用大模型、不消耗配额。",
          inputSchema: {
            type: "object",
            properties: {
              selectedConversationId: {
                type: "string",
              },
              followLatest: {
                type: "boolean",
              },
            },
          },
          annotations: {
            readOnlyHint: true,
          },
          _meta: {
            ui: {
              visibility: ["app"],
            },
          },
        },
        {
          name: "app_predict_next",
          title: "生成场景自适应候选下一句",
          description:
            "仅供侧边栏前端在检测到新一轮 PLANNER_RESPONSE 完成或用户主动刷新/按草稿扩写时调用一次。",
          inputSchema: {
            type: "object",
            properties: {
              conversationId: {
                type: "string",
              },
              forceRefresh: {
                type: "boolean",
              },
              model: {
                type: "string",
              },
              thinkingLevel: {
                type: "string",
              },
              draftHint: {
                type: "string",
              },
            },
            required: ["conversationId"],
          },
          annotations: {
            readOnlyHint: true,
          },
          _meta: {
            ui: {
              visibility: ["app"],
            },
          },
        },
        {
          name: "app_save_prefs",
          title: "保存模型与常用语偏好",
          description:
            "仅供侧边栏前端将模型选择与常用语键盘配置持久化到 plugin_data/ui_prefs.json。",
          inputSchema: {
            type: "object",
            properties: {
              model: {
                type: "string",
              },
              thinkingLevel: {
                type: "string",
              },
              quickPhrases: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    label: { type: "string" },
                    text: { type: "string" },
                  },
                  required: ["label", "text"],
                },
              },
            },
          },
          annotations: {
            readOnlyHint: false,
          },
          _meta: {
            ui: {
              visibility: ["app"],
            },
          },
        },
      ],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params.name;
    const args = request.params.arguments || {};
    const hostMeta = request.params._meta || null;

    try {
      if (toolName === "open_panel") {
        const requestedConvId =
          typeof args.conversationId === "string"
            ? args.conversationId.trim()
            : "";
        const openState = await buildPollState(config, {
          selectedConversationId: requestedConvId,
          followLatest: !requestedConvId,
          hostMeta,
        });
        return {
          content: [
            {
              type: "text",
              text: `已打开「下一句预测」侧边栏（当前绑定会话：${openState.activeTitle}，最新 step_index=${openState.latestStepIndex ?? "无"}）。`,
            },
          ],
          structuredContent: {
            kind: "init_state",
            requestedConversationId: requestedConvId || null,
            ...openState,
          },
        };
      }

      if (toolName === "app_poll_state") {
        const selectedConversationId =
          typeof args.selectedConversationId === "string"
            ? args.selectedConversationId.trim()
            : "";
        const followLatest = args.followLatest !== false;
        const state = await buildPollState(config, {
          selectedConversationId,
          followLatest,
          hostMeta,
        });
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: {
            kind: "poll_state",
            ...state,
          },
        };
      }

      if (toolName === "app_predict_next") {
        const conversationId =
          typeof args.conversationId === "string"
            ? args.conversationId.trim()
            : "";
        if (!conversationId) {
          throw new Error("缺少 conversationId 参数");
        }
        const prefs = loadUiPrefs(config.prefsPath);
        const requestedModel =
          typeof args.model === "string" && args.model.trim()
            ? args.model.trim()
            : prefs.model;
        const requestedThinking =
          typeof args.thinkingLevel === "string" && args.thinkingLevel.trim()
            ? args.thinkingLevel.trim()
            : prefs.thinkingLevel;
        const draftHint =
          typeof args.draftHint === "string" ? args.draftHint : "";
        const prediction = await predictNextSentences({
          conversationId,
          brainDir: config.brainDir,
          personaPath: config.personaPath,
          defaultPersonaPath:
            config.defaultPersonaPath || DEFAULT_TEMPLATE_PERSONA_PATH,
          model: requestedModel,
          thinkingLevel: requestedThinking,
          draftHint,
          quickPhrases: prefs.quickPhrases,
          forceRefresh: Boolean(args.forceRefresh),
        });
        return {
          content: [{ type: "text", text: "predicted" }],
          structuredContent: {
            kind: "prediction_result",
            ...prediction,
          },
        };
      }

      if (toolName === "app_save_prefs") {
        const saved = saveUiPrefs(config.prefsPath, {
          model: typeof args.model === "string" ? args.model : undefined,
          thinkingLevel:
            typeof args.thinkingLevel === "string"
              ? args.thinkingLevel
              : undefined,
          quickPhrases: Array.isArray(args.quickPhrases)
            ? args.quickPhrases
            : undefined,
        });
        return {
          content: [{ type: "text", text: "saved" }],
          structuredContent: {
            kind: "prefs_saved",
            prefs: saved,
          },
        };
      }

      throw new Error(`未知工具调用: ${toolName}`);
    } catch (err) {
      const apiKey = resolveGeminiApiKey();
      const deepSeekKey = resolveDeepSeekApiKey();
      const safeMsg = redactSecrets(err?.message || String(err), [
        apiKey,
        deepSeekKey,
        process.env.ANTIGRAVITY_CSRF_TOKEN || "",
      ]);
      return {
        isError: true,
        content: [{ type: "text", text: safeMsg }],
        structuredContent: {
          kind: "error",
          error: safeMsg,
        },
      };
    }
  });

  return server;
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  const server = createPredictorServer();
  const transport = new StdioServerTransport();
  server.connect(transport).catch((err) => {
    const safe = redactSecrets(err?.message || String(err), [
      process.env.GEMINI_API_KEY || "",
      process.env.DEEPSEEK_API_KEY || "",
      process.env.OPENAI_API_KEY || "",
      process.env.ANTIGRAVITY_CSRF_TOKEN || "",
    ]);
    process.stderr.write(`[next-prompt-predictor] fatal: ${safe}\n`);
    process.exit(1);
  });
}
