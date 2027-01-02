import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps/app-with-deps";

const POLL_INTERVAL_MS = 2500;
const MAX_STEER_HISTORY = 5;

const STEER_ACTION_LABELS = {
  sharper: "更严",
  shorter: "缩一半",
  add_verify: "补验收",
  bulletize: "拆要点",
  pushback: "唱反调",
};

const FALLBACK_MODEL_OPTIONS = [
  {
    id: "gemini-4-hydrogen",
    label: "Gemini 4 Hydrogen · 强推理默认",
    shortLabel: "4 Hydrogen",
    supportedThinkingLevels: ["low", "medium", "high"],
  },
  {
    id: "gemini-3.8-flash",
    label: "Gemini 3.8 Flash · 稳快推理",
    shortLabel: "3.8 Flash",
    supportedThinkingLevels: ["low", "medium", "high"],
  },
  {
    id: "gemini-4-argon",
    label: "Gemini 4 Argon · 高效前沿",
    shortLabel: "4 Argon",
    supportedThinkingLevels: ["low", "medium", "high"],
  },
  {
    id: "gemini-4-neon",
    label: "Gemini 4 Neon · 旗舰快思考",
    shortLabel: "4 Neon",
    supportedThinkingLevels: ["low", "medium", "high"],
  },
  {
    id: "gemini-4-carbon",
    label: "Gemini 4 Carbon · 顶级深思考",
    shortLabel: "4 Carbon",
    supportedThinkingLevels: ["low", "medium", "high"],
  },
  {
    id: "gemini-3-flash-preview",
    label: "Gemini 3 Flash · 兼容预览",
    shortLabel: "3 Flash",
    supportedThinkingLevels: ["minimal", "low", "medium", "high"],
  },
  {
    id: "gemini-3.5-flash-lite",
    label: "Flash-Lite 3.5 · 轻量极速",
    shortLabel: "Flash-Lite 3.5",
    supportedThinkingLevels: ["minimal", "low", "medium", "high"],
  },
  {
    id: "gemini-3.1-flash-lite",
    label: "Flash-Lite 3.1 · 稳定兜底",
    shortLabel: "Flash-Lite 3.1",
    supportedThinkingLevels: ["minimal", "low", "medium", "high"],
  },
];

const FALLBACK_THINKING_OPTIONS = [
  { id: "minimal", label: "思考: 极简" },
  { id: "low", label: "思考: 低" },
  { id: "medium", label: "思考: 中" },
  { id: "high", label: "思考: 高" },
];

const FALLBACK_LENGTH_MODE_OPTIONS = [
  { id: "concise", label: "简洁" },
  { id: "adaptive", label: "自适应" },
  { id: "deep", label: "深度" },
];

const DEFAULT_QUICK_PHRASES = [
  { label: "确认开工", text: "确认，就按推荐方案直接开工。" },
  { label: "继续", text: "继续" },
  {
    label: "说人话",
    text: "说人话，直接讲核心结论和要怎么改，别堆术语。",
  },
  {
    label: "自查 Review",
    text: "把刚才的改动自己 review 一遍，重点查漏测、边界问题和多余改动。",
  },
  {
    label: "你实测了吗",
    text: "你自己实测验证过了吗？把真实输出或现象贴出来，别靠猜。",
  },
  {
    label: "先拷问方案",
    text: "先别动手，逐个追问我把未定决策和风险拍板清楚再改。",
  },
];

const elSelect = document.getElementById("session-select");
const elModelSelect = document.getElementById("model-select");
const elThinkingSelect = document.getElementById("thinking-select");
const elLengthSelect = document.getElementById("length-select");
const elBtnRefresh = document.getElementById("btn-refresh");
const elBtnPersona = document.getElementById("btn-persona");
const elStatusDot = document.getElementById("status-dot");
const elStatusText = document.getElementById("status-text");
const elMemoryBadge = document.getElementById("memory-badge");
const elMemoryDrawer = document.getElementById("memory-drawer");
const elChkDualTrack = document.getElementById("chk-dual-track");
const elMemorySummaryText = document.getElementById("memory-summary-text");
const elBtnDistill = document.getElementById("btn-distill");
const elBtnCloseMemory = document.getElementById("btn-close-memory");
const elMemoryTabs = document.getElementById("memory-tabs");
const elTabMemSamples = document.getElementById("tab-mem-samples");
const elTabPersonaRules = document.getElementById("tab-persona-rules");
const elMemoryList = document.getElementById("memory-list");
const elPersonaRulesPanel = document.getElementById("persona-rules-panel");
const elPersonaRulesList = document.getElementById("persona-rules-list");
const elDistillPanel = document.getElementById("distill-panel");
const elDistillBody = document.getElementById("distill-body");
const elDistillMeta = document.getElementById("distill-meta");
const elBtnGotoPersonaRules = document.getElementById("btn-goto-persona-rules");
const elBtnDistillBack = document.getElementById("btn-distill-back");
const elBtnApplyDistill = document.getElementById("btn-apply-distill");
const elUpgradeBanner = document.getElementById("upgrade-banner");
const elUpgradeText = document.getElementById("upgrade-text");
const elBtnApplyDeep = document.getElementById("btn-apply-deep");
const elBtnDismissDeep = document.getElementById("btn-dismiss-deep");
const elRadarStrip = document.getElementById("radar-strip");
const elCandidates = document.getElementById("candidates-area");
const elSteerBar = document.getElementById("steer-bar");
const elBtnSteerUndo = document.getElementById("btn-steer-undo");
const elSteerActionBtns = elSteerBar
  ? [...elSteerBar.querySelectorAll(".steer-chip[data-action]")]
  : [];
const elInput = document.getElementById("composer-input");
const elGuardBanner = document.getElementById("guard-banner");
const elGuardText = document.getElementById("guard-text");
const elBtnRebindWindow = document.getElementById("btn-rebind-window");
const elBtnSend = document.getElementById("btn-send");
const elBtnCopy = document.getElementById("btn-copy");
const elKeypadGrid = document.getElementById("keypad-grid");
const elKeypadEditor = document.getElementById("keypad-editor");
const elBtnEditKeypad = document.getElementById("btn-edit-keypad");
const elToast = document.getElementById("toast-msg");

// 会话级内存缓存（上限 24 会话）：严禁依赖浏览器持久化存储（sandbox srcdoc iframe 透明源会抛 SecurityError）
const sessionCache = new Map();
const MAX_SESSION_CACHE_ENTRIES = 24;

function setSessionCache(conversationId, entry) {
  if (!conversationId) return;
  if (sessionCache.has(conversationId)) {
    sessionCache.delete(conversationId);
  } else if (sessionCache.size >= MAX_SESSION_CACHE_ENTRIES) {
    const oldestKey = sessionCache.keys().next().value;
    if (oldestKey !== undefined) sessionCache.delete(oldestKey);
  }
  sessionCache.set(conversationId, entry);
}

const state = {
  connected: false,
  hasMessageCap: false,
  hasServerToolsCap: false,
  followLatest: false,
  initialBoundDone: false,
  selectedConversationId: "",
  hostConversationId: null,
  panelBoundConversationId: null,
  activeConversationId: null,
  activeTitle: "",
  conversations: [],
  latestStepIndex: null,
  latestReadyPlannerStepIndex: null,
  turnStatus: "empty",
  personaPath: "",
  personaFileUri: "",
  modelOptions: FALLBACK_MODEL_OPTIONS,
  selectedModel: FALLBACK_MODEL_OPTIONS[0].id,
  thinkingLevelOptions: FALLBACK_THINKING_OPTIONS,
  thinkingLevel: "medium",
  lengthModeOptions: FALLBACK_LENGTH_MODE_OPTIONS,
  lengthMode: "adaptive",
  dualTrack: true,
  memoryStats: null,
  memoryDrawerOpen: false,
  memoryDrawerTab: "samples",
  memoryEntries: [],
  distilledRuleCount: 0,
  maxDistilledRules: 12,
  remainingDistillSlots: 12,
  personaRules: [],
  personaRulesLoading: false,
  personaRulesError: "",
  personaRuleDeletingId: "",
  localRadar: null,
  predictionRadar: null,
  predictionRadarStep: null,
  composerEngaged: false,
  steerInFlight: false,
  steerActiveAction: "",
  steerHistory: [],
  distillViewOpen: false,
  distillInFlight: false,
  distillApplyInFlight: false,
  distillError: "",
  distillRules: [],
  distillSelectedIds: new Set(),
  distillSampleCount: 0,
  distillMetaText: "",
  quickPhrases: DEFAULT_QUICK_PHRASES.map((p) => ({ ...p })),
  prefsHydrated: false,
  keypadEditorOpen: false,
  candidates: [],
  activeCandidateIndex: -1,
  pickedCandidateIndex: -1,
  basedOnStepIndex: null,
  isDraftExpand: false,
  draftMode: "",
  lastAiClosingHook: "",
  lastScene: "",
  lastDomains: [],
  lastTrack: "",
  deepInFlight: false,
  interactionLocked: false,
  pendingDeepResult: null,
  fallbackNotice: "",
  lastPredictMeta: null,
  lastPredictedReadyKey: "",
  pollInFlight: false,
  predictInFlight: false,
  sendInFlight: false,
  errorText: "",
};

const FAST_ONLY_MODELS = new Set([
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3.1-flash-lite-preview",
]);

function canUseDualTrackForCurrentModel() {
  return Boolean(state.dualTrack) && !FAST_ONLY_MODELS.has(state.selectedModel);
}

let toastTimer = null;
let pollTimer = null;
let pendingInitToolResult = null;
let latestPredictSeq = 0;
let inFlightReadyKey = "";
let inFlightIsDraft = false;
let latestPrefsSaveSeq = 0;
let inFlightPrefsSaves = 0;
let latestSelectorChangeSeq = 0;
let latestSteerSeq = 0;
let latestDistillSeq = 0;
let latestPersonaRulesSeq = 0;
let lastSelectSig = "";
let selectDirty = false;
let lastModelSelectSig = "";
let modelSelectDirty = false;
let lastThinkingSelectSig = "";
let thinkingSelectDirty = false;
let lastLengthSelectSig = "";
let lengthSelectDirty = false;
let lastKeypadSig = "";
let lastCandidatesSig = "";
let lastGuardSig = "";
let lastMemoryBadgeSig = "";
let lastMemoryDrawerSig = "";
let lastMemoryListSig = "";
let lastPersonaRulesSig = "";
let lastRadarSig = "";
let lastSteerSig = "";
let lastDistillSig = "";

function showToast(msg, durationMs = 2400) {
  if (toastTimer) clearTimeout(toastTimer);
  elToast.textContent = msg;
  if (durationMs > 0) {
    toastTimer = setTimeout(() => {
      elToast.textContent = "";
    }, durationMs);
  }
}

function getDraftInfo() {
  const raw = elInput.value.trim();
  if (!raw) return { text: "", mode: "" };
  const matchesCandidate = state.candidates.some(
    (c) => String(c?.text || "").trim() === raw
  );
  if (matchesCandidate) return { text: "", mode: "" };
  const mode = raw.length > 25 || raw.includes("\n") ? "polish" : "expand";
  return { text: raw, mode };
}

function getDraftExpandHint() {
  return getDraftInfo().text;
}

function buildCurrentReadyKey() {
  if (
    !state.activeConversationId ||
    typeof state.latestReadyPlannerStepIndex !== "number"
  ) {
    return "";
  }
  return `${state.activeConversationId}:${state.latestReadyPlannerStepIndex}:${state.selectedModel}:${state.thinkingLevel}:${state.lengthMode}:${state.dualTrack ? "dt" : "st"}`;
}

function saveCurrentSessionCache() {
  if (!state.activeConversationId) return;
  setSessionCache(state.activeConversationId, {
    candidates: state.candidates,
    basedOnStepIndex: state.basedOnStepIndex,
    activeCandidateIndex: state.activeCandidateIndex,
    pickedCandidateIndex: state.pickedCandidateIndex,
    isDraftExpand: state.isDraftExpand,
    draftMode: state.draftMode,
    lastAiClosingHook: state.lastAiClosingHook,
    lastScene: state.lastScene,
    lastDomains: state.lastDomains,
    lastTrack: state.lastTrack,
    draftText: elInput.value,
  });
}

function cancelInFlightPrediction() {
  latestPredictSeq += 1;
  state.predictInFlight = false;
  state.deepInFlight = false;
  inFlightReadyKey = "";
  inFlightIsDraft = false;
  state.interactionLocked = false;
  state.pendingDeepResult = null;
  renderUpgradeBanner();
}

function cancelInFlightSteer() {
  latestSteerSeq += 1;
  if (state.steerInFlight || state.steerActiveAction) {
    state.steerInFlight = false;
    state.steerActiveAction = "";
    renderSteerBar();
  }
}

function restoreSessionCache(conversationId) {
  cancelInFlightPrediction();
  cancelInFlightSteer();
  state.composerEngaged = false;
  state.steerHistory = [];
  state.predictionRadar = null;
  state.predictionRadarStep = null;
  state.fallbackNotice = "";

  const cached = conversationId ? sessionCache.get(conversationId) : null;
  if (cached) {
    state.candidates = Array.isArray(cached.candidates)
      ? cached.candidates
      : [];
    state.basedOnStepIndex = cached.basedOnStepIndex ?? null;
    state.activeCandidateIndex =
      typeof cached.activeCandidateIndex === "number"
        ? cached.activeCandidateIndex
        : -1;
    state.pickedCandidateIndex =
      typeof cached.pickedCandidateIndex === "number"
        ? cached.pickedCandidateIndex
        : -1;
    state.isDraftExpand = Boolean(cached.isDraftExpand);
    state.draftMode = cached.draftMode || "";
    state.lastAiClosingHook = cached.lastAiClosingHook || "";
    state.lastScene = cached.lastScene || "";
    state.lastDomains = Array.isArray(cached.lastDomains) ? cached.lastDomains : [];
    state.lastTrack = cached.lastTrack || "";
    elInput.value = typeof cached.draftText === "string" ? cached.draftText : "";
    state.errorText = "";
  } else {
    state.candidates = [];
    state.basedOnStepIndex = null;
    state.activeCandidateIndex = -1;
    state.pickedCandidateIndex = -1;
    state.isDraftExpand = false;
    state.draftMode = "";
    state.lastAiClosingHook = "";
    state.lastScene = "";
    state.lastDomains = [];
    state.lastTrack = "";
    elInput.value = "";
    state.errorText = "";
  }
}

function markUserInteracted() {
  if (state.deepInFlight || state.lastTrack === "fast") {
    state.interactionLocked = true;
  }
}

