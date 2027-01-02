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
  FAST_TRACK_MODEL,
  LENGTH_MODE_OPTIONS,
  MODEL_OPTIONS,
  PROJECT_ROOT,
  THINKING_LEVEL_OPTIONS,
  appendPersonaRules,
  buildLocalOpenLoopRadar,
  computeMemoryStats,
  defaultModelHealth,
  deleteDistilledPersonaRule,
  deleteStyleMemory,
  distillPersonaSuggestions,
  ensurePersonaFile,
  getTranscriptPath,
  inspectLatestTurnRadarInputs,
  inspectTranscriptSummary,
  inspectWorkspaceGitState,
  listDistilledPersonaRules,
  listStyleMemoryEntries,
  listTopLevelConversations,
  loadUiPrefs,
  normalizeMemoryReplyText,
  predictNextSentences,
  recordStyleMemory,
  redactSecrets,
  resolveGeminiApiKey,
  resolveMemoryPath,
  resolvePersonaPaths,
  resolvePrefsPath,
  saveUiPrefs,
  steerPromptText,
  togglePinStyleMemory,
} from "./core.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const APP_URI = "ui://next-prompt-predictor/app.html";
export const APP_MIME_TYPE = "text/html;profile=mcp-app";

function parseCliArgs(argv) {
  let personaArg = "";
  let defaultPersonaArg = "";
  let prefsArg = "";
  let memoryArg = "";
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
    } else if (arg === "--memory" && argv[i + 1]) {
      memoryArg = argv[++i];
    } else if (arg.startsWith("--memory=")) {
      memoryArg = arg.slice("--memory=".length);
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
  const memoryPath = resolveMemoryPath({ memoryArg, prefsPath, personaPath });

  return {
    appHtmlPath,
    personaPath,
    defaultPersonaPath,
    prefsPath,
    memoryPath,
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
  const memoryStats = computeMemoryStats(config.memoryPath, 20, {
    lastDistilledAt: prefs.lastDistilledAt,
  });
  const distilledSummary = listDistilledPersonaRules(
    effectivePersonaPath,
    config.defaultPersonaPath || DEFAULT_TEMPLATE_PERSONA_PATH
  );

  let radar = null;
  if (activeConv?.id && activeConv.turnStatus !== "empty") {
    const activeTranscriptPath = getTranscriptPath(
      activeConv.id,
      config.brainDir
    );
    const radarInputs = activeTranscriptPath
      ? inspectLatestTurnRadarInputs(activeTranscriptPath)
      : null;
    if (radarInputs) {
      const gitState = inspectWorkspaceGitState(
        radarInputs.executionSignals?._rawPathsForGitOnly || []
      );
      radar = buildLocalOpenLoopRadar({
        executionSignals: radarInputs.executionSignals,
        gitState,
        aiClosingHook: radarInputs.aiClosingHook,
        turnStatus: activeConv.turnStatus || "ready",
      });
    }
  }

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
    radar,
    hasApiKey: Boolean(resolveGeminiApiKey()),
    model: prefs.model,
    modelOptions: MODEL_OPTIONS,
    thinkingLevel: prefs.thinkingLevel,
    thinkingLevelOptions: THINKING_LEVEL_OPTIONS,
    lengthMode: prefs.lengthMode,
    lengthModeOptions: LENGTH_MODE_OPTIONS,
    dualTrack: prefs.dualTrack,
    fastTrackModel: FAST_TRACK_MODEL,
    memoryStats,
    distilledRuleCount: distilledSummary.count,
    maxDistilledRules: distilledSummary.maxRules,
    remainingDistillSlots: distilledSummary.remainingSlots,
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
  if (!config.memoryPath) {
    config.memoryPath = resolveMemoryPath({
      prefsPath: config.prefsPath,
      personaPath: config.personaPath,
    });
  }

  const server = new Server(
    {
      name: "next-prompt-predictor",
      version: "0.7.1",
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
            "在右侧边栏打开「下一句预测」面板，自动绑定当前顶层主对话并按提示词专家风格生成 3~4 条候选下一句。",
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
              lengthMode: {
                type: "string",
              },
              track: {
                type: "string",
              },
              draftHint: {
                type: "string",
              },
              draftMode: {
                type: "string",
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
          name: "app_save_prefs",
          title: "保存模型、详略档位、双轨与常用语偏好",
          description:
            "仅供侧边栏前端将模型、思考深度、详略档位、双轨开关与常用语键盘配置持久化到 plugin_data/ui_prefs.json。",
          inputSchema: {
            type: "object",
            properties: {
              model: {
                type: "string",
              },
              thinkingLevel: {
                type: "string",
              },
              lengthMode: {
                type: "string",
              },
              dualTrack: {
                type: "boolean",
              },
              lastDistilledAt: {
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
        {
          name: "app_record_feedback",
          title: "记录本机私有采纳反馈",
          description:
            "仅供侧边栏前端将用户真实发送与采纳结果写入本机 plugin_data/style_memory.jsonl 用于 Few-Shot 风格对齐。",
          inputSchema: {
            type: "object",
            properties: {
              conversationId: { type: "string" },
              stepIndex: { type: "number" },
              outcome: { type: "string" },
              aiHook: { type: "string" },
              userReply: { type: "string" },
              predictedTop1: { type: "string" },
              scene: { type: "string" },
              domains: {
                type: "array",
                items: { type: "string" },
              },
              pinned: { type: "boolean" },
            },
            required: ["userReply"],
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
        {
          name: "app_manage_memory",
          title: "管理本机私有自学习记忆",
          description:
            "仅供侧边栏记忆抽屉列出、钉选黄金样例或删除噪音记忆条目。",
          inputSchema: {
            type: "object",
            properties: {
              action: {
                type: "string",
                enum: ["list", "pin", "delete"],
              },
              id: { type: "string" },
              limit: { type: "number" },
            },
            required: ["action"],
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
        {
          name: "app_steer_prompt",
          title: "1 秒定向微调输入框文本",
          description:
            "仅供侧边栏前端对当前输入框文本执行更严、缩一半、补验收、拆要点或唱反调的极速定向微调。",
          inputSchema: {
            type: "object",
            properties: {
              baseText: { type: "string" },
              action: {
                type: "string",
                enum: [
                  "sharper",
                  "shorter",
                  "add_verify",
                  "bulletize",
                  "pushback",
                ],
              },
              conversationId: { type: "string" },
            },
            required: ["baseText", "action"],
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
          name: "app_distill_persona",
          title: "从本机记忆提炼画像习惯规则",
          description:
            "仅供侧边栏记忆抽屉对比本地采纳/改写/亲写样本与当前画像，生成 2～4 条非重复规则建议。",
          inputSchema: {
            type: "object",
            properties: {
              model: { type: "string" },
              thinkingLevel: { type: "string" },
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
          name: "app_apply_persona_rules",
          title: "原子追加勾选规则到私有画像",
          description:
            "仅供侧边栏记忆抽屉将用户勾选的习惯规则去重并原子追加至 persona_prompt.md 末尾专属小节。",
          inputSchema: {
            type: "object",
            properties: {
              rules: {
                type: "array",
                items: { type: "string" },
              },
            },
            required: ["rules"],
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
        {
          name: "app_manage_persona_rules",
          title: "管理画像末尾蒸馏小节规则",
          description:
            "仅供侧边栏记忆抽屉列出或删除 persona_prompt.md 末尾专属蒸馏小节中的自动提炼规则，绝不触碰手写主画像。",
          inputSchema: {
            type: "object",
            properties: {
              action: {
                type: "string",
                enum: ["list", "delete"],
              },
              id: { type: "string" },
            },
            required: ["action"],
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
        const draftHint =
          typeof args.draftHint === "string" ? args.draftHint : "";
        if (!conversationId && !draftHint.trim()) {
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
        const requestedLengthMode =
          typeof args.lengthMode === "string" && args.lengthMode.trim()
            ? args.lengthMode.trim()
            : prefs.lengthMode;
        const requestedTrack =
          typeof args.track === "string" ? args.track.trim() : "default";
        const draftMode =
          typeof args.draftMode === "string" ? args.draftMode.trim() : "";
        const prediction = await predictNextSentences({
          conversationId,
          brainDir: config.brainDir,
          personaPath: config.personaPath,
          defaultPersonaPath:
            config.defaultPersonaPath || DEFAULT_TEMPLATE_PERSONA_PATH,
          memoryPath: config.memoryPath,
          lastDistilledAt: prefs.lastDistilledAt,
          model: requestedModel,
          thinkingLevel: requestedThinking,
          lengthMode: requestedLengthMode,
          track: requestedTrack,
          draftHint,
          draftMode,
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
          lengthMode:
            typeof args.lengthMode === "string" ? args.lengthMode : undefined,
          dualTrack:
            typeof args.dualTrack === "boolean" ? args.dualTrack : undefined,
          lastDistilledAt:
            typeof args.lastDistilledAt === "string"
              ? args.lastDistilledAt
              : undefined,
          quickPhrases: Array.isArray(args.quickPhrases)
            ? args.quickPhrases
            : undefined,
        });
        if (typeof args.model === "string" && args.model.trim()) {
          defaultModelHealth.clearModelCooldown(saved.model);
        }
        return {
          content: [{ type: "text", text: "saved" }],
          structuredContent: {
            kind: "prefs_saved",
            prefs: saved,
          },
        };
      }

      if (toolName === "app_record_feedback") {
        const prefs = loadUiPrefs(config.prefsPath);
        const outcome =
          typeof args.outcome === "string" ? args.outcome : "self_written";
        const userReply =
          typeof args.userReply === "string" ? args.userReply : "";
        const pinned = Boolean(args.pinned);
        const normalizedReply = normalizeMemoryReplyText(userReply);
        const matchedQuickPhrase =
          outcome === "self_written" &&
          !pinned &&
          Boolean(normalizedReply) &&
          Array.isArray(prefs.quickPhrases) &&
          prefs.quickPhrases.some((p) => {
            const pText = normalizeMemoryReplyText(p?.text || "");
            return (
              Boolean(pText) &&
              pText.toLowerCase() === normalizedReply.toLowerCase()
            );
          });

        if (matchedQuickPhrase) {
          const memoryStats = computeMemoryStats(config.memoryPath, 20, {
            lastDistilledAt: prefs.lastDistilledAt,
          });
          return {
            content: [{ type: "text", text: "skipped_quick_phrase" }],
            structuredContent: {
              kind: "feedback_recorded",
              recorded: false,
              memoryStats,
            },
          };
        }

        const rec = recordStyleMemory(config.memoryPath, {
          conversationId:
            typeof args.conversationId === "string" ? args.conversationId : "",
          stepIndex:
            typeof args.stepIndex === "number" ? args.stepIndex : null,
          outcome,
          aiHook: typeof args.aiHook === "string" ? args.aiHook : "",
          userReply,
          predictedTop1:
            typeof args.predictedTop1 === "string" ? args.predictedTop1 : "",
          scene: typeof args.scene === "string" ? args.scene : "",
          domains: Array.isArray(args.domains) ? args.domains : [],
          pinned,
        });
        const memoryStats = computeMemoryStats(config.memoryPath, 20, {
          lastDistilledAt: prefs.lastDistilledAt,
        });
        return {
          content: [{ type: "text", text: "recorded" }],
          structuredContent: {
            kind: "feedback_recorded",
            recorded: Boolean(rec.recorded),
            memoryStats,
          },
        };
      }

      if (toolName === "app_manage_memory") {
        const prefs = loadUiPrefs(config.prefsPath);
        const action = typeof args.action === "string" ? args.action.trim() : "list";
        const id = typeof args.id === "string" ? args.id.trim() : "";
        const limit =
          typeof args.limit === "number" && args.limit > 0
            ? Math.min(50, Math.floor(args.limit))
            : 25;
        if (action === "pin") {
          const out = togglePinStyleMemory(config.memoryPath, id);
          const memoryStats = computeMemoryStats(config.memoryPath, 20, {
            lastDistilledAt: prefs.lastDistilledAt,
          });
          return {
            content: [{ type: "text", text: out.ok ? "pinned" : out.error || "noop" }],
            structuredContent: {
              kind: "memory_list",
              ok: out.ok,
              error: out.error || "",
              entries: out.entries,
              memoryStats,
            },
          };
        }
        if (action === "delete") {
          const out = deleteStyleMemory(config.memoryPath, id);
          const memoryStats = computeMemoryStats(config.memoryPath, 20, {
            lastDistilledAt: prefs.lastDistilledAt,
          });
          return {
            content: [{ type: "text", text: out.ok ? "deleted" : "noop" }],
            structuredContent: {
              kind: "memory_list",
              ok: out.ok,
              entries: out.entries,
              memoryStats,
            },
          };
        }
        return {
          content: [{ type: "text", text: "listed" }],
          structuredContent: {
            kind: "memory_list",
            ok: true,
            entries: listStyleMemoryEntries(config.memoryPath, limit),
            memoryStats: computeMemoryStats(config.memoryPath, 20, {
              lastDistilledAt: prefs.lastDistilledAt,
            }),
          },
        };
      }

      if (toolName === "app_steer_prompt") {
        const baseText =
          typeof args.baseText === "string" ? args.baseText : "";
        const action = typeof args.action === "string" ? args.action.trim() : "";
        const conversationId =
          typeof args.conversationId === "string"
            ? args.conversationId.trim()
            : "";
        const steered = await steerPromptText({
          baseText,
          action,
          conversationId,
          brainDir: config.brainDir,
          personaPath: config.personaPath,
          defaultPersonaPath:
            config.defaultPersonaPath || DEFAULT_TEMPLATE_PERSONA_PATH,
        });
        return {
          content: [{ type: "text", text: "steered" }],
          structuredContent: {
            kind: "steer_result",
            ...steered,
          },
        };
      }

      if (toolName === "app_distill_persona") {
        const prefs = loadUiPrefs(config.prefsPath);
        const requestedModel =
          typeof args.model === "string" && args.model.trim()
            ? args.model.trim()
            : prefs.model;
        const requestedThinking =
          typeof args.thinkingLevel === "string" && args.thinkingLevel.trim()
            ? args.thinkingLevel.trim()
            : prefs.thinkingLevel;
        const distilled = await distillPersonaSuggestions({
          personaPath: config.personaPath,
          defaultPersonaPath:
            config.defaultPersonaPath || DEFAULT_TEMPLATE_PERSONA_PATH,
          memoryPath: config.memoryPath,
          model: requestedModel,
          thinkingLevel: requestedThinking,
        });
        let memoryStats = null;
        if (Array.isArray(distilled.rules) && distilled.rules.length === 0) {
          const savedPrefs = saveUiPrefs(config.prefsPath, {
            lastDistilledAt: new Date().toISOString(),
          });
          memoryStats = computeMemoryStats(config.memoryPath, 20, {
            lastDistilledAt: savedPrefs.lastDistilledAt,
          });
        }
        const distilledSummary = listDistilledPersonaRules(
          config.personaPath,
          config.defaultPersonaPath || DEFAULT_TEMPLATE_PERSONA_PATH
        );
        return {
          content: [{ type: "text", text: "distilled" }],
          structuredContent: {
            kind: "distill_result",
            ...distilled,
            distilledRuleCount: distilledSummary.count,
            maxDistilledRules: distilledSummary.maxRules,
            remainingDistillSlots: distilledSummary.remainingSlots,
            ...(memoryStats ? { memoryStats } : {}),
          },
        };
      }

      if (toolName === "app_apply_persona_rules") {
        const rules = Array.isArray(args.rules) ? args.rules : [];
        const applied = appendPersonaRules(
          config.personaPath,
          rules,
          config.defaultPersonaPath || DEFAULT_TEMPLATE_PERSONA_PATH
        );
        let prefs = loadUiPrefs(config.prefsPath);
        if (applied.ok && (applied.addedCount > 0 || applied.skippedCount > 0)) {
          prefs = saveUiPrefs(config.prefsPath, {
            lastDistilledAt: new Date().toISOString(),
          });
        }
        const memoryStats = computeMemoryStats(config.memoryPath, 20, {
          lastDistilledAt: prefs.lastDistilledAt,
        });
        return {
          content: [
            {
              type: "text",
              text: applied.ok ? "applied" : applied.error || "cap_reached",
            },
          ],
          structuredContent: {
            kind: "persona_rules_applied",
            ok: Boolean(applied.ok),
            capReached: Boolean(applied.capReached),
            error: applied.error || "",
            addedCount: applied.addedCount,
            skippedCount: applied.skippedCount,
            addedRules: applied.addedRules,
            distilledRuleCount: applied.existingCount,
            maxDistilledRules: applied.maxRules,
            remainingDistillSlots: applied.remainingSlots,
            memoryStats,
          },
        };
      }

      if (toolName === "app_manage_persona_rules") {
        const action =
          typeof args.action === "string" ? args.action.trim() : "list";
        const id = typeof args.id === "string" ? args.id.trim() : "";
        const defaultPersona =
          config.defaultPersonaPath || DEFAULT_TEMPLATE_PERSONA_PATH;
        if (action === "delete") {
          const out = deleteDistilledPersonaRule(
            config.personaPath,
            id,
            defaultPersona
          );
          return {
            content: [
              { type: "text", text: out.ok ? "deleted" : out.error || "noop" },
            ],
            structuredContent: {
              kind: "persona_rules_list",
              ok: Boolean(out.ok),
              error: out.error || "",
              rules: out.rules,
              count: out.count,
              maxRules: out.maxRules,
              remainingSlots: out.remainingSlots,
            },
          };
        }
        const listed = listDistilledPersonaRules(
          config.personaPath,
          defaultPersona
        );
        return {
          content: [{ type: "text", text: "listed" }],
          structuredContent: {
            kind: "persona_rules_list",
            ok: true,
            error: "",
            rules: listed.rules,
            count: listed.count,
            maxRules: listed.maxRules,
            remainingSlots: listed.remainingSlots,
          },
        };
      }

      throw new Error(`未知工具调用: ${toolName}`);
    } catch (err) {
      const apiKey = resolveGeminiApiKey();
      const safeMsg = redactSecrets(err?.message || String(err), [
        apiKey,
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
      process.env.ANTIGRAVITY_CSRF_TOKEN || "",
    ]);
    process.stderr.write(`[next-prompt-predictor] fatal: ${safe}\n`);
    process.exit(1);
  });
}
