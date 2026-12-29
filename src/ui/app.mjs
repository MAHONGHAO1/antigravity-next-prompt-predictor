import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps/app-with-deps";

const POLL_INTERVAL_MS = 2500;

const FALLBACK_MODEL_OPTIONS = [
  { id: "deepseek-flash", label: "DeepSeek Flash · 极速推荐", shortLabel: "DeepSeek Flash" },
  { id: "deepseek-chat", label: "DeepSeek Chat · 通用对话", shortLabel: "DeepSeek Chat" },
  { id: "deepseek-reasoner", label: "DeepSeek Reasoner · 深度推理", shortLabel: "DeepSeek Reasoner" },
  { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen · 强推理", shortLabel: "4 Hydrogen" },
  { id: "gemini-3-flash-preview", label: "Gemini 3 Flash · 稳快推理", shortLabel: "3 Flash" },
  { id: "gemini-helium", label: "Gemini Helium · 均衡日常", shortLabel: "Helium" },
  { id: "gemini-4-neon", label: "Gemini 4 Neon · 旗舰快思考", shortLabel: "4 Neon" },
  { id: "gemini-4-carbon", label: "Gemini 4 Carbon · 顶级深思考", shortLabel: "4 Carbon" },
  { id: "gemini-3.5-flash-lite", label: "Flash-Lite 3.5 · 轻量快速", shortLabel: "Flash-Lite 3.5" },
  { id: "gemini-3.1-flash-lite-preview", label: "Flash-Lite 3.1 · 极速兜底", shortLabel: "Flash-Lite 3.1" },
];

const FALLBACK_THINKING_OPTIONS = [
  { id: "minimal", label: "思考: 极简" },
  { id: "low", label: "思考: 低" },
  { id: "medium", label: "思考: 中" },
  { id: "high", label: "思考: 高" },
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
const elBtnRefresh = document.getElementById("btn-refresh");
const elBtnPersona = document.getElementById("btn-persona");
const elStatusDot = document.getElementById("status-dot");
const elStatusText = document.getElementById("status-text");
const elCandidates = document.getElementById("candidates-area");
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

// 会话级内存缓存：禁止使用 localStorage（sandbox srcdoc iframe 透明源会抛 SecurityError）
const sessionCache = new Map();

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
  quickPhrases: DEFAULT_QUICK_PHRASES.map((p) => ({ ...p })),
  prefsHydrated: false,
  keypadEditorOpen: false,
  candidates: [],
  activeCandidateIndex: -1,
  basedOnStepIndex: null,
  isDraftExpand: false,
  fallbackNotice: "",
  lastPredictedReadyKey: "",
  pollInFlight: false,
  predictInFlight: false,
  sendInFlight: false,
  prefsSaveInFlight: false,
  errorText: "",
};

let toastTimer = null;
let pollTimer = null;
let pendingInitToolResult = null;
let lastSelectSig = "";
let selectDirty = false;
let lastModelSelectSig = "";
let modelSelectDirty = false;
let lastThinkingSelectSig = "";
let thinkingSelectDirty = false;
let lastKeypadSig = "";
let lastCandidatesSig = "";
let lastGuardSig = "";

function showToast(msg, durationMs = 2400) {
  if (toastTimer) clearTimeout(toastTimer);
  elToast.textContent = msg;
  if (durationMs > 0) {
    toastTimer = setTimeout(() => {
      elToast.textContent = "";
    }, durationMs);
  }
}

function getDraftExpandHint() {
  const raw = elInput.value.trim();
  if (!raw) return "";
  const matchesCandidate = state.candidates.some(
    (c) => String(c?.text || "").trim() === raw
  );
  return matchesCandidate ? "" : raw;
}

function saveCurrentSessionCache() {
  if (!state.activeConversationId) return;
  sessionCache.set(state.activeConversationId, {
    candidates: state.candidates,
    basedOnStepIndex: state.basedOnStepIndex,
    activeCandidateIndex: state.activeCandidateIndex,
    isDraftExpand: state.isDraftExpand,
    draftText: elInput.value,
  });
}

function restoreSessionCache(conversationId) {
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
    state.isDraftExpand = Boolean(cached.isDraftExpand);
    elInput.value = typeof cached.draftText === "string" ? cached.draftText : "";
    state.errorText = "";
  } else {
    state.candidates = [];
    state.basedOnStepIndex = null;
    state.activeCandidateIndex = -1;
    state.isDraftExpand = false;
    elInput.value = "";
    state.errorText = "";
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
  const draftHint = getDraftExpandHint();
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

  const nextRefreshLabel = draftHint ? "按草稿扩写" : "换一批";
  if (elBtnRefresh.textContent !== nextRefreshLabel) {
    elBtnRefresh.textContent = nextRefreshLabel;
  }
  elBtnRefresh.classList.toggle("expand-mode", Boolean(draftHint));

  const refreshDisabled =
    !state.connected || !state.activeConversationId || state.predictInFlight;
  if (elBtnRefresh.disabled !== refreshDisabled) {
    elBtnRefresh.disabled = refreshDisabled;
  }

  const keypadButtons = elKeypadGrid.querySelectorAll(".key-btn");
  keypadButtons.forEach((btn) => {
    const disabled = state.sendInFlight || !state.connected;
    if (btn.disabled !== disabled) btn.disabled = disabled;
  });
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
  const nextSig = JSON.stringify({
    selected: state.thinkingLevel,
    opts: options.map((t) => [t.id, t.label]),
  });

  if (nextSig === lastThinkingSelectSig) return;
  if (document.activeElement === elThinkingSelect) {
    thinkingSelectDirty = true;
    return;
  }

  lastThinkingSelectSig = nextSig;
  thinkingSelectDirty = false;

  const fragment = document.createDocumentFragment();
  for (const opt of options) {
    const el = document.createElement("option");
    el.value = opt.id;
    el.textContent = opt.label;
    fragment.appendChild(el);
  }
  elThinkingSelect.replaceChildren(fragment);
  elThinkingSelect.value = state.thinkingLevel;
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

  if (state.predictInFlight) {
    nextDotClass = "dot loading";
    nextText = getDraftExpandHint()
      ? "正在按草稿扩写…"
      : `正在预测下一句 (${state.activeTitle || "当前对话"})…`;
  } else if (state.errorText) {
    nextDotClass = "dot error";
    nextText = "生成异常，可点右上角重试";
  } else if (!state.activeConversationId) {
    nextText = "未发现顶层主对话";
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
    let modeTag = state.isDraftExpand ? "草稿扩写" : "已绑定本对话";
    if (state.followLatest) {
      modeTag = "自动跟随";
    } else if (owningId && state.activeConversationId !== owningId) {
      modeTag = "预览其他对话";
    }
    const fallbackTag = state.fallbackNotice ? ` · ${state.fallbackNotice}` : "";
    nextText = `${baseTag} · ${modeTag}${fallbackTag}`;
  }

  if (elStatusDot.className !== nextDotClass) {
    elStatusDot.className = nextDotClass;
  }
  if (elStatusText.textContent !== nextText) {
    elStatusText.textContent = nextText;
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
    const nextHint = isActive ? "Tab 当前填入" : "点选 / Tab";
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

    const hint = document.createElement("span");
    hint.className = "tab-hint";
    hint.textContent = isActive ? "Tab 当前填入" : "点选 / Tab";

    header.append(tag, hint);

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
    btn.title = `${phrase.text}（左键直发 · 右键 / Shift+单击填入输入框）`;
    btn.disabled = state.sendInFlight || !state.connected;
    btn.addEventListener("click", (e) => {
      if (e.shiftKey) {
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
  state.prefsSaveInFlight = true;
  try {
    const res = await app.callServerTool({
      name: "app_save_prefs",
      arguments: partial,
    });
    if (!res?.isError && res?.structuredContent?.prefs) {
      const prefs = res.structuredContent.prefs;
      if (prefs.model) state.selectedModel = prefs.model;
      if (prefs.thinkingLevel) state.thinkingLevel = prefs.thinkingLevel;
      if (Array.isArray(prefs.quickPhrases)) {
        state.quickPhrases = prefs.quickPhrases;
      }
      state.prefsHydrated = true;
      return prefs;
    }
    showToast(res?.content?.[0]?.text || "保存偏好失败");
    return null;
  } catch (err) {
    showToast(`保存偏好失败：${err?.message || String(err)}`);
    return null;
  } finally {
    state.prefsSaveInFlight = false;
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
  const count = state.candidates.length;
  const normalized = ((index % count) + count) % count;
  state.activeCandidateIndex = normalized;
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
  elInput.value = text;
  state.activeCandidateIndex = -1;
  renderCandidates();
  saveCurrentSessionCache();
  updateComposerControls();
  elInput.focus();
  const end = elInput.value.length;
  elInput.setSelectionRange(end, end);
  showToast(`已填入输入框：「${label}」`);
}

const app = new App(
  { name: "NextPromptPredictor", version: "0.4.3" },
  {},
  { autoResize: false }
);

async function triggerPrediction({
  conversationId,
  forceRefresh = false,
  draftHint = "",
  readyKey = "",
}) {
  if (!state.connected || !state.hasServerToolsCap || !conversationId) return;
  if (state.predictInFlight) return;

  if (readyKey) {
    state.lastPredictedReadyKey = readyKey;
  }
  state.predictInFlight = true;
  state.errorText = "";
  renderStatus();
  renderCandidates();
  updateComposerControls();

  try {
    const args = {
      conversationId,
      forceRefresh,
      model: state.selectedModel,
      thinkingLevel: state.thinkingLevel,
    };
    if (draftHint) {
      args.draftHint = draftHint;
    }

    const result = await app.callServerTool({
      name: "app_predict_next",
      arguments: args,
    });

    if (result?.isError) {
      const errMsg =
        result?.structuredContent?.error ||
        result?.content?.[0]?.text ||
        "预测请求失败";
      state.errorText = errMsg;
    } else if (result?.structuredContent?.candidates) {
      const sc = result.structuredContent;
      if (sc.conversationId === state.activeConversationId) {
        const hadEmptyInput = elInput.value.trim().length === 0;
        const wasMatchingOldCandidate = state.candidates.some(
          (c) => c.text === elInput.value.trim()
        );
        state.candidates = sc.candidates;
        state.basedOnStepIndex = sc.basedOnStepIndex;
        state.isDraftExpand = Boolean(sc.isDraftExpand);
        const usedLabel = sc.modelLabel || sc.model || "备用模型";
        state.fallbackNotice = sc.fallbackUsed ? `已切至 ${usedLabel}` : "";
        state.errorText = "";

        if (hadEmptyInput || wasMatchingOldCandidate || (forceRefresh && !draftHint)) {
          selectCandidate(0, false);
        } else {
          state.activeCandidateIndex = 0;
          saveCurrentSessionCache();
          renderCandidates();
        }
        if (sc.fallbackUsed) {
          showToast(`所选模型繁忙或受限，已自动切至 ${usedLabel}`, 3400);
        } else if (draftHint) {
          showToast("已按草稿扩写 4 条");
        } else if (forceRefresh) {
          showToast("已换一批候选句");
        }
      } else {
        sessionCache.set(sc.conversationId, {
          candidates: sc.candidates,
          basedOnStepIndex: sc.basedOnStepIndex,
          activeCandidateIndex: 0,
          isDraftExpand: Boolean(sc.isDraftExpand),
          draftText: sc.candidates[0]?.text || "",
        });
      }
    }
  } catch (err) {
    state.errorText = `调用预测服务异常：${err?.message || String(err)}`;
  } finally {
    state.predictInFlight = false;
    renderStatus();
    renderCandidates();
    updateComposerControls();
  }
}

function applyServerState(sc, isInit = false) {
  if (!sc || typeof sc !== "object") return;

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

  if (sc.prefs && !state.prefsSaveInFlight) {
    if (sc.prefs.model && (!state.prefsHydrated || !modelSelectDirty)) {
      state.selectedModel = sc.prefs.model;
    }
    if (
      sc.prefs.thinkingLevel &&
      (!state.prefsHydrated || !thinkingSelectDirty)
    ) {
      state.thinkingLevel = sc.prefs.thinkingLevel;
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

  const convChanged = Boolean(prevConvId && nextActiveId && nextActiveId !== prevConvId);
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

  if (convChanged) {
    restoreSessionCache(state.activeConversationId);
  }

  renderSessionSelect();
  renderModelSelect();
  renderThinkingSelect();
  renderKeypad();
  renderStatus();
  renderCandidates();
  updateComposerControls();

  if (
    state.activeConversationId &&
    typeof state.latestReadyPlannerStepIndex === "number"
  ) {
    const readyKey = `${state.activeConversationId}:${state.latestReadyPlannerStepIndex}:${state.selectedModel}:${state.thinkingLevel}`;
    const cacheUpToDate =
      state.candidates.length > 0 &&
      state.basedOnStepIndex === state.latestReadyPlannerStepIndex &&
      !state.isDraftExpand;
    if (
      !cacheUpToDate &&
      readyKey !== state.lastPredictedReadyKey &&
      !state.predictInFlight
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
  updateComposerControls();
  try {
    const res = await app.sendMessage({
      role: "user",
      content: [{ type: "text", text }],
    });
    if (res?.isError) {
      showToast("宿主拒绝发送，请改用「一键复制」");
    } else {
      elInput.value = "";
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

async function sendQuickPhrase(phrase) {
  const text = String(phrase?.text || "").trim();
  const label = String(phrase?.label || text).trim();
  if (!text || state.sendInFlight) return;

  const guard = computeSendGuard();
  if (!guard.canDirectSend) {
    // 防串台安全回退：绝不误发到另一对话，而是填入输入框并复制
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
  state.selectedModel = nextModel;
  state.lastPredictedReadyKey = "";
  await savePrefsToServer({ model: nextModel });
  renderModelSelect();
  if (state.activeConversationId) {
    void triggerPrediction({
      conversationId: state.activeConversationId,
      forceRefresh: true,
      draftHint: getDraftExpandHint(),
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
    state.thinkingLevel = nextLevel;
    state.lastPredictedReadyKey = "";
    await savePrefsToServer({ thinkingLevel: nextLevel });
    renderThinkingSelect();
    if (state.activeConversationId) {
      void triggerPrediction({
        conversationId: state.activeConversationId,
        forceRefresh: true,
        draftHint: getDraftExpandHint(),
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
  if (!state.activeConversationId) return;
  const draftHint = getDraftExpandHint();
  void triggerPrediction({
    conversationId: state.activeConversationId,
    forceRefresh: !draftHint,
    draftHint,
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

elInput.addEventListener("input", () => {
  saveCurrentSessionCache();
  updateComposerControls();
});

elBtnCopy.addEventListener("click", () => {
  void copyText(elInput.value);
});

elBtnSend.addEventListener("click", () => {
  void sendCurrentInput();
});

document.addEventListener("keydown", (e) => {
  if (
    e.key === "Tab" &&
    !e.ctrlKey &&
    !e.altKey &&
    !e.metaKey &&
    !state.keypadEditorOpen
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

  if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !state.keypadEditorOpen) {
    e.preventDefault();
    void sendCurrentInput();
  }
});

async function bootstrap() {
  try {
    // 立即先渲染默认常用语键位，确保首帧即可见
    renderModelSelect();
    renderThinkingSelect();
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