function renderUpgradeBanner() {
  if (!elUpgradeBanner) return;
  const pending = state.pendingDeepResult;
  const visible = Boolean(pending && Array.isArray(pending.candidates) && pending.candidates.length > 0);
  elUpgradeBanner.classList.toggle("visible", visible);
  if (visible && elUpgradeText) {
    const label = pending.modelLabel || pending.model || "强模型";
    const sec =
      typeof pending.durationMs === "number" && pending.durationMs > 0
        ? ` (${(pending.durationMs / 1000).toFixed(1)}s)`
        : "";
    elUpgradeText.textContent = `✨ ${label} 深度版已就绪${sec}`;
  }
}

function applyThemeFromContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.theme = ctx.theme;
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

function extractContextConversationId(ctx) {
  if (!ctx || typeof ctx !== "object") return null;
  const candidates = [
    ctx.conversationId,
    ctx.trajectoryId,
    ctx["com.google.antigravity/conversationId"],
    ctx["com.google.antigravity/conversation"]?.conversationId,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim();
  }
  return null;
}

function computeSendGuard() {
  if (!state.connected || !state.hasMessageCap) {
    return {
      canDirectSend: false,
      canRebind: false,
      reason: "当前宿主环境无直发（message）权限，已禁用直发，请用「一键复制」。",
    };
  }

  const owningId = state.hostConversationId || state.panelBoundConversationId;
  if (!state.activeConversationId) {
    return {
      canDirectSend: false,
      canRebind: false,
      reason: "",
    };
  }

  if (owningId && state.activeConversationId !== owningId) {
    return {
      canDirectSend: false,
      canRebind: !state.hostConversationId,
      reason: state.hostConversationId
        ? "当前预览的是另一对话，为防误发已暂停直发，请用「一键复制」。"
        : "当前预览的是另一对话，防误发已暂停直发（可点「一键复制」）。",
    };
  }

  return {
    canDirectSend: true,
    canRebind: false,
    reason: "",
  };
}

function updateComposerControls() {
  const hasText = elInput.value.trim().length > 0;
  const draft = getDraftInfo();
  const draftHint = draft.text;
  const guard = computeSendGuard();
  const guardSig = `${guard.reason}|${guard.canRebind ? "1" : "0"}`;

  if (guardSig !== lastGuardSig) {
    lastGuardSig = guardSig;
    if (guard.reason) {
      elGuardText.textContent = guard.reason;
      elGuardBanner.classList.add("visible");
      elBtnRebindWindow.classList.toggle("visible", guard.canRebind);
      if (guard.canRebind) {
        elBtnRebindWindow.textContent = "设为本窗口并启用直发";
      }
    } else {
      elGuardText.textContent = "";
      elGuardBanner.classList.remove("visible");
      elBtnRebindWindow.classList.remove("visible");
    }
  }

  const sendDisabled = !guard.canDirectSend || !hasText || state.sendInFlight;
  if (elBtnSend.disabled !== sendDisabled) elBtnSend.disabled = sendDisabled;
  if (elBtnCopy.disabled !== !hasText) elBtnCopy.disabled = !hasText;

  const nextRefreshLabel =
    draft.mode === "polish"
      ? "专业润色"
      : draft.mode === "expand"
        ? "按草稿扩写"
        : "换一批";
  if (elBtnRefresh.textContent !== nextRefreshLabel) {
    elBtnRefresh.textContent = nextRefreshLabel;
  }
  elBtnRefresh.classList.toggle("expand-mode", Boolean(draftHint));

  const refreshDisabled =
    !state.connected ||
    (!state.activeConversationId && !draftHint) ||
    (state.predictInFlight && !draftHint);
  if (elBtnRefresh.disabled !== refreshDisabled) {
    elBtnRefresh.disabled = refreshDisabled;
  }

  const keypadButtons = elKeypadGrid.querySelectorAll(".key-btn");
  keypadButtons.forEach((btn) => {
    const disabled = state.sendInFlight || !state.connected;
    if (btn.disabled !== disabled) btn.disabled = disabled;
  });

  // 原地同步每张候选卡片的「⚡直发」按钮可见性与禁用状态（零 DOM 重建）
  const cardSendBtns = elCandidates.querySelectorAll(".card-send-btn");
  cardSendBtns.forEach((btn) => {
    const shouldHide = !guard.canDirectSend;
    if (btn.hidden !== shouldHide) btn.hidden = shouldHide;
    const disabled = state.sendInFlight || !state.connected || !guard.canDirectSend;
    if (btn.disabled !== disabled) btn.disabled = disabled;
  });

  renderSteerBar();
}

function getActiveRadar() {
  if (
    state.predictionRadar &&
    state.turnStatus !== "running" &&
    (typeof state.latestReadyPlannerStepIndex !== "number" ||
      typeof state.predictionRadarStep !== "number" ||
      state.predictionRadarStep === state.latestReadyPlannerStepIndex)
  ) {
    return state.predictionRadar;
  }
  return state.localRadar || null;
}

function renderRadar() {
  if (!elRadarStrip) return;
  const radar = getActiveRadar();
  const sig = radar
    ? JSON.stringify([
        radar.severity || "info",
        radar.badge || "",
        radar.summary || "",
        radar.detail || "",
        radar.source || "",
        radar.primaryFileLabel || "",
        radar.primaryFileUri || "",
      ])
    : "null";
  if (sig === lastRadarSig) return;
  lastRadarSig = sig;

  if (!radar) {
    elRadarStrip.className = "radar-strip";
    elRadarStrip.title = "";
    elRadarStrip.replaceChildren();
    return;
  }

  const sev =
    radar.severity === "warn" || radar.severity === "ok"
      ? radar.severity
      : "info";
  const iconText = sev === "warn" ? "⚠" : sev === "ok" ? "✓" : "⚡";
  const summaryText = String(radar.summary || "").trim();
  const detailText = String(radar.detail || "").trim();
  const fullTooltip = detailText
    ? `${summaryText}\n${detailText}`
    : summaryText;

  elRadarStrip.className = `radar-strip visible sev-${sev}`;
  elRadarStrip.title = fullTooltip;

  const left = document.createElement("div");
  left.className = "radar-left";

  const icon = document.createElement("span");
  icon.className = "radar-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = iconText;

  const badge = document.createElement("span");
  badge.id = "radar-badge";
  badge.className = "radar-badge";
  badge.textContent = String(radar.badge || "提示").trim();

  const summary = document.createElement("span");
  summary.id = "radar-summary";
  summary.className = "radar-summary";
  summary.textContent = summaryText;
  summary.title = fullTooltip;

  left.append(icon, badge, summary);

  const fileUri = String(radar.primaryFileUri || "").trim();
  const fileLabel =
    String(radar.primaryFileLabel || "").trim() ||
    (fileUri ? fileUri.split("/").pop() || "文件" : "");

  const fileBtn = document.createElement("button");
  fileBtn.id = "radar-file-btn";
  fileBtn.type = "button";
  fileBtn.className = "radar-file-btn";
  if (fileUri && fileLabel) {
    fileBtn.hidden = false;
    const nameSpan = document.createElement("span");
    nameSpan.className = "radar-file-name";
    nameSpan.textContent = fileLabel;

    const arrowSpan = document.createElement("span");
    arrowSpan.className = "radar-file-arrow";
    arrowSpan.setAttribute("aria-hidden", "true");
    arrowSpan.textContent = "↗";

    fileBtn.append(nameSpan, arrowSpan);
    fileBtn.title = `在侧边栏打开 ${fileLabel}`;
    fileBtn.addEventListener("click", () => {
      void openAuxFileUri(fileUri, fileLabel, fileUri);
    });
  } else {
    fileBtn.hidden = true;
  }

  elRadarStrip.replaceChildren(left, fileBtn);
}

function renderSteerBar() {
  if (!elSteerBar) return;
  const hasText = elInput.value.trim().length > 0;
  const showSteerBar =
    hasText &&
    (state.composerEngaged ||
      state.steerInFlight ||
      state.steerHistory.length > 0);
  const canSteer =
    state.connected &&
    state.hasServerToolsCap &&
    !state.steerInFlight &&
    !state.sendInFlight;
  const undoCount = state.steerHistory.length;
  const sig = `${showSteerBar ? "1" : "0"}|${state.steerInFlight ? "1" : "0"}|${state.steerActiveAction}|${canSteer ? "1" : "0"}|${undoCount}`;
  if (sig === lastSteerSig) return;
  lastSteerSig = sig;

  elSteerBar.classList.toggle("visible", showSteerBar);

  for (const btn of elSteerActionBtns) {
    const action = btn.dataset.action || "";
    const isActive = state.steerInFlight && state.steerActiveAction === action;
    btn.classList.toggle("active", isActive);
    btn.disabled = !canSteer;
  }

  if (elBtnSteerUndo) {
    const hideUndo = undoCount === 0;
    if (elBtnSteerUndo.hidden !== hideUndo) {
      elBtnSteerUndo.hidden = hideUndo;
    }
    const disableUndo = state.steerInFlight || state.sendInFlight || hideUndo;
    if (elBtnSteerUndo.disabled !== disableUndo) {
      elBtnSteerUndo.disabled = disableUndo;
    }
    elBtnSteerUndo.title = hideUndo
      ? "撤回上一次微调"
      : `撤回上一次微调（可撤回 ${undoCount} 步）`;
  }
}

async function triggerSteer(action) {
  if (!action || !state.connected || !state.hasServerToolsCap) return;
  if (state.steerInFlight || state.sendInFlight) return;
  const baseText = elInput.value.trim();
  if (!baseText) return;

  markUserInteracted();
  const reqSeq = ++latestSteerSeq;
  const prevRawText = elInput.value;
  const startConvId = state.activeConversationId || "";

  state.steerInFlight = true;
  state.steerActiveAction = action;
  renderSteerBar();

  try {
    const args = { baseText, action };
    if (startConvId) args.conversationId = startConvId;
    const res = await app.callServerTool({
      name: "app_steer_prompt",
      arguments: args,
    });
    if (reqSeq !== latestSteerSeq) return;
    if ((state.activeConversationId || "") !== startConvId) return;

    const sc = res?.structuredContent;
    const nextText = String(sc?.text || "").trim();
    if (res?.isError || !nextText) {
      const errMsg =
        sc?.error || res?.content?.[0]?.text || "微调失败，请重试";
      showToast(errMsg, 2800);
      return;
    }

    if (state.steerHistory.length >= MAX_STEER_HISTORY) {
      state.steerHistory.shift();
    }
    state.steerHistory.push(prevRawText);

    elInput.value = nextText;
    saveCurrentSessionCache();

    const actionLabel =
      sc?.actionLabel || STEER_ACTION_LABELS[action] || action;
    const sec =
      typeof sc?.durationMs === "number" && sc.durationMs > 0
        ? ` (${(sc.durationMs / 1000).toFixed(1)}s)`
        : "";
    showToast(`已微调：${actionLabel}${sec}`);
  } catch (err) {
    if (reqSeq === latestSteerSeq) {
      showToast(`微调异常：${err?.message || String(err)}`, 2800);
    }
  } finally {
    if (reqSeq === latestSteerSeq) {
      state.steerInFlight = false;
      state.steerActiveAction = "";
      renderSteerBar();
      updateComposerControls();
    }
  }
}

function undoSteer() {
  cancelInFlightSteer();
  if (state.steerHistory.length === 0) return;
  const prevText = state.steerHistory.pop();
  elInput.value = typeof prevText === "string" ? prevText : "";
  state.composerEngaged = elInput.value.trim().length > 0;
  saveCurrentSessionCache();
  renderSteerBar();
  updateComposerControls();
  elInput.focus();
  const end = elInput.value.length;
  elInput.setSelectionRange(end, end);
  showToast("已撤回上一次微调");
}

function renderModelSelect() {
  const nextSig = JSON.stringify({
    selected: state.selectedModel,
    opts: state.modelOptions.map((m) => [m.id, m.label]),
  });

  if (nextSig === lastModelSelectSig) return;
  if (document.activeElement === elModelSelect) {
    modelSelectDirty = true;
    return;
  }

  lastModelSelectSig = nextSig;
  modelSelectDirty = false;

  const fragment = document.createDocumentFragment();
  const options = state.modelOptions.length
    ? state.modelOptions
    : FALLBACK_MODEL_OPTIONS;

  for (const opt of options) {
    const el = document.createElement("option");
    el.value = opt.id;
    el.textContent = opt.label;
    el.title = opt.label;
    fragment.appendChild(el);
  }
  if (!options.some((o) => o.id === state.selectedModel) && state.selectedModel) {
    const custom = document.createElement("option");
    custom.value = state.selectedModel;
    custom.textContent = state.selectedModel;
    fragment.appendChild(custom);
  }

  elModelSelect.replaceChildren(fragment);
  elModelSelect.value = state.selectedModel;
}

function renderThinkingSelect() {
  if (!elThinkingSelect) return;
  const options = state.thinkingLevelOptions.length
    ? state.thinkingLevelOptions
    : FALLBACK_THINKING_OPTIONS;
  const selectedModelMeta = (
    state.modelOptions.length ? state.modelOptions : FALLBACK_MODEL_OPTIONS
  ).find((m) => m.id === state.selectedModel);
  const supported = Array.isArray(selectedModelMeta?.supportedThinkingLevels)
    ? selectedModelMeta.supportedThinkingLevels
    : null;

  const formattedOpts = options.map((opt) => {
    const clampedMinimal =
      opt.id === "minimal" &&
      supported &&
      supported.length > 0 &&
      !supported.includes("minimal") &&
      supported.includes("low");
    return [opt.id, clampedMinimal ? "思考: 极简(→低)" : opt.label];
  });

  const nextSig = JSON.stringify({
    selected: state.thinkingLevel,
    opts: formattedOpts,
  });

  if (nextSig === lastThinkingSelectSig) return;
  if (document.activeElement === elThinkingSelect) {
    thinkingSelectDirty = true;
    return;
  }

  lastThinkingSelectSig = nextSig;
  thinkingSelectDirty = false;

  const fragment = document.createDocumentFragment();
  for (const [id, label] of formattedOpts) {
    const el = document.createElement("option");
    el.value = id;
    el.textContent = label;
    fragment.appendChild(el);
  }
  elThinkingSelect.replaceChildren(fragment);
  elThinkingSelect.value = state.thinkingLevel;
}

function renderLengthSelect() {
  if (!elLengthSelect) return;
  const options = state.lengthModeOptions.length
    ? state.lengthModeOptions
    : FALLBACK_LENGTH_MODE_OPTIONS;
  const nextSig = JSON.stringify({
    selected: state.lengthMode,
    opts: options.map((m) => [m.id, m.label]),
  });

  if (nextSig === lastLengthSelectSig) return;
  if (document.activeElement === elLengthSelect) {
    lengthSelectDirty = true;
    return;
  }

  lastLengthSelectSig = nextSig;
  lengthSelectDirty = false;

  const fragment = document.createDocumentFragment();
  for (const opt of options) {
    const el = document.createElement("option");
    el.value = opt.id;
    el.textContent = opt.label;
    fragment.appendChild(el);
  }
  elLengthSelect.replaceChildren(fragment);
  elLengthSelect.value = state.lengthMode;
}

function syncDistilledRuleCapacity(sc) {
  if (!sc || typeof sc !== "object") return;
  const hasMax =
    typeof sc.maxDistilledRules === "number" || typeof sc.maxRules === "number";
  const hasCount =
    typeof sc.distilledRuleCount === "number" || typeof sc.count === "number";
  const hasRemaining =
    typeof sc.remainingDistillSlots === "number" ||
    typeof sc.remainingSlots === "number";

  if (hasMax) {
    const rawMax =
      typeof sc.maxDistilledRules === "number"
        ? sc.maxDistilledRules
        : sc.maxRules;
    if (Number.isFinite(rawMax) && rawMax > 0) {
      state.maxDistilledRules = Math.floor(rawMax);
    }
  }
  if (hasCount) {
    const rawCount =
      typeof sc.distilledRuleCount === "number"
        ? sc.distilledRuleCount
        : sc.count;
    if (Number.isFinite(rawCount) && rawCount >= 0) {
      state.distilledRuleCount = Math.floor(rawCount);
    }
  }
  if (hasRemaining) {
    const rawRem =
      typeof sc.remainingDistillSlots === "number"
        ? sc.remainingDistillSlots
        : sc.remainingSlots;
    if (Number.isFinite(rawRem) && rawRem >= 0) {
      state.remainingDistillSlots = Math.floor(rawRem);
    }
  } else if (hasCount || hasMax) {
    state.remainingDistillSlots = Math.max(
      0,
      state.maxDistilledRules - state.distilledRuleCount
    );
  }
}

function getMemoryDistillStatus() {
  const s = state.memoryStats;
  const total = Number(s?.total || 0);
  const canDistill =
    typeof s?.canDistill === "boolean" ? s.canDistill : total >= 8;
  const distillSuggested = Boolean(s?.distillSuggested);
  const newSinceDistill = Number(s?.newSinceDistill || 0);
  return { total, canDistill, distillSuggested, newSinceDistill };
}

function renderMemoryBadge() {
  if (!elMemoryBadge) return;
  const stats = state.memoryStats;
  const { distillSuggested } = getMemoryDistillStatus();
  let text = "记忆";
  if (stats && stats.recentCount >= 3) {
    text = `记忆 · 命中 ${stats.hitRatePct}%`;
  } else if (stats && stats.total > 0) {
    text = `记忆 ${stats.total}`;
  }
  const suggestTip = distillSuggested ? " · 有新习惯可提炼" : "";
  const title = stats
    ? `点击展开记忆与双轨设置（共 ${stats.total} 条 · 钉选 ${stats.pinnedCount || 0} · 近 ${stats.recentCount} 轮直采 ${stats.exactHits} / 改写 ${stats.editedHits}${suggestTip}）`
    : "点击展开本机私有记忆与双轨设置";
  const sig = `${state.memoryDrawerOpen ? "1" : "0"}|${distillSuggested ? "1" : "0"}|${text}|${title}`;
  if (sig === lastMemoryBadgeSig) return;
  lastMemoryBadgeSig = sig;
  elMemoryBadge.classList.toggle("open", state.memoryDrawerOpen);
  elMemoryBadge.classList.toggle("suggested", distillSuggested);
  elMemoryBadge.textContent = text;
  elMemoryBadge.title = title;
}

function syncDistillSelectionControls() {
  if (!elDistillPanel) return;
  const totalRules = state.distillRules.length;
  const selectedCount = state.distillRules.filter((r) =>
    state.distillSelectedIds.has(r.id)
  ).length;
  const remainingSlots = Math.max(0, Number(state.remainingDistillSlots ?? 0));
  const usedCount = Math.max(0, Number(state.distilledRuleCount ?? 0));
  const maxRules = Math.max(1, Number(state.maxDistilledRules ?? 12));
  const overCap = !state.distillInFlight && selectedCount > remainingSlots;
  const atFullCap = !state.distillInFlight && remainingSlots === 0;
  const showGotoRules = !state.distillInFlight && (atFullCap || overCap);

  if (elBtnApplyDistill) {
    const disabled =
      !state.connected ||
      !state.hasServerToolsCap ||
      state.distillInFlight ||
      state.distillApplyInFlight ||
      selectedCount === 0 ||
      overCap ||
      atFullCap;
    if (elBtnApplyDistill.disabled !== disabled) {
      elBtnApplyDistill.disabled = disabled;
    }
    const nextLabel = state.distillApplyInFlight ? "追加中…" : "追加到画像";
    if (elBtnApplyDistill.textContent !== nextLabel) {
      elBtnApplyDistill.textContent = nextLabel;
    }
  }

  if (elBtnDistillBack) {
    const backDisabled = state.distillApplyInFlight;
    if (elBtnDistillBack.disabled !== backDisabled) {
      elBtnDistillBack.disabled = backDisabled;
    }
  }

  if (elBtnGotoPersonaRules) {
    const hideGoto = !showGotoRules;
    if (elBtnGotoPersonaRules.hidden !== hideGoto) {
      elBtnGotoPersonaRules.hidden = hideGoto;
    }
    const gotoDisabled = state.distillApplyInFlight;
    if (elBtnGotoPersonaRules.disabled !== gotoDisabled) {
      elBtnGotoPersonaRules.disabled = gotoDisabled;
    }
  }

  if (elDistillBody) {
    const boxes = elDistillBody.querySelectorAll(".distill-checkbox");
    boxes.forEach((box) => {
      const boxDisabled = state.distillApplyInFlight;
      if (box.disabled !== boxDisabled) box.disabled = boxDisabled;
    });
  }

  if (elDistillMeta) {
    let nextMeta = "";
    let isWarn = false;
    if (state.distillInFlight) {
      nextMeta = "正在分析样本…";
    } else if (overCap) {
      nextMeta = `超出上限(余 ${remainingSlots} 位)，请少选或先去「已提炼」删旧`;
      isWarn = true;
    } else if (atFullCap) {
      nextMeta = `已达上限 ${usedCount}/${maxRules}，请先去「已提炼」删旧腾位`;
      isWarn = true;
    } else if (totalRules > 0) {
      nextMeta = `已选 ${selectedCount}/${totalRules} · 上限 ${usedCount}/${maxRules}`;
    } else {
      const parts = [`上限 ${usedCount}/${maxRules}`];
      if (state.distillMetaText) parts.push(state.distillMetaText);
      nextMeta = parts.join(" · ");
    }
    if (elDistillMeta.textContent !== nextMeta) {
      elDistillMeta.textContent = nextMeta;
    }
    if (elDistillMeta.classList.contains("warn") !== isWarn) {
      elDistillMeta.classList.toggle("warn", isWarn);
    }
    const nextTitle = state.distillMetaText
      ? `${nextMeta}（${state.distillMetaText}）`
      : nextMeta;
    if (elDistillMeta.title !== nextTitle) {
      elDistillMeta.title = nextTitle;
    }
  }
}

function renderDistillPanel() {
  if (!elDistillPanel || !elDistillBody) return;
  const visible = Boolean(state.memoryDrawerOpen && state.distillViewOpen);
  const nextSig = JSON.stringify({
    visible,
    inFlight: Boolean(state.distillInFlight),
    error: state.distillError || "",
    metaText: state.distillMetaText || "",
    rules: visible
      ? state.distillRules.map((r) => [
          r.id,
          r.title,
          r.rule,
          r.evidence,
          r.overlapHint || "",
        ])
      : [],
  });

  if (nextSig === lastDistillSig) {
    if (visible) syncDistillSelectionControls();
    return;
  }
  lastDistillSig = nextSig;

  if (elDistillPanel.hidden !== !visible) {
    elDistillPanel.hidden = !visible;
  }
  if (!visible) return;

  if (state.distillInFlight) {
    const loading = document.createElement("div");
    loading.className = "distill-status";
    loading.textContent = "正在对比你的改写与亲写样本提炼习惯规则…";
    elDistillBody.replaceChildren(loading);
    syncDistillSelectionControls();
    return;
  }

  if (state.distillError) {
    const errDiv = document.createElement("div");
    errDiv.className = "distill-status error";
    errDiv.textContent = state.distillError;
    elDistillBody.replaceChildren(errDiv);
    syncDistillSelectionControls();
    return;
  }

  if (state.distillRules.length === 0) {
    const empty = document.createElement("div");
    empty.className = "distill-status";
    empty.textContent = "当前私有画像已覆盖你的近期习惯，暂无新增规则建议";
    elDistillBody.replaceChildren(empty);
    syncDistillSelectionControls();
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const item of state.distillRules) {
    const row = document.createElement("label");
    row.className = "distill-rule-item";

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "distill-checkbox";
    checkbox.dataset.ruleId = item.id;
    checkbox.checked = state.distillSelectedIds.has(item.id);
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) {
        state.distillSelectedIds.add(item.id);
      } else {
        state.distillSelectedIds.delete(item.id);
      }
      syncDistillSelectionControls();
    });

    const content = document.createElement("div");
    content.className = "distill-rule-content";

    if (item.title) {
      const titleEl = document.createElement("div");
      titleEl.className = "distill-title";
      titleEl.textContent = item.title;
      content.appendChild(titleEl);
    }

    const ruleEl = document.createElement("div");
    ruleEl.className = "distill-rule";
    ruleEl.textContent = item.rule;
    content.appendChild(ruleEl);

    if (item.evidence) {
      const evEl = document.createElement("div");
      evEl.className = "distill-evidence";
      evEl.textContent = item.evidence;
      content.appendChild(evEl);
    }

    if (item.overlapHint) {
      const overlapEl = document.createElement("div");
      overlapEl.className = "distill-overlap";
      overlapEl.textContent = `⚠ ${item.overlapHint}`;
      content.appendChild(overlapEl);
    }

    row.append(checkbox, content);
    fragment.appendChild(row);
  }

  elDistillBody.replaceChildren(fragment);
  syncDistillSelectionControls();
}

function closeDistillView() {
  latestDistillSeq += 1;
  state.distillInFlight = false;
  state.distillViewOpen = false;
}

async function triggerDistillPersona() {
  if (!state.connected || !state.hasServerToolsCap) return;
  if (state.distillInFlight || state.distillApplyInFlight) return;

  const { total, canDistill } = getMemoryDistillStatus();
  if (!canDistill) {
    showToast(`累计满 8 条记忆即可提炼习惯（当前 ${total} 条）`);
    return;
  }

  const reqSeq = ++latestDistillSeq;
  state.memoryDrawerOpen = true;
  state.distillViewOpen = true;
  state.distillInFlight = true;
  state.distillError = "";
  state.distillRules = [];
  state.distillSelectedIds = new Set();
  state.distillSampleCount = 0;
  state.distillMetaText = "";
  renderMemoryBadge();
  renderMemoryDrawer();
  renderDistillPanel();

  try {
    const res = await app.callServerTool({
      name: "app_distill_persona",
      arguments: {
        model: state.selectedModel,
        thinkingLevel: state.thinkingLevel,
      },
    });
    if (reqSeq !== latestDistillSeq) return;

    if (res?.isError) {
      syncDistilledRuleCapacity(res?.structuredContent);
      state.distillError =
        res?.structuredContent?.error ||
        res?.content?.[0]?.text ||
        "习惯提炼失败，请稍后重试";
      return;
    }

    const sc = res?.structuredContent || {};
    syncDistilledRuleCapacity(sc);
    if (sc.memoryStats && typeof sc.memoryStats === "object") {
      state.memoryStats = sc.memoryStats;
      renderMemoryBadge();
      renderMemoryDrawer();
    }
    const rawRules = Array.isArray(sc.rules) ? sc.rules : [];
    const normalized = rawRules
      .map((r, idx) => ({
        id: String(r?.id || `rule_${idx + 1}`),
        title: String(r?.title || "").trim(),
        rule: String(r?.rule || "").trim(),
        evidence: String(r?.evidence || "").trim(),
        overlapHint: String(r?.overlapHint || "").trim(),
      }))
      .filter((r) => r.rule.length > 0);

    state.distillRules = normalized;
    state.distillSelectedIds = new Set(normalized.map((r) => r.id));
    state.distillSampleCount = Number(sc.sampleCount || 0);
    const modelLabel = sc.modelLabel || sc.model || "";
    const sec =
      typeof sc.durationMs === "number" && sc.durationMs > 0
        ? `${(sc.durationMs / 1000).toFixed(1)}s`
        : "";
    state.distillMetaText = [
      state.distillSampleCount > 0 ? `${state.distillSampleCount} 条样本` : "",
      modelLabel,
      sec,
    ]
      .filter(Boolean)
      .join(" · ");
  } catch (err) {
    if (reqSeq === latestDistillSeq) {
      state.distillError = `提炼请求异常：${err?.message || String(err)}`;
    }
  } finally {
    if (reqSeq === latestDistillSeq) {
      state.distillInFlight = false;
      renderMemoryDrawer();
      renderDistillPanel();
    }
  }
}

async function applySelectedDistillRules() {
  if (!state.connected || !state.hasServerToolsCap) return;
  if (state.distillInFlight || state.distillApplyInFlight) return;
  const selectedRules = state.distillRules
    .filter((r) => state.distillSelectedIds.has(r.id))
    .map((r) => r.rule);
  if (selectedRules.length === 0) return;

  state.distillApplyInFlight = true;
  renderMemoryDrawer();
  syncDistillSelectionControls();

  try {
    const res = await app.callServerTool({
      name: "app_apply_persona_rules",
      arguments: { rules: selectedRules },
    });

    const sc = res?.structuredContent || {};
    syncDistilledRuleCapacity(sc);
    if (sc.memoryStats && typeof sc.memoryStats === "object") {
      state.memoryStats = sc.memoryStats;
    }

    if (res?.isError || sc.capReached || sc.ok === false) {
      const errMsg =
        sc.error ||
        res?.content?.[0]?.text ||
        (sc.capReached
          ? `已提炼规则已达上限（${state.distilledRuleCount}/${state.maxDistilledRules}），请先去「已提炼」删旧`
          : "追加规则失败");
      showToast(errMsg, 3400);
      renderMemoryBadge();
      renderMemoryDrawer();
      renderDistillPanel();
      syncDistillSelectionControls();
      return;
    }

    const addedCount = Number(sc.addedCount ?? selectedRules.length);
    const skippedCount = Number(sc.skippedCount ?? 0);

    state.distillViewOpen = false;
    state.distillRules = [];
    state.distillSelectedIds = new Set();
    state.distillError = "";

    if (addedCount > 0) {
      const skipNote = skippedCount > 0 ? `（去重跳过 ${skippedCount} 条）` : "";
      showToast(`已追加 ${addedCount} 条规则到 persona_prompt.md${skipNote}`, 3000);
    } else {
      showToast("选中规则已存在于 persona_prompt.md，未重复追加", 2800);
    }

    renderMemoryBadge();
    renderMemoryDrawer();
    renderDistillPanel();
    renderPersonaRulesPanel();
    if (state.memoryDrawerOpen) {
      if (state.memoryDrawerTab === "persona_rules") {
        void loadPersonaRules();
      } else {
        void manageMemory("list");
      }
    }
  } catch (err) {
    showToast(`追加规则异常：${err?.message || String(err)}`, 3000);
  } finally {
    state.distillApplyInFlight = false;
    renderMemoryBadge();
    renderMemoryDrawer();
    renderDistillPanel();
    renderPersonaRulesPanel();
  }
}

function renderPersonaRulesPanel() {
  if (!elPersonaRulesPanel || !elPersonaRulesList) return;
  const visible = Boolean(
    state.memoryDrawerOpen &&
      !state.distillViewOpen &&
      state.memoryDrawerTab === "persona_rules"
  );
  const rules = Array.isArray(state.personaRules) ? state.personaRules : [];
  const canDelete = Boolean(
    state.connected &&
      state.hasServerToolsCap &&
      !state.personaRuleDeletingId &&
      !state.distillApplyInFlight
  );
  const nextSig = JSON.stringify({
    visible,
    loading: visible ? Boolean(state.personaRulesLoading) : false,
    error: visible ? state.personaRulesError || "" : "",
    canDelete: visible ? canDelete : false,
    rules: visible ? rules.map((r) => [r.id, r.text]) : [],
  });
  if (nextSig === lastPersonaRulesSig) return;
  lastPersonaRulesSig = nextSig;

  if (elPersonaRulesPanel.hidden !== !visible) {
    elPersonaRulesPanel.hidden = !visible;
  }
  if (!visible) return;

  if (state.personaRulesLoading && rules.length === 0) {
    const loading = document.createElement("div");
    loading.className = "memory-empty";
    loading.textContent = "正在读取已提炼规则…";
    elPersonaRulesList.replaceChildren(loading);
    return;
  }

  if (state.personaRulesError && rules.length === 0) {
    const errDiv = document.createElement("div");
    errDiv.className = "memory-empty error";
    errDiv.textContent = state.personaRulesError;
    elPersonaRulesList.replaceChildren(errDiv);
    return;
  }

  if (rules.length === 0) {
    const empty = document.createElement("div");
    empty.className = "memory-empty";
    empty.textContent =
      "当前暂无自动提炼规则，点右上角「✨ 提炼习惯」生成建议。";
    elPersonaRulesList.replaceChildren(empty);
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const item of rules) {
    const row = document.createElement("div");
    row.className = "persona-rule-item";
    row.dataset.id = item.id;

    const txt = document.createElement("div");
    txt.className = "persona-rule-text";
    txt.textContent = item.text;
    txt.title = item.text;

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "mem-icon-btn del";
    delBtn.textContent = "✕";
    delBtn.setAttribute("aria-label", "删除此条蒸馏规则");
    delBtn.title = "仅从末尾蒸馏小节删除此条规则";
    delBtn.disabled = !canDelete;
    delBtn.addEventListener("click", () => {
      void deletePersonaRule(item.id);
    });

    row.append(txt, delBtn);
    fragment.appendChild(row);
  }
  elPersonaRulesList.replaceChildren(fragment);
}

async function loadPersonaRules() {
  if (
    !state.connected ||
    !state.hasServerToolsCap ||
    state.personaRuleDeletingId
  ) {
    return;
  }
  const reqSeq = ++latestPersonaRulesSeq;
  state.personaRulesLoading = true;
  state.personaRulesError = "";
  renderPersonaRulesPanel();
  try {
    const res = await app.callServerTool({
      name: "app_manage_persona_rules",
      arguments: { action: "list" },
    });
    if (reqSeq !== latestPersonaRulesSeq) return;
    const sc = res?.structuredContent || {};
    syncDistilledRuleCapacity(sc);
    if (res?.isError || sc.ok === false) {
      state.personaRulesError =
        sc.error || res?.content?.[0]?.text || "读取已提炼规则失败";
    } else {
      state.personaRulesError = "";
      state.personaRules = Array.isArray(sc.rules)
        ? sc.rules
            .map((r) => ({
              id: String(r?.id || ""),
              text: String(r?.text || "").trim(),
            }))
            .filter((r) => r.id && r.text)
        : [];
    }
  } catch (err) {
    if (reqSeq === latestPersonaRulesSeq) {
      state.personaRulesError = `读取规则异常：${err?.message || String(err)}`;
    }
  } finally {
    if (reqSeq === latestPersonaRulesSeq) {
      state.personaRulesLoading = false;
    }
    renderMemoryDrawer();
    renderPersonaRulesPanel();
  }
}

async function deletePersonaRule(id) {
  if (!id || !state.connected || !state.hasServerToolsCap) return;
  if (state.personaRuleDeletingId || state.distillApplyInFlight) return;
  const reqSeq = ++latestPersonaRulesSeq;
  state.personaRuleDeletingId = id;
  renderPersonaRulesPanel();
  try {
    const res = await app.callServerTool({
      name: "app_manage_persona_rules",
      arguments: { action: "delete", id },
    });
    if (reqSeq !== latestPersonaRulesSeq) return;
    const sc = res?.structuredContent || {};
    syncDistilledRuleCapacity(sc);
    if (Array.isArray(sc.rules)) {
      state.personaRules = sc.rules
        .map((r) => ({
          id: String(r?.id || ""),
          text: String(r?.text || "").trim(),
        }))
        .filter((r) => r.id && r.text);
    }
    if (res?.isError || sc.ok === false) {
      showToast(sc.error || res?.content?.[0]?.text || "删除规则失败", 2800);
    } else {
      state.personaRulesError = "";
      showToast("已从蒸馏小节删除 1 条规则");
    }
  } catch (err) {
    if (reqSeq === latestPersonaRulesSeq) {
      showToast(`删除规则异常：${err?.message || String(err)}`, 2800);
    }
  } finally {
    if (state.personaRuleDeletingId === id) {
      state.personaRuleDeletingId = "";
    }
    if (reqSeq === latestPersonaRulesSeq) {
      state.personaRulesLoading = false;
    }
    renderMemoryDrawer();
    renderPersonaRulesPanel();
    if (state.distillViewOpen) {
      syncDistillSelectionControls();
    }
  }
}

function renderMemoryDrawer() {
  if (!elMemoryDrawer) return;
  const open = Boolean(state.memoryDrawerOpen);
  const dualTrack = Boolean(state.dualTrack);
  const distillViewOpen = Boolean(open && state.distillViewOpen);
  const activeTab =
    state.memoryDrawerTab === "persona_rules" ? "persona_rules" : "samples";
  const showTabs = open && !distillViewOpen;
  const showSamples = showTabs && activeTab === "samples";
  const s = state.memoryStats;
  const { total, canDistill, distillSuggested, newSinceDistill } =
    getMemoryDistillStatus();
  const distillDisabled =
    !state.connected ||
    !state.hasServerToolsCap ||
    !canDistill ||
    state.distillInFlight ||
    state.distillApplyInFlight;
  const distillBtnLabel = state.distillInFlight ? "提炼中…" : "✨ 提炼习惯";
  const distillTitle = !canDistill
    ? `累计满 8 条记忆即可提炼习惯（当前 ${total} 条）`
    : distillSuggested
      ? `距上次提炼已新增 ${newSinceDistill} 条记忆，建议提炼习惯规则`
      : "对比本地记忆与当前画像，提炼 2~4 条具体习惯规则";
  const summaryText = s
    ? `共 ${s.total} 条 · 钉选 ${s.pinnedCount || 0}`
    : "本地记忆";
  const usedCount = Math.max(0, Number(state.distilledRuleCount ?? 0));
  const maxRules = Math.max(1, Number(state.maxDistilledRules ?? 12));
  const personaTabLabel = `已提炼 ${usedCount}/${maxRules}`;
  const atPersonaCap = usedCount >= maxRules;
  const entries = Array.isArray(state.memoryEntries) ? state.memoryEntries : [];
  const entriesSig = showSamples
    ? JSON.stringify(
        entries.map((item) => [
          item.id,
          Boolean(item.pinned),
          item.outcome || "",
          item.aiHook || "",
          item.userReply || "",
        ])
      )
    : "";
  const nextSig = JSON.stringify({
    open,
    dualTrack,
    distillViewOpen,
    activeTab: showTabs ? activeTab : "",
    personaTabLabel: showTabs ? personaTabLabel : "",
    atPersonaCap: showTabs ? atPersonaCap : false,
    distillDisabled,
    distillSuggested,
    distillBtnLabel,
    distillTitle,
    summaryText: open ? summaryText : "",
    entriesSig,
  });
  if (nextSig === lastMemoryDrawerSig) return;
  lastMemoryDrawerSig = nextSig;

  elMemoryDrawer.classList.toggle("open", open);
  elMemoryDrawer.classList.toggle("distill-mode", distillViewOpen);
  if (elChkDualTrack && elChkDualTrack.checked !== dualTrack) {
    elChkDualTrack.checked = dualTrack;
  }
  if (elBtnDistill) {
    elBtnDistill.disabled = distillDisabled;
    elBtnDistill.classList.toggle("suggested", distillSuggested);
    elBtnDistill.classList.toggle("active", distillViewOpen);
    elBtnDistill.textContent = distillBtnLabel;
    elBtnDistill.title = distillTitle;
  }
  if (elMemoryTabs) {
    elMemoryTabs.hidden = !showTabs;
  }
  if (elTabMemSamples) {
    const isSamples = activeTab === "samples";
    elTabMemSamples.classList.toggle("active", isSamples);
    elTabMemSamples.setAttribute("aria-selected", isSamples ? "true" : "false");
  }
  if (elTabPersonaRules) {
    const isRules = activeTab === "persona_rules";
    elTabPersonaRules.classList.toggle("active", isRules);
    elTabPersonaRules.classList.toggle("at-cap", atPersonaCap);
    elTabPersonaRules.setAttribute("aria-selected", isRules ? "true" : "false");
    elTabPersonaRules.textContent = personaTabLabel;
    elTabPersonaRules.title = atPersonaCap
      ? `已达上限 ${usedCount}/${maxRules}，点此删除旧规则腾位`
      : `管理末尾蒸馏小节中的自动提炼规则（${usedCount}/${maxRules}）`;
  }
  if (elMemoryList) {
    elMemoryList.hidden = !showSamples;
  }
  if (elDistillPanel) {
    elDistillPanel.hidden = !distillViewOpen;
  }
  if (!open) {
    renderPersonaRulesPanel();
    renderDistillPanel();
    return;
  }

  if (elMemorySummaryText && elMemorySummaryText.textContent !== summaryText) {
    elMemorySummaryText.textContent = summaryText;
  }

  if (distillViewOpen) {
    renderPersonaRulesPanel();
    renderDistillPanel();
    return;
  }

  renderDistillPanel();
  renderPersonaRulesPanel();

  if (!showSamples || !elMemoryList || entriesSig === lastMemoryListSig) return;
  lastMemoryListSig = entriesSig;

  if (entries.length === 0) {
    const empty = document.createElement("div");
    empty.className = "memory-empty";
    empty.textContent = "暂无记录：发几轮消息后会自动沉淀，支持钉选黄金样本或删除噪音。";
    elMemoryList.replaceChildren(empty);
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const item of entries) {
    const row = document.createElement("div");
    row.className = item.pinned ? "memory-item pinned" : "memory-item";
    row.dataset.id = item.id;

    const pinBtn = document.createElement("button");
    pinBtn.type = "button";
    pinBtn.className = "mem-icon-btn pin";
    pinBtn.textContent = item.pinned ? "📌" : "☆";
    pinBtn.title = item.pinned ? "取消钉选" : "钉选为黄金样本（永不被淘汰、高权重召回）";
    pinBtn.addEventListener("click", () => {
      void manageMemory("pin", item.id);
    });

    const txt = document.createElement("div");
    txt.className = "memory-item-text";
    txt.textContent = item.userReply;
    txt.title = item.aiHook
      ? `AI结尾：${item.aiHook}\n我发了：${item.userReply}`
      : item.userReply;

    const tag = document.createElement("span");
    tag.className = "memory-tag";
    tag.textContent = item.pinned
      ? "黄金"
      : item.outcome === "exact_hit"
        ? "直采"
        : item.outcome === "edited_hit"
          ? "改写"
          : "亲写";

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "mem-icon-btn del";
    delBtn.textContent = "✕";
    delBtn.title = "忘掉这条噪音记忆";
    delBtn.addEventListener("click", () => {
      void manageMemory("delete", item.id);
    });

    row.append(pinBtn, txt, tag, delBtn);
    fragment.appendChild(row);
  }
  elMemoryList.replaceChildren(fragment);
}

async function manageMemory(action, id = "") {
  if (!state.connected || !state.hasServerToolsCap) return;
  try {
    const res = await app.callServerTool({
      name: "app_manage_memory",
      arguments: id ? { action, id } : { action },
    });
    const sc = res?.structuredContent;
    if (!res?.isError && sc) {
      if (Array.isArray(sc.entries)) state.memoryEntries = sc.entries;
      if (sc.memoryStats) state.memoryStats = sc.memoryStats;
      if (sc.error) showToast(sc.error);
      else if (action === "pin") showToast("已更新黄金样本钉选");
      else if (action === "delete") showToast("已删除该条记忆");
      renderMemoryBadge();
      renderMemoryDrawer();
    }
  } catch (err) {
    showToast(`记忆操作失败：${err?.message || String(err)}`);
  }
}

function renderSessionSelect() {
  const owningId = state.hostConversationId || state.panelBoundConversationId;
  const hasCustomLocked =
    !state.followLatest &&
    state.selectedConversationId &&
    !state.conversations.some((c) => c.id === state.selectedConversationId);

  const selectValue = state.followLatest
    ? "__auto__"
    : state.selectedConversationId || state.activeConversationId || "";

  const nextSig = JSON.stringify({
    owningId,
    selectValue,
    hasCustomLocked,
    activeTitle: hasCustomLocked ? state.activeTitle : "",
    list: state.conversations.map((c) => [
      c.id,
      c.title,
      c.latestStepIndex ?? null,
    ]),
  });

  if (nextSig === lastSelectSig) {
    return;
  }

  if (document.activeElement === elSelect) {
    selectDirty = true;
    return;
  }

  lastSelectSig = nextSig;
  selectDirty = false;

  const fragment = document.createDocumentFragment();

  if (state.conversations.length === 0 && !hasCustomLocked) {
    const emptyOpt = document.createElement("option");
    emptyOpt.value = "__pending__";
    emptyOpt.textContent = "暂无顶层主对话…";
    fragment.appendChild(emptyOpt);
    elSelect.replaceChildren(fragment);
    return;
  }

  for (const conv of state.conversations) {
    const opt = document.createElement("option");
    opt.value = conv.id;
    const prefix = conv.id === owningId ? "📌 当前绑定：" : "切换预览：";
    const stepTag =
      typeof conv.latestStepIndex === "number"
        ? ` · #${conv.latestStepIndex}`
        : "";
    opt.textContent = `${prefix}${conv.title}${stepTag}`;
    fragment.appendChild(opt);
  }

  if (hasCustomLocked) {
    const customOpt = document.createElement("option");
    customOpt.value = state.selectedConversationId;
    const prefix =
      state.selectedConversationId === owningId ? "📌 当前绑定：" : "切换预览：";
    customOpt.textContent = `${prefix}${state.activeTitle || state.selectedConversationId.slice(0, 8)}`;
    fragment.appendChild(customOpt);
  }

  const autoOpt = document.createElement("option");
  autoOpt.value = "__auto__";
  autoOpt.textContent = "🔄 自动跟随最新活跃主对话（多窗口慎用）";
  fragment.appendChild(autoOpt);

  elSelect.replaceChildren(fragment);
  if (selectValue) {
    elSelect.value = selectValue;
  }
}

function renderStatus() {
  let nextDotClass = "dot";
  let nextText = "";
  let nextTitle = "";

  if (state.predictInFlight) {
    nextDotClass = "dot loading";
    const draft = getDraftInfo();
    nextText =
      draft.mode === "polish"
        ? "正在专业润色你的原话…"
        : draft.mode === "expand"
          ? "正在按草稿扩写…"
          : `正在预测下一句 (${state.activeTitle || "当前对话"})…`;
  } else if (state.errorText) {
    nextDotClass = "dot error";
    nextText = "生成异常，可点右上角重试";
  } else if (!state.activeConversationId) {
    if (state.isDraftExpand && state.candidates.length > 0) {
      nextDotClass = "dot ready";
      const suffix = state.fallbackNotice
        ? ` · ${state.fallbackNotice}`
        : state.lastPredictMeta?.modelLabel
          ? ` · ${state.lastPredictMeta.modelLabel}`
          : "";
      const modeName = state.draftMode === "polish" ? "专业润色" : "草稿扩写";
      nextText = `${modeName} · 独立模式${suffix}`;
    } else {
      nextText = "未发现顶层主对话（可直接输入关键词扩写/润色）";
    }
  } else if (state.turnStatus === "running") {
    nextDotClass = "dot running";
    nextText = `主对话执行中 (step #${state.latestStepIndex ?? "-"}) · 待本轮回复完成后自动更新`;
  } else {
    nextDotClass = "dot ready";
    const baseTag =
      typeof state.basedOnStepIndex === "number"
        ? `基于 step #${state.basedOnStepIndex}`
        : `最新 step #${state.latestStepIndex ?? "-"}`;
    const owningId = state.hostConversationId || state.panelBoundConversationId;
    let modeTag = state.isDraftExpand
      ? state.draftMode === "polish"
        ? "专业润色"
        : "草稿扩写"
      : "";
    if (state.followLatest) {
      modeTag = "自动跟随";
    } else if (owningId && state.activeConversationId !== owningId) {
      modeTag = "预览其他对话";
    }
    const modelSuffix = state.fallbackNotice
      ? ` · ${state.fallbackNotice}`
      : state.deepInFlight && state.lastTrack === "fast"
        ? " · 极速初稿(深思中…)"
        : state.lastPredictMeta?.modelLabel
          ? ` · ${state.lastPredictMeta.modelLabel}`
          : "";
    nextText = modeTag
      ? `${baseTag} · ${modeTag}${modelSuffix}`
      : `${baseTag}${modelSuffix}`;
  }

  if (state.lastPredictMeta && !state.predictInFlight && !state.errorText) {
    const m = state.lastPredictMeta;
    const timing = m.fromCache
      ? "命中缓存"
      : typeof m.durationMs === "number"
        ? `${(m.durationMs / 1000).toFixed(1)}s`
        : "";
    const domainPart =
      Array.isArray(m.domainLabels) && m.domainLabels.length > 0
        ? `领域:${m.domainLabels.join("+")}`
        : "";
    const gitPart = m.gitState?.branch
      ? `git:${m.gitState.branch}(${m.gitState.dirtyCount || 0}改)`
      : "";
    const parts = [
      m.circuitBypassed
        ? `原模型冷却中 → 已切至 ${m.modelLabel || m.model}`
        : m.fallbackUsed
          ? `所选模型繁忙或受限 → 已切至 ${m.modelLabel || m.model}`
          : "",
      m.model || m.modelLabel,
      m.apiUsed || "",
      m.effectiveThinkingLevel ? `thinking:${m.effectiveThinkingLevel}` : "",
      m.lengthMode ? `len:${m.lengthMode}` : "",
      domainPart,
      gitPart,
      m.memoryUsedCount > 0 ? `记忆:${m.memoryUsedCount}条` : "",
      timing,
    ].filter(Boolean);
    nextTitle = parts.join(" · ");
  }

  if (elStatusDot.className !== nextDotClass) {
    elStatusDot.className = nextDotClass;
  }
  if (elStatusText.textContent !== nextText) {
    elStatusText.textContent = nextText;
  }
  if (elStatusText.title !== nextTitle) {
    elStatusText.title = nextTitle;
  }
}

function syncActiveCardStylesInPlace() {
  const cards = elCandidates.querySelectorAll(".card");
  cards.forEach((card, idx) => {
    const isActive = idx === state.activeCandidateIndex;
    if (card.classList.contains("active") !== isActive) {
      card.classList.toggle("active", isActive);
    }
    const ariaVal = isActive ? "true" : "false";
    if (card.getAttribute("aria-selected") !== ariaVal) {
      card.setAttribute("aria-selected", ariaVal);
    }
    const hint = card.querySelector(".tab-hint");
    const nextHint = isActive ? "Tab 当前填入" : `Alt+${idx + 1}`;
    if (hint && hint.textContent !== nextHint) {
      hint.textContent = nextHint;
    }
  });
}

function renderCandidates() {
  const emptyMode =
    state.candidates.length === 0
      ? state.predictInFlight
        ? "loading"
        : state.turnStatus
      : "cards";

  const nextSig = JSON.stringify({
    emptyMode,
    err: state.errorText,
    list: state.candidates.map((c) => [c.kind, c.label, c.text]),
  });

  if (nextSig === lastCandidatesSig) {
    if (state.candidates.length > 0) {
      syncActiveCardStylesInPlace();
    }
    return;
  }
  lastCandidatesSig = nextSig;

  if (state.errorText && state.candidates.length === 0) {
    const errDiv = document.createElement("div");
    errDiv.className = "empty-box error";
    errDiv.textContent = state.errorText;
    elCandidates.replaceChildren(errDiv);
    return;
  }

  if (state.predictInFlight && state.candidates.length === 0) {
    const loadingDiv = document.createElement("div");
    loadingDiv.className = "empty-box";
    loadingDiv.textContent =
      "正在结合最近 5 轮对话与你的沟通风格生成候选下一句…";
    elCandidates.replaceChildren(loadingDiv);
    return;
  }

  if (state.candidates.length === 0) {
    const emptyDiv = document.createElement("div");
    emptyDiv.className = "empty-box";
    emptyDiv.textContent =
      state.turnStatus === "running"
        ? "当前主对话仍在执行工具或生成回复，完成后自动更新候选句（下方常用语可直接单击发送）。"
        : "暂无候选句，点击右上角「换一批」即可生成。";
    elCandidates.replaceChildren(emptyDiv);
    return;
  }

  const fragment = document.createDocumentFragment();

  if (state.errorText) {
    const warnDiv = document.createElement("div");
    warnDiv.className = "empty-box error";
    warnDiv.textContent = state.errorText;
    fragment.appendChild(warnDiv);
  }

  const guard = computeSendGuard();
  state.candidates.forEach((item, idx) => {
    const isActive = idx === state.activeCandidateIndex;
    const card = document.createElement("div");
    card.className = isActive ? "card active" : "card";
    card.setAttribute("role", "option");
    card.setAttribute("aria-selected", isActive ? "true" : "false");

    const header = document.createElement("div");
    header.className = "card-header";

    const tag = document.createElement("span");
    tag.className = "card-tag";
    tag.textContent = `${idx + 1}. ${item.label}`;

    const rightBox = document.createElement("div");
    rightBox.className = "card-header-right";

    const hint = document.createElement("span");
    hint.className = "tab-hint";
    hint.textContent = isActive ? "Tab 当前填入" : `Alt+${idx + 1}`;

    const sendBtn = document.createElement("button");
    sendBtn.type = "button";
    sendBtn.className = "card-send-btn";
    sendBtn.dataset.index = String(idx);
    sendBtn.textContent = "⚡直发";
    sendBtn.title = `一键直接发送第 ${idx + 1} 条（快捷键 Alt+Shift+${idx + 1}）`;
    sendBtn.hidden = !guard.canDirectSend;
    sendBtn.disabled = state.sendInFlight || !state.connected || !guard.canDirectSend;
    sendBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      void sendCandidateDirectly(idx);
    });

    rightBox.append(hint, sendBtn);
    header.append(tag, rightBox);

    const body = document.createElement("div");
    body.className = "card-text";
    body.textContent = item.text;

    card.append(header, body);
    card.addEventListener("click", () => {
      selectCandidate(idx, true);
    });
    fragment.appendChild(card);
  });

  elCandidates.replaceChildren(fragment);
}

function renderKeypad() {
  const nextSig = JSON.stringify(
    state.quickPhrases.map((p) => [p.label, p.text])
  );
  if (nextSig === lastKeypadSig) return;
  lastKeypadSig = nextSig;

  const fragment = document.createDocumentFragment();
  state.quickPhrases.forEach((phrase, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "key-btn";
    btn.dataset.index = String(idx);
    btn.textContent = phrase.label;
    btn.title = `${phrase.text}（左键直发 · 右键/Shift填入 · Alt+单击追加到末尾）`;
    btn.disabled = state.sendInFlight || !state.connected;
    btn.addEventListener("click", (e) => {
      if (e.altKey) {
        appendQuickPhraseToInput(phrase);
      } else if (e.shiftKey) {
        fillQuickPhraseToInput(phrase);
      } else {
        void sendQuickPhrase(phrase);
      }
    });
    btn.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      fillQuickPhraseToInput(phrase);
    });
    fragment.appendChild(btn);
  });

  elKeypadGrid.replaceChildren(fragment);
}

function openKeypadEditor() {
  state.keypadEditorOpen = true;
  elBtnEditKeypad.textContent = "收起";

  const fragment = document.createDocumentFragment();
  const rows = state.quickPhrases.map((p) => ({ ...p }));
  while (rows.length < 6) {
    rows.push({ label: "", text: "" });
  }

  rows.forEach((item, idx) => {
    const row = document.createElement("div");
    row.className = "keypad-edit-row";

    const labelInput = document.createElement("input");
    labelInput.type = "text";
    labelInput.maxLength = 14;
    labelInput.placeholder = `键名 ${idx + 1}`;
    labelInput.value = item.label;
    labelInput.dataset.role = "label";

    const textInput = document.createElement("input");
    textInput.type = "text";
    textInput.maxLength = 240;
    textInput.placeholder = "点击发送的完整内容";
    textInput.value = item.text;
    textInput.dataset.role = "text";

    row.append(labelInput, textInput);
    fragment.appendChild(row);
  });

  const actions = document.createElement("div");
  actions.className = "keypad-editor-actions";

  const btnReset = document.createElement("button");
  btnReset.type = "button";
  btnReset.className = "mini-btn spacer";
  btnReset.id = "btn-keypad-reset";
  btnReset.textContent = "恢复默认";
  btnReset.addEventListener("click", () => {
    const inputs = elKeypadEditor.querySelectorAll(".keypad-edit-row");
    inputs.forEach((row, i) => {
      const def = DEFAULT_QUICK_PHRASES[i] || { label: "", text: "" };
      row.querySelector('[data-role="label"]').value = def.label;
      row.querySelector('[data-role="text"]').value = def.text;
    });
  });

  const btnCancel = document.createElement("button");
  btnCancel.type = "button";
  btnCancel.className = "mini-btn";
  btnCancel.textContent = "取消";
  btnCancel.addEventListener("click", () => closeKeypadEditor());

  const btnSave = document.createElement("button");
  btnSave.type = "button";
  btnSave.className = "mini-btn primary";
  btnSave.id = "btn-keypad-save";
  btnSave.textContent = "保存";
  btnSave.addEventListener("click", () => {
    void saveKeypadEditor();
  });

  actions.append(btnReset, btnCancel, btnSave);
  fragment.appendChild(actions);

  elKeypadEditor.replaceChildren(fragment);
  elKeypadEditor.classList.add("open");
}

function closeKeypadEditor() {
  state.keypadEditorOpen = false;
  elBtnEditKeypad.textContent = "自定义";
  elKeypadEditor.classList.remove("open");
}

async function savePrefsToServer(partial) {
  if (!state.connected || !state.hasServerToolsCap) return null;
  const saveSeq = ++latestPrefsSaveSeq;
  inFlightPrefsSaves += 1;
  try {
    const res = await app.callServerTool({
      name: "app_save_prefs",
      arguments: partial,
    });
    if (saveSeq !== latestPrefsSaveSeq) {
      return null;
    }
    if (!res?.isError && res?.structuredContent?.prefs) {
      const prefs = res.structuredContent.prefs;
      if (prefs.model) state.selectedModel = prefs.model;
      if (prefs.thinkingLevel) state.thinkingLevel = prefs.thinkingLevel;
      if (prefs.lengthMode) state.lengthMode = prefs.lengthMode;
      if (typeof prefs.dualTrack === "boolean") state.dualTrack = prefs.dualTrack;
      if (Array.isArray(prefs.quickPhrases)) {
        state.quickPhrases = prefs.quickPhrases;
      }
      state.prefsHydrated = true;
      return prefs;
    }
    showToast(res?.content?.[0]?.text || "保存偏好失败");
    return null;
  } catch (err) {
    if (saveSeq === latestPrefsSaveSeq) {
      showToast(`保存偏好失败：${err?.message || String(err)}`);
    }
    return null;
  } finally {
    inFlightPrefsSaves = Math.max(0, inFlightPrefsSaves - 1);
  }
}

async function saveKeypadEditor() {
  const rows = elKeypadEditor.querySelectorAll(".keypad-edit-row");
  const nextPhrases = [];
  rows.forEach((row) => {
    const label = row.querySelector('[data-role="label"]').value.trim();
    const text = row.querySelector('[data-role="text"]').value.trim();
    if (label && text) {
      nextPhrases.push({ label, text });
    }
  });
  if (nextPhrases.length === 0) {
    showToast("至少保留一条常用语");
    return;
  }
  const saved = await savePrefsToServer({ quickPhrases: nextPhrases });
  if (saved) {
    lastKeypadSig = "";
    renderKeypad();
    closeKeypadEditor();
    showToast("常用语已保存");
  }
}

function selectCandidate(index, focusInput = true) {
  if (!state.candidates.length) return;
  if (focusInput) markUserInteracted();
  cancelInFlightSteer();
  state.composerEngaged = Boolean(focusInput);
  state.steerHistory = [];
  const count = state.candidates.length;
  const normalized = ((index % count) + count) % count;
  state.activeCandidateIndex = normalized;
  state.pickedCandidateIndex = normalized;
  const chosen = state.candidates[normalized];
  elInput.value = chosen.text;
  saveCurrentSessionCache();
  renderCandidates();
  updateComposerControls();
  if (focusInput) {
    elInput.focus();
    const end = elInput.value.length;
    elInput.setSelectionRange(end, end);
  }
}

async function copyText(text, okMsg = "已复制到剪贴板") {
  const clean = String(text || "").trim();
  if (!clean) return false;

  let copied = false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(clean);
      copied = true;
    } catch {
      copied = false;
    }
  }

  if (!copied) {
    const temp = document.createElement("textarea");
    temp.value = clean;
    temp.setAttribute("readonly", "readonly");
    temp.style.position = "fixed";
    temp.style.opacity = "0";
    temp.style.left = "-9999px";
    document.body.appendChild(temp);
    temp.select();
    try {
      copied = document.execCommand("copy");
    } catch {
      copied = false;
    } finally {
      document.body.removeChild(temp);
    }
  }

  showToast(copied ? okMsg : "复制受限，请手动 Ctrl+C");
  return copied;
}

function fillQuickPhraseToInput(phrase) {
  const text = String(phrase?.text || "").trim();
  const label = String(phrase?.label || text).trim();
  if (!text) return;
  cancelInFlightSteer();
  state.composerEngaged = true;
  state.steerHistory = [];
  elInput.value = text;
  state.activeCandidateIndex = -1;
  state.pickedCandidateIndex = -1;
  renderCandidates();
  saveCurrentSessionCache();
  updateComposerControls();
  elInput.focus();
  const end = elInput.value.length;
  elInput.setSelectionRange(end, end);
  showToast(`已填入输入框：「${label}」`);
}

function appendQuickPhraseToInput(phrase) {
  const text = String(phrase?.text || "").trim();
  const label = String(phrase?.label || text).trim();
  if (!text) return;
  cancelInFlightSteer();
  state.composerEngaged = true;
  const current = elInput.value.trimEnd();
  if (!current) {
    elInput.value = text;
  } else {
    const sep = /[。！？!?.;；\n]$/.test(current) ? "\n" : "；";
    elInput.value = `${current}${sep}${text}`;
  }
  state.activeCandidateIndex = -1;
  renderCandidates();
  saveCurrentSessionCache();
  updateComposerControls();
  elInput.focus();
  const end = elInput.value.length;
  elInput.setSelectionRange(end, end);
  showToast(`已追加到末尾：「${label}」`);
}

function reportSendFeedback(sentText, explicitOutcome = "") {
  if (!state.connected || !state.hasServerToolsCap) return;
  const clean = String(sentText || "").trim();
  if (!clean) return;

  let outcome = explicitOutcome;
  if (!outcome) {
    const exactMatch = state.candidates.some(
      (c) => String(c?.text || "").trim().toLowerCase() === clean.toLowerCase()
    );
    if (exactMatch) {
      outcome = "exact_hit";
    } else if (state.pickedCandidateIndex >= 0) {
      outcome = "edited_hit";
    } else {
      outcome = "self_written";
    }
  }

  void app
    .callServerTool({
      name: "app_record_feedback",
      arguments: {
        conversationId: state.activeConversationId || "",
        outcome,
        aiHook: state.lastAiClosingHook || "",
        userReply: clean,
        predictedTop1: state.candidates[0]?.text || "",
        scene: state.lastScene || "",
        domains: state.lastDomains || [],
      },
    })
    .then((res) => {
      if (!res?.isError && res?.structuredContent?.memoryStats) {
        state.memoryStats = res.structuredContent.memoryStats;
        renderMemoryBadge();
        if (state.memoryDrawerOpen) void manageMemory("list");
      }
    })
    .catch(() => {
      // 静默忽略反馈上报异常，绝不影响主发送
    });
}

const app = new App(
  { name: "NextPromptPredictor", version: "0.7.1" },
  {},
  { autoResize: false }
);

function applyPredictionPayload(sc, { forceRefresh = false, cleanDraft = "", silentUpgrade = false } = {}) {
  syncDistilledRuleCapacity(sc);
  if (sc.memoryStats) {
    const prevTotal = state.memoryStats?.total ?? null;
    state.memoryStats = sc.memoryStats;
    renderMemoryBadge();
    renderMemoryDrawer();
    if (
      state.memoryDrawerOpen &&
      typeof sc.memoryStats.total === "number" &&
      prevTotal !== sc.memoryStats.total
    ) {
      void manageMemory("list");
    }
  }
  const targetMatchesActive =
    (sc.conversationId || null) === (state.activeConversationId || null);

  if (!targetMatchesActive) {
    if (sc.conversationId) {
      setSessionCache(sc.conversationId, {
        candidates: sc.candidates,
        basedOnStepIndex: sc.basedOnStepIndex ?? null,
        activeCandidateIndex: 0,
        pickedCandidateIndex: 0,
        isDraftExpand: Boolean(sc.isDraftExpand),
        draftMode: sc.draftMode || "",
        lastAiClosingHook: sc.aiClosingHook || "",
        lastScene: sc.scene || "",
        lastDomains: Array.isArray(sc.domains) ? sc.domains : [],
        lastTrack: sc.track || "default",
        draftText: sc.candidates[0]?.text || "",
      });
    }
    return;
  }

  const hadEmptyInput = elInput.value.trim().length === 0;
  const wasMatchingOldCandidate = state.candidates.some(
    (c) => String(c?.text || "").trim() === elInput.value.trim()
  );
  state.candidates = sc.candidates;
  state.basedOnStepIndex = sc.basedOnStepIndex ?? null;
  state.isDraftExpand = Boolean(sc.isDraftExpand);
  state.draftMode = sc.draftMode || "";
  state.lastAiClosingHook = sc.aiClosingHook || state.lastAiClosingHook;
  state.lastScene = sc.scene || "";
  state.lastDomains = Array.isArray(sc.domains) ? sc.domains : [];
  state.lastTrack = sc.track || "default";
  const usedLabel = sc.modelLabel || sc.model || "备用模型";
  state.fallbackNotice = sc.circuitBypassed
    ? `冷却绕过 → ${usedLabel}`
    : sc.fallbackUsed
      ? `已切 → ${usedLabel}`
      : "";
  state.lastPredictMeta = {
    model: sc.model || "",
    modelLabel: usedLabel,
    apiUsed: sc.apiUsed || "",
    effectiveThinkingLevel:
      sc.effectiveThinkingLevel || sc.thinkingLevel || "",
    lengthMode: sc.lengthMode || state.lengthMode,
    domainLabels: Array.isArray(sc.domainLabels) ? sc.domainLabels : [],
    gitState: sc.gitState || null,
    memoryUsedCount: Number(sc.memoryUsedCount || 0),
    durationMs: typeof sc.durationMs === "number" ? sc.durationMs : null,
    fromCache: Boolean(sc.fromCache),
    circuitBypassed: Boolean(sc.circuitBypassed),
    fallbackUsed: Boolean(sc.fallbackUsed),
  };
  if (!sc.isDraftExpand && "radar" in sc) {
    if (sc.radar && typeof sc.radar === "object") {
      state.predictionRadar = sc.radar;
      state.predictionRadarStep =
        typeof sc.basedOnStepIndex === "number"
          ? sc.basedOnStepIndex
          : state.latestReadyPlannerStepIndex;
    } else if (sc.radar === null) {
      state.predictionRadar = null;
      state.predictionRadarStep = null;
    }
    renderRadar();
  }
  state.errorText = "";

  if (hadEmptyInput || wasMatchingOldCandidate || (forceRefresh && !cleanDraft)) {
    selectCandidate(0, false);
  } else {
    state.activeCandidateIndex = -1;
    state.pickedCandidateIndex = -1;
    saveCurrentSessionCache();
    renderCandidates();
  }

  if (sc.circuitBypassed) {
    showToast(`冷却绕过 → ${usedLabel}`, 3200);
  } else if (sc.fallbackUsed) {
    showToast(`所选模型繁忙，已切 → ${usedLabel}`, 3400);
  } else if (cleanDraft) {
    showToast(
      sc.draftMode === "polish" ? "已专业润色为 4 个版本" : "已按草稿扩写 4 条"
    );
  } else if (silentUpgrade) {
    showToast(`已静默升级为 ${usedLabel} 深度版`, 2000);
  } else if (forceRefresh) {
    showToast("已换一批候选句");
  }
}

async function triggerPrediction({
  conversationId = "",
  forceRefresh = false,
  draftHint = "",
  draftMode = "",
  readyKey = "",
}) {
  const cleanConvId = String(conversationId || "").trim();
  const cleanDraft = String(draftHint || "").trim();
  if (!state.connected || !state.hasServerToolsCap) return;
  if (!cleanConvId && !cleanDraft) return;
  if (cleanDraft) {
    cancelInFlightSteer();
  }

  // 自动轮询重复命中同一 readyKey 时去重；用户切模型/切会话/手动刷新则递增序号抢占，绝不吞操作
  if (
    readyKey &&
    !forceRefresh &&
    !cleanDraft &&
    (state.predictInFlight || state.deepInFlight) &&
    inFlightReadyKey === readyKey
  ) {
    return;
  }

  const reqSeq = ++latestPredictSeq;
  inFlightReadyKey = readyKey || "";
  inFlightIsDraft = Boolean(cleanDraft);
  const syncedReadyKey = readyKey || buildCurrentReadyKey();
  if (syncedReadyKey) {
    state.lastPredictedReadyKey = syncedReadyKey;
  }

  // 仅自动预测（非草稿润色/扩写、非手动换一批）且主选强模型且开启双轨时，并发快慢双轨
  const useDualTrack =
    Boolean(readyKey) &&
    !forceRefresh &&
    !cleanDraft &&
    canUseDualTrackForCurrentModel();

  state.predictInFlight = true;
  state.deepInFlight = useDualTrack;
  state.interactionLocked = false;
  state.pendingDeepResult = null;
  state.errorText = "";
  renderUpgradeBanner();
  renderStatus();
  renderCandidates();
  updateComposerControls();

  const baseArgs = {
    forceRefresh,
    model: state.selectedModel,
    thinkingLevel: state.thinkingLevel,
    lengthMode: state.lengthMode,
  };
  if (cleanConvId) baseArgs.conversationId = cleanConvId;
  if (cleanDraft) {
    baseArgs.draftHint = cleanDraft;
    if (draftMode) baseArgs.draftMode = draftMode;
  }

  if (!useDualTrack) {
    try {
      const result = await app.callServerTool({
        name: "app_predict_next",
        arguments: { ...baseArgs, track: "default" },
      });
      if (reqSeq !== latestPredictSeq) return;
      const sameConv =
        (result?.structuredContent?.conversationId || cleanConvId || null) ===
        (state.activeConversationId || null);
      if (result?.isError) {
        if (sameConv) {
          state.errorText =
            result?.structuredContent?.error ||
            result?.content?.[0]?.text ||
            "预测请求失败";
        }
      } else if (result?.structuredContent?.candidates) {
        applyPredictionPayload(result.structuredContent, {
          forceRefresh,
          cleanDraft,
        });
      }
    } catch (err) {
      if (reqSeq !== latestPredictSeq) return;
      const sameConv =
        (cleanConvId || null) === (state.activeConversationId || null);
      if (sameConv) {
        state.errorText = `调用预测服务异常：${err?.message || String(err)}`;
      }
    } finally {
      if (reqSeq === latestPredictSeq) {
        state.predictInFlight = false;
        state.deepInFlight = false;
        inFlightReadyKey = "";
        inFlightIsDraft = false;
        renderStatus();
        renderCandidates();
        updateComposerControls();
      }
    }
    return;
  }

  // 并发真双轨：快轨 Flash-Lite 3.5 (~2.8s先出) + 慢轨主选强模型（无交互静默升级，有交互锁卡弹提示条）
  let fastRendered = false;
  let deepSettled = false;
  let fastError = "";

  const fastPromise = app
    .callServerTool({
      name: "app_predict_next",
      arguments: { ...baseArgs, track: "fast" },
    })
    .then((res) => {
      if (reqSeq !== latestPredictSeq || deepSettled) return;
      if (!res?.isError && res?.structuredContent?.candidates) {
        fastRendered = true;
        state.predictInFlight = false;
        applyPredictionPayload(res.structuredContent, {
          forceRefresh: false,
          cleanDraft: "",
        });
        renderStatus();
        renderCandidates();
        updateComposerControls();
      } else {
        fastError =
          res?.structuredContent?.error || res?.content?.[0]?.text || "";
      }
    })
    .catch((err) => {
      fastError = err?.message || String(err);
    });

  const deepPromise = app
    .callServerTool({
      name: "app_predict_next",
      arguments: { ...baseArgs, track: "deep" },
    })
    .then((res) => {
      deepSettled = true;
      if (reqSeq !== latestPredictSeq) return;
      state.deepInFlight = false;
      state.predictInFlight = false;
      inFlightReadyKey = "";

      const sameConv =
        (res?.structuredContent?.conversationId || cleanConvId || null) ===
        (state.activeConversationId || null);

      if (res?.isError || !res?.structuredContent?.candidates) {
        if (!fastRendered && sameConv) {
          state.errorText =
            res?.structuredContent?.error ||
            res?.content?.[0]?.text ||
            fastError ||
            "预测请求失败";
        }
        renderStatus();
        renderCandidates();
        updateComposerControls();
        return;
      }

      const sc = res.structuredContent;
      if (sameConv && fastRendered && state.interactionLocked) {
        // 用户已与侧边栏交互：绝不偷换当前卡片，改为顶部克制提示条
        state.pendingDeepResult = sc;
        renderUpgradeBanner();
        renderStatus();
        updateComposerControls();
        return;
      }

      state.pendingDeepResult = null;
      renderUpgradeBanner();
      applyPredictionPayload(sc, {
        forceRefresh: false,
        cleanDraft: "",
        silentUpgrade: Boolean(sameConv && fastRendered),
      });
      renderStatus();
      renderCandidates();
      updateComposerControls();
    })
    .catch((err) => {
      deepSettled = true;
      if (reqSeq !== latestPredictSeq) return;
      state.deepInFlight = false;
      state.predictInFlight = false;
      inFlightReadyKey = "";
      const sameConv =
        (cleanConvId || null) === (state.activeConversationId || null);
      if (!fastRendered && sameConv) {
        state.errorText = `调用预测服务异常：${err?.message || String(err)}`;
      }
      renderStatus();
      renderCandidates();
      updateComposerControls();
    });

  await Promise.allSettled([fastPromise, deepPromise]);
}

function applyServerState(sc, isInit = false) {
  if (!sc || typeof sc !== "object") return;

  const prevDistilledCount = state.distilledRuleCount;
  syncDistilledRuleCapacity(sc);

  if (sc.hostConversationId) {
    state.hostConversationId = sc.hostConversationId;
  }

  if (Array.isArray(sc.modelOptions) && sc.modelOptions.length > 0) {
    state.modelOptions = sc.modelOptions;
  }

  if (
    Array.isArray(sc.thinkingLevelOptions) &&
    sc.thinkingLevelOptions.length > 0
  ) {
    state.thinkingLevelOptions = sc.thinkingLevelOptions;
  }

  if (
    Array.isArray(sc.lengthModeOptions) &&
    sc.lengthModeOptions.length > 0
  ) {
    state.lengthModeOptions = sc.lengthModeOptions;
  }

  if (sc.memoryStats && typeof sc.memoryStats === "object") {
    state.memoryStats = sc.memoryStats;
  }

  if (sc.prefs && inFlightPrefsSaves === 0) {
    if (sc.prefs.model && (!state.prefsHydrated || !modelSelectDirty)) {
      state.selectedModel = sc.prefs.model;
    }
    if (
      sc.prefs.thinkingLevel &&
      (!state.prefsHydrated || !thinkingSelectDirty)
    ) {
      state.thinkingLevel = sc.prefs.thinkingLevel;
    }
    if (
      sc.prefs.lengthMode &&
      (!state.prefsHydrated || !lengthSelectDirty)
    ) {
      state.lengthMode = sc.prefs.lengthMode;
    }
    if (typeof sc.prefs.dualTrack === "boolean") {
      state.dualTrack = sc.prefs.dualTrack;
    }
    if (Array.isArray(sc.prefs.quickPhrases) && !state.keypadEditorOpen) {
      state.quickPhrases = sc.prefs.quickPhrases;
    }
    state.prefsHydrated = true;
  } else if (sc.model && !state.prefsHydrated) {
    state.selectedModel = sc.model;
  }

  if (Array.isArray(sc.conversations)) {
    state.conversations = sc.conversations;
  }

  const prevConvId = state.activeConversationId;
  const prevTurnStatus = state.turnStatus;
  const prevReadyStepIndex = state.latestReadyPlannerStepIndex;

  if (isInit && sc.requestedConversationId) {
    state.initialBoundDone = true;
    state.followLatest = false;
    state.selectedConversationId = sc.requestedConversationId;
    state.panelBoundConversationId = sc.requestedConversationId;
  } else if (!state.initialBoundDone) {
    const targetId =
      sc.hostConversationId ||
      sc.requestedConversationId ||
      sc.activeConversationId ||
      state.conversations[0]?.id ||
      "";
    if (targetId) {
      state.initialBoundDone = true;
      state.panelBoundConversationId = targetId;
      state.selectedConversationId = targetId;
      state.followLatest = false;
    }
  }

  let nextActiveId = sc.activeConversationId || null;
  if (!state.followLatest && state.selectedConversationId) {
    nextActiveId = state.selectedConversationId;
  }

  const convChanged = Boolean(prevConvId && nextActiveId !== prevConvId);
  if (convChanged) {
    saveCurrentSessionCache();
  }

  state.activeConversationId = nextActiveId;
  const matchedConv = state.conversations.find((c) => c.id === nextActiveId);
  state.activeTitle =
    matchedConv?.title ||
    (nextActiveId === sc.activeConversationId ? sc.activeTitle : "") ||
    state.activeTitle ||
    "";

  if (matchedConv) {
    state.latestStepIndex =
      typeof matchedConv.latestStepIndex === "number"
        ? matchedConv.latestStepIndex
        : null;
    state.latestReadyPlannerStepIndex =
      typeof matchedConv.latestReadyPlannerStepIndex === "number"
        ? matchedConv.latestReadyPlannerStepIndex
        : null;
    state.turnStatus = matchedConv.turnStatus || "empty";
  } else if (nextActiveId === sc.activeConversationId) {
    state.latestStepIndex =
      typeof sc.latestStepIndex === "number" ? sc.latestStepIndex : null;
    state.latestReadyPlannerStepIndex =
      typeof sc.latestReadyPlannerStepIndex === "number"
        ? sc.latestReadyPlannerStepIndex
        : null;
    state.turnStatus = sc.turnStatus || "empty";
  }

  state.personaPath = sc.personaPath || state.personaPath;
  state.personaFileUri = sc.personaFileUri || state.personaFileUri;

  const readyStepAdvanced =
    prevReadyStepIndex !== null &&
    state.latestReadyPlannerStepIndex !== null &&
    state.latestReadyPlannerStepIndex !== prevReadyStepIndex;
  const readyStepCleared =
    prevReadyStepIndex !== null && state.latestReadyPlannerStepIndex === null;

  if (convChanged) {
    state.localRadar =
      nextActiveId && nextActiveId === sc.activeConversationId && "radar" in sc
        ? sc.radar || null
        : null;
    restoreSessionCache(state.activeConversationId);
  } else {
    if (nextActiveId && nextActiveId === sc.activeConversationId) {
      if ("radar" in sc) {
        state.localRadar = sc.radar || null;
      }
    } else if (!nextActiveId) {
      state.localRadar = null;
    }

    if (
      state.turnStatus === "running" ||
      readyStepAdvanced ||
      readyStepCleared
    ) {
      state.predictionRadar = null;
      state.predictionRadarStep = null;
    }

    const hasActivePredictionOrBanner =
      state.deepInFlight ||
      state.predictInFlight ||
      Boolean(state.pendingDeepResult);
    const enteredRunning =
      state.turnStatus === "running" && prevTurnStatus !== "running";
    const staleTurnPredictionWhileRunning =
      (state.turnStatus === "running" ||
        state.latestReadyPlannerStepIndex === null) &&
      (state.deepInFlight ||
        Boolean(state.pendingDeepResult) ||
        (state.predictInFlight && !inFlightIsDraft));
    if (
      hasActivePredictionOrBanner &&
      (enteredRunning || readyStepCleared || staleTurnPredictionWhileRunning)
    ) {
      cancelInFlightPrediction();
    }
  }

  renderSessionSelect();
  renderModelSelect();
  renderThinkingSelect();
  renderLengthSelect();
  renderMemoryBadge();
  renderMemoryDrawer();
  renderPersonaRulesPanel();
  if (state.distillViewOpen) {
    syncDistillSelectionControls();
  }
  renderRadar();
  renderKeypad();
  renderStatus();
  renderCandidates();
  updateComposerControls();

  if (
    state.memoryDrawerOpen &&
    !state.distillViewOpen &&
    state.memoryDrawerTab === "persona_rules" &&
    prevDistilledCount !== state.distilledRuleCount &&
    !state.personaRulesLoading &&
    !state.personaRuleDeletingId
  ) {
    void loadPersonaRules();
  }

  const readyKey = buildCurrentReadyKey();
  if (readyKey) {
    const cacheUpToDate =
      state.candidates.length > 0 &&
      state.basedOnStepIndex === state.latestReadyPlannerStepIndex &&
      !state.isDraftExpand;
    if (
      !cacheUpToDate &&
      readyKey !== state.lastPredictedReadyKey
    ) {
      void triggerPrediction({
        conversationId: state.activeConversationId,
        forceRefresh: false,
        readyKey,
      });
    }
  }
}

async function pollOnce() {
  if (
    !state.connected ||
    !state.hasServerToolsCap ||
    state.pollInFlight ||
    document.hidden
  ) {
    return;
  }
  state.pollInFlight = true;
  try {
    const res = await app.callServerTool({
      name: "app_poll_state",
      arguments: {
        followLatest: state.followLatest,
        selectedConversationId: state.followLatest
          ? ""
          : state.selectedConversationId,
      },
    });
    if (!res?.isError && res?.structuredContent) {
      applyServerState(res.structuredContent, false);
    }
  } catch {
    // 面板关闭或重载期间中断的请求静默忽略
  } finally {
    state.pollInFlight = false;
  }
}

async function sendCurrentInput() {
  const text = elInput.value.trim();
  if (!text || state.sendInFlight) return;

  const guard = computeSendGuard();
  if (!guard.canDirectSend) {
    showToast("直发已禁用，请点「一键复制」");
    updateComposerControls();
    return;
  }

  state.sendInFlight = true;
  cancelInFlightSteer();
  updateComposerControls();
  try {
    const res = await app.sendMessage({
      role: "user",
      content: [{ type: "text", text }],
    });
    if (res?.isError) {
      showToast("宿主拒绝发送，请改用「一键复制」");
    } else {
      reportSendFeedback(text);
      cancelInFlightPrediction();
      state.composerEngaged = false;
      state.steerHistory = [];
      elInput.value = "";
      state.activeCandidateIndex = -1;
      state.pickedCandidateIndex = -1;
      renderStatus();
      renderCandidates();
      saveCurrentSessionCache();
      showToast("已发送到当前主对话");
    }
  } catch (err) {
    showToast(`发送失败：${err?.message || "请用一键复制"}`);
  } finally {
    state.sendInFlight = false;
    updateComposerControls();
  }
}

async function sendCandidateDirectly(index) {
  const item = state.candidates[index];
  const text = String(item?.text || "").trim();
  if (!text || state.sendInFlight) return;

  const guard = computeSendGuard();
  if (!guard.canDirectSend) {
    selectCandidate(index, true);
    await copyText(text, "防误发保护中，已填入并复制");
    return;
  }

  state.sendInFlight = true;
  cancelInFlightSteer();
  updateComposerControls();
  try {
    const res = await app.sendMessage({
      role: "user",
      content: [{ type: "text", text }],
    });
    if (res?.isError) {
      await copyText(text, "宿主拒绝发送，已复制该候选");
    } else {
      reportSendFeedback(text, "exact_hit");
      cancelInFlightPrediction();
      state.composerEngaged = false;
      state.steerHistory = [];
      elInput.value = "";
      state.activeCandidateIndex = -1;
      state.pickedCandidateIndex = -1;
      renderStatus();
      renderCandidates();
      saveCurrentSessionCache();
      showToast(`已直发第 ${index + 1} 条候选`);
    }
  } catch {
    await copyText(text, "发送失败，已复制该候选");
  } finally {
    state.sendInFlight = false;
    updateComposerControls();
  }
}

async function sendQuickPhrase(phrase) {
  const text = String(phrase?.text || "").trim();
  const label = String(phrase?.label || text).trim();
  if (!text || state.sendInFlight) return;
  cancelInFlightSteer();
  state.composerEngaged = false;

  const guard = computeSendGuard();
  if (!guard.canDirectSend) {
    // 防串台安全回退：绝不误发到另一对话，而是填入输入框并复制
    state.steerHistory = [];
    elInput.value = text;
    state.activeCandidateIndex = -1;
    renderCandidates();
    saveCurrentSessionCache();
    updateComposerControls();
    await copyText(text, "当前防误发保护中，已填入并复制");
    return;
  }

  state.sendInFlight = true;
  updateComposerControls();
  try {
    const res = await app.sendMessage({
      role: "user",
      content: [{ type: "text", text }],
    });
    if (res?.isError) {
      await copyText(text, "宿主拒绝发送，已复制常用语");
    } else {
      cancelInFlightPrediction();
      state.steerHistory = [];
      renderStatus();
      renderCandidates();
      showToast(`已直发：「${label}」`);
    }
  } catch {
    await copyText(text, "发送失败，已复制常用语");
  } finally {
    state.sendInFlight = false;
    updateComposerControls();
  }
}

// 事件绑定（必须在 app.connect() 之前注册宿主通知处理器）
app.addEventListener("toolresult", (result) => {
  if (!result?.structuredContent) return;
  if (!state.connected) {
    pendingInitToolResult = result.structuredContent;
    return;
  }
  applyServerState(result.structuredContent, true);
});

app.addEventListener("hostcontextchanged", (ctx) => {
  applyThemeFromContext(ctx);
  const ctxConvId = extractContextConversationId(ctx);
  if (ctxConvId) {
    state.hostConversationId = ctxConvId;
    renderSessionSelect();
    renderStatus();
    updateComposerControls();
  }
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    void pollOnce();
  }
});

elSelect.addEventListener("blur", () => {
  if (selectDirty) renderSessionSelect();
});

elSelect.addEventListener("change", () => {
  const val = elSelect.value;
  if (val === "__pending__") return;
  if (val === "__auto__") {
    state.followLatest = true;
    state.selectedConversationId = "";
  } else {
    state.followLatest = false;
    state.selectedConversationId = val;
  }
  state.lastPredictedReadyKey = "";
  renderStatus();
  updateComposerControls();
  void pollOnce();
});

elModelSelect.addEventListener("blur", () => {
  if (modelSelectDirty) renderModelSelect();
});

elModelSelect.addEventListener("change", async () => {
  const nextModel = elModelSelect.value;
  if (!nextModel || nextModel === state.selectedModel) return;
  const changeSeq = ++latestSelectorChangeSeq;
  state.selectedModel = nextModel;
  state.fallbackNotice = "";
  cancelInFlightPrediction();
  state.lastPredictedReadyKey = buildCurrentReadyKey();
  renderModelSelect();
  renderThinkingSelect();
  await savePrefsToServer({ model: nextModel });
  if (changeSeq !== latestSelectorChangeSeq) return;
  state.lastPredictedReadyKey = buildCurrentReadyKey();
  renderModelSelect();
  renderThinkingSelect();
  const draft = getDraftInfo();
  if (state.activeConversationId || draft.text) {
    void triggerPrediction({
      conversationId: state.activeConversationId || "",
      forceRefresh: false,
      draftHint: draft.text,
      draftMode: draft.mode,
    });
  }
});

if (elThinkingSelect) {
  elThinkingSelect.addEventListener("blur", () => {
    if (thinkingSelectDirty) renderThinkingSelect();
  });

  elThinkingSelect.addEventListener("change", async () => {
    const nextLevel = elThinkingSelect.value;
    if (!nextLevel || nextLevel === state.thinkingLevel) return;
    const changeSeq = ++latestSelectorChangeSeq;
    state.thinkingLevel = nextLevel;
    cancelInFlightPrediction();
    state.lastPredictedReadyKey = buildCurrentReadyKey();
    renderThinkingSelect();
    await savePrefsToServer({ thinkingLevel: nextLevel });
    if (changeSeq !== latestSelectorChangeSeq) return;
    state.lastPredictedReadyKey = buildCurrentReadyKey();
    renderThinkingSelect();
    const draft = getDraftInfo();
    if (state.activeConversationId || draft.text) {
      void triggerPrediction({
        conversationId: state.activeConversationId || "",
        forceRefresh: false,
        draftHint: draft.text,
        draftMode: draft.mode,
      });
    }
  });
}

if (elLengthSelect) {
  elLengthSelect.addEventListener("blur", () => {
    if (lengthSelectDirty) renderLengthSelect();
  });

  elLengthSelect.addEventListener("change", async () => {
    const nextMode = elLengthSelect.value;
    if (!nextMode || nextMode === state.lengthMode) return;
    const changeSeq = ++latestSelectorChangeSeq;
    state.lengthMode = nextMode;
    cancelInFlightPrediction();
    state.lastPredictedReadyKey = buildCurrentReadyKey();
    renderLengthSelect();
    await savePrefsToServer({ lengthMode: nextMode });
    if (changeSeq !== latestSelectorChangeSeq) return;
    state.lastPredictedReadyKey = buildCurrentReadyKey();
    renderLengthSelect();
    const draft = getDraftInfo();
    if (state.activeConversationId || draft.text) {
      void triggerPrediction({
        conversationId: state.activeConversationId || "",
        forceRefresh: false,
        draftHint: draft.text,
        draftMode: draft.mode,
      });
    }
  });
}

elBtnRebindWindow.addEventListener("click", () => {
  if (!state.activeConversationId || state.hostConversationId) return;
  state.panelBoundConversationId = state.activeConversationId;
  state.selectedConversationId = state.activeConversationId;
  state.followLatest = false;
  lastSelectSig = "";
  lastGuardSig = "";
  renderSessionSelect();
  renderStatus();
  updateComposerControls();
  showToast("已绑定为当前窗口对话");
});

elBtnRefresh.addEventListener("click", () => {
  const draft = getDraftInfo();
  if (!state.activeConversationId && !draft.text) return;
  void triggerPrediction({
    conversationId: state.activeConversationId || "",
    forceRefresh: !draft.text,
    draftHint: draft.text,
    draftMode: draft.mode,
  });
});

elBtnEditKeypad.addEventListener("click", () => {
  if (state.keypadEditorOpen) {
    closeKeypadEditor();
  } else {
    openKeypadEditor();
  }
});

const passthroughSchema = {
  "~standard": {
    version: 1,
    vendor: "next-prompt-predictor",
    validate: (value) => ({ value }),
  },
};

async function openAuxFileUri(fileUri, label, fallbackCopyText = "") {
  if (!fileUri) {
    showToast("尚未获取到文件路径");
    return;
  }
  try {
    const res = await app.request(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: {
          tabType: "fileView",
          uri: fileUri,
        },
      },
      passthroughSchema
    );
    if (res?.isError) {
      throw new Error("toggle_aux_pane_error");
    }
    showToast(`已在侧边栏打开 ${label || "文件"}`);
  } catch {
    const toCopy = fallbackCopyText || fileUri || label;
    await copyText(toCopy, "已复制文件路径到剪贴板");
  }
}

elBtnPersona.addEventListener("click", async () => {
  if (!state.personaFileUri) {
    showToast("尚未获取到画像文件路径");
    return;
  }
  try {
    const res = await app.request(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: {
          tabType: "fileView",
          uri: state.personaFileUri,
        },
      },
      passthroughSchema
    );
    if (res?.isError) {
      throw new Error("toggle_aux_pane_error");
    }
    showToast("已在侧边栏打开 persona_prompt.md");
  } catch {
    if (state.personaPath && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(state.personaPath).catch(() => {});
      showToast("已复制画像文件路径到剪贴板");
    } else {
      showToast(state.personaPath || "请查看 config/persona_prompt.md");
    }
  }
});

elCandidates.addEventListener("pointerenter", () => {
  markUserInteracted();
});

if (elMemoryBadge) {
  elMemoryBadge.addEventListener("click", () => {
    const nextOpen = !state.memoryDrawerOpen;
    state.memoryDrawerOpen = nextOpen;
    if (!nextOpen) {
      closeDistillView();
    }
    renderMemoryBadge();
    renderMemoryDrawer();
    renderPersonaRulesPanel();
    if (state.memoryDrawerOpen) {
      if (state.memoryDrawerTab === "persona_rules") {
        void loadPersonaRules();
      } else {
        void manageMemory("list");
      }
    }
  });
}

if (elBtnCloseMemory) {
  elBtnCloseMemory.addEventListener("click", () => {
    state.memoryDrawerOpen = false;
    closeDistillView();
    renderMemoryBadge();
    renderMemoryDrawer();
    renderPersonaRulesPanel();
  });
}

if (elTabMemSamples) {
  elTabMemSamples.addEventListener("click", () => {
    if (state.memoryDrawerTab === "samples" && !state.distillViewOpen) return;
    state.memoryDrawerTab = "samples";
    renderMemoryDrawer();
    renderPersonaRulesPanel();
    if (state.memoryDrawerOpen) {
      void manageMemory("list");
    }
  });
}

if (elTabPersonaRules) {
  elTabPersonaRules.addEventListener("click", () => {
    if (state.memoryDrawerTab === "persona_rules" && !state.distillViewOpen) {
      return;
    }
    state.memoryDrawerTab = "persona_rules";
    renderMemoryDrawer();
    renderPersonaRulesPanel();
    if (state.memoryDrawerOpen) {
      void loadPersonaRules();
    }
  });
}

if (elBtnGotoPersonaRules) {
  elBtnGotoPersonaRules.addEventListener("click", () => {
    if (state.distillApplyInFlight) return;
    closeDistillView();
    state.memoryDrawerTab = "persona_rules";
    renderMemoryDrawer();
    renderDistillPanel();
    renderPersonaRulesPanel();
    if (state.memoryDrawerOpen) {
      void loadPersonaRules();
    }
  });
}

if (elBtnDistill) {
  elBtnDistill.addEventListener("click", () => {
    void triggerDistillPersona();
  });
}

if (elBtnDistillBack) {
  elBtnDistillBack.addEventListener("click", () => {
    if (state.distillApplyInFlight) return;
    closeDistillView();
    renderMemoryDrawer();
    renderDistillPanel();
    renderPersonaRulesPanel();
  });
}

if (elBtnApplyDistill) {
  elBtnApplyDistill.addEventListener("click", () => {
    void applySelectedDistillRules();
  });
}

for (const btn of elSteerActionBtns) {
  btn.addEventListener("click", () => {
    const action = btn.dataset.action || "";
    if (action) {
      void triggerSteer(action);
    }
  });
}

if (elBtnSteerUndo) {
  elBtnSteerUndo.addEventListener("click", () => {
    undoSteer();
  });
}

if (elChkDualTrack) {
  elChkDualTrack.addEventListener("change", async () => {
    const nextDual = Boolean(elChkDualTrack.checked);
    state.dualTrack = nextDual;
    const shouldSyncReadyKey =
      state.isDraftExpand ||
      (state.candidates.length > 0 &&
        typeof state.latestReadyPlannerStepIndex === "number" &&
        state.basedOnStepIndex === state.latestReadyPlannerStepIndex) ||
      Boolean(state.errorText);
    if (shouldSyncReadyKey) {
      const syncKey = buildCurrentReadyKey();
      if (syncKey) state.lastPredictedReadyKey = syncKey;
    }
    await savePrefsToServer({ dualTrack: nextDual });
    if (shouldSyncReadyKey) {
      const syncKey = buildCurrentReadyKey();
      if (syncKey) state.lastPredictedReadyKey = syncKey;
    }
    showToast(nextDual ? "已开启极速双轨 (~2.8s先出)" : "已切换为强模型单轨");
  });
}

if (elBtnApplyDeep) {
  elBtnApplyDeep.addEventListener("click", () => {
    const pending = state.pendingDeepResult;
    if (!pending) return;
    state.pendingDeepResult = null;
    state.interactionLocked = false;
    renderUpgradeBanner();
    applyPredictionPayload(pending, { forceRefresh: false, cleanDraft: "" });
    renderRadar();
    renderStatus();
    renderCandidates();
    updateComposerControls();
    if (!pending.circuitBypassed && !pending.fallbackUsed) {
      showToast(`已切换为 ${pending.modelLabel || pending.model || "深度"}版`);
    }
  });
}

if (elBtnDismissDeep) {
  elBtnDismissDeep.addEventListener("click", () => {
    state.pendingDeepResult = null;
    renderUpgradeBanner();
  });
}

elInput.addEventListener("focus", () => {
  markUserInteracted();
  if (elInput.value.trim().length > 0 && !state.composerEngaged) {
    state.composerEngaged = true;
    renderSteerBar();
  }
});

elInput.addEventListener("click", () => {
  markUserInteracted();
  if (elInput.value.trim().length > 0 && !state.composerEngaged) {
    state.composerEngaged = true;
    renderSteerBar();
  }
});

elInput.addEventListener("input", () => {
  markUserInteracted();
  cancelInFlightSteer();
  if (!elInput.value.trim()) {
    state.composerEngaged = false;
    state.pickedCandidateIndex = -1;
    state.steerHistory = [];
  } else {
    state.composerEngaged = true;
  }
  saveCurrentSessionCache();
  updateComposerControls();
});

elBtnCopy.addEventListener("click", () => {
  void copyText(elInput.value);
});

elBtnSend.addEventListener("click", () => {
  void sendCurrentInput();
});

const SHIFTED_DIGIT_KEY_MAP = { "!": 0, "@": 1, "#": 2, $: 3 };

function parseCandidateShortcutIndex(e) {
  const codeMatch =
    typeof e.code === "string"
      ? /^(?:Digit|Numpad)([1-4])$/.exec(e.code)
      : null;
  if (codeMatch) {
    return Number(codeMatch[1]) - 1;
  }
  if (typeof e.key === "string") {
    if (/^[1-4]$/.test(e.key)) {
      return Number(e.key) - 1;
    }
    if (Object.prototype.hasOwnProperty.call(SHIFTED_DIGIT_KEY_MAP, e.key)) {
      return SHIFTED_DIGIT_KEY_MAP[e.key];
    }
  }
  return -1;
}

document.addEventListener("keydown", (e) => {
  if (state.keypadEditorOpen) return;

  if (state.distillViewOpen && e.key === "Escape") {
    e.preventDefault();
    if (state.distillApplyInFlight) return;
    closeDistillView();
    renderMemoryDrawer();
    renderDistillPanel();
    renderPersonaRulesPanel();
    return;
  }

  if (
    e.key === "Tab" &&
    !e.ctrlKey &&
    !e.altKey &&
    !e.metaKey &&
    !state.distillViewOpen
  ) {
    if (state.candidates.length > 0) {
      e.preventDefault();
      const delta = e.shiftKey ? -1 : 1;
      const nextIdx =
        state.activeCandidateIndex < 0 ? 0 : state.activeCandidateIndex + delta;
      selectCandidate(nextIdx, true);
    }
    return;
  }

  // Alt+1~4 快速选卡填入；Alt+Shift+1~4 直接发送对应候选卡（兼容 QWERTY 下 Shift+1..4 产出 !/@/#/$）
  if (e.altKey && !e.ctrlKey && !e.metaKey) {
    const idx = parseCandidateShortcutIndex(e);
    if (idx >= 0) {
      if (idx < state.candidates.length) {
        e.preventDefault();
        if (e.shiftKey) {
          void sendCandidateDirectly(idx);
        } else {
          selectCandidate(idx, true);
        }
      }
      return;
    }
  }

  // Alt+Enter：输入框有草稿时立即触发扩写/专业润色
  if (e.key === "Enter" && e.altKey && !e.ctrlKey && !e.metaKey) {
    const draft = getDraftInfo();
    if (draft.text) {
      e.preventDefault();
      void triggerPrediction({
        conversationId: state.activeConversationId || "",
        forceRefresh: false,
        draftHint: draft.text,
        draftMode: draft.mode,
      });
    }
    return;
  }

  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    void sendCurrentInput();
  }
});

async function bootstrap() {
  try {
    // 立即先渲染默认常用语键位与顶栏控件，确保首帧即可见
    renderModelSelect();
    renderThinkingSelect();
    renderLengthSelect();
    renderMemoryBadge();
    renderRadar();
    renderSteerBar();
    renderKeypad();

    await app.connect();
    state.connected = true;

    const caps = app.getHostCapabilities() || {};
    state.hasMessageCap = Boolean(caps.message);
    state.hasServerToolsCap = caps.serverTools !== false;

    const ctx = app.getHostContext();
    applyThemeFromContext(ctx);
    const ctxConvId = extractContextConversationId(ctx);
    if (ctxConvId) {
      state.hostConversationId = ctxConvId;
    }

    updateComposerControls();

    if (pendingInitToolResult) {
      const queued = pendingInitToolResult;
      pendingInitToolResult = null;
      applyServerState(queued, true);
    } else {
      await pollOnce();
    }

    pollTimer = setInterval(() => {
      void pollOnce();
    }, POLL_INTERVAL_MS);
    void pollTimer;
  } catch (err) {
    state.errorText = `MCP App 握手失败：${err?.message || String(err)}`;
    renderStatus();
    renderCandidates();
  }
}

void bootstrap();
