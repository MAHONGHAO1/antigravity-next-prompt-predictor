import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps/app-with-deps";

const POLL_INTERVAL_MS = 2500;

const elSelect = document.getElementById("session-select");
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
const elToast = document.getElementById("toast-msg");

// 会话级前端缓存：切换会话或主对话进入新一轮执行时不清空上一轮卡片，杜绝白屏闪烁
const sessionCache = new Map();

const state = {
  connected: false,
  hasMessageCap: false,
  hasServerToolsCap: false,
  // 默认打开即直接锁定绑定到当前对话，避免多窗口后台任务横跳串台
  followLatest: false,
  initialBoundDone: false,
  selectedConversationId: "",
  // 防串台锚点：优先宿主显式传入的会话 ID，否则为本面板首次绑定/用户手动改绑的会话 ID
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
  candidates: [],
  activeCandidateIndex: -1,
  basedOnStepIndex: null,
  lastPredictedReadyKey: "",
  pollInFlight: false,
  predictInFlight: false,
  sendInFlight: false,
  errorText: "",
};

let toastTimer = null;
let pollTimer = null;
let pendingInitToolResult = null;
let lastSelectSig = "";
let selectDirty = false;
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

function saveCurrentSessionCache() {
  if (!state.activeConversationId) return;
  sessionCache.set(state.activeConversationId, {
    candidates: state.candidates,
    basedOnStepIndex: state.basedOnStepIndex,
    activeCandidateIndex: state.activeCandidateIndex,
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
    elInput.value = typeof cached.draftText === "string" ? cached.draftText : "";
    state.errorText = "";
  } else {
    state.candidates = [];
    state.basedOnStepIndex = null;
    state.activeCandidateIndex = -1;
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

/**
 * 计算防串台直发门禁：
 * 1) 宿主未授予 message 权限 -> 禁用直发，不可改绑
 * 2) 预览了非当前面板绑定的另一会话 -> 禁用直发；若宿主未硬锁 hostConversationId，允许点「设为本窗口」改绑
 */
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

  const refreshDisabled =
    !state.connected || !state.activeConversationId || state.predictInFlight;
  if (elBtnRefresh.disabled !== refreshDisabled) {
    elBtnRefresh.disabled = refreshDisabled;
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

  // 用户正在展开下拉框挑选时，暂不重建 option 节点，待 blur 后再补刷，避免菜单闪关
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

  // 将可选的自动跟随模式放到列表最后，避免默认误选引发多窗口串台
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
    nextText = `正在预测下一句 (${state.activeTitle || "当前对话"})…`;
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
    let modeTag = "已绑定本对话";
    if (state.followLatest) {
      modeTag = "自动跟随";
    } else if (owningId && state.activeConversationId !== owningId) {
      modeTag = "预览其他对话";
    }
    nextText = `${baseTag} · ${modeTag}`;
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

  // 关键防闪烁：候选内容未变（如稳态轮询或 Tab / 点击切换选中卡片）时，绝不重建 DOM 节点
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
      "正在结合最近 5 轮纯文本对话与个人沟通画像生成 3 条候选句…";
    elCandidates.replaceChildren(loadingDiv);
    return;
  }

  if (state.candidates.length === 0) {
    const emptyDiv = document.createElement("div");
    emptyDiv.className = "empty-box";
    emptyDiv.textContent =
      state.turnStatus === "running"
        ? "当前主对话仍在执行工具或生成回复，等本轮最终回复完成后将自动生成 3 条候选下一句（也可随时点右上角「刷新 / 换一批」基于已有轮次立刻生成）。"
        : "暂无候选句，点击右上角「刷新 / 换一批」即可立即生成。";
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

async function copyInputText() {
  const text = elInput.value.trim();
  if (!text) return;

  let copied = false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      copied = false;
    }
  }

  if (!copied) {
    const temp = document.createElement("textarea");
    temp.value = text;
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

  showToast(copied ? "已复制到剪贴板" : "复制受限，请手动 Ctrl+C");
}

const app = new App(
  { name: "NextPromptPredictor", version: "0.1.0" },
  {},
  { autoResize: false }
);

async function triggerPrediction({
  conversationId,
  forceRefresh = false,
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
    const result = await app.callServerTool({
      name: "app_predict_next",
      arguments: {
        conversationId,
        forceRefresh,
      },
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
        state.errorText = "";

        if (hadEmptyInput || wasMatchingOldCandidate || forceRefresh) {
          selectCandidate(0, false);
        } else {
          state.activeCandidateIndex = 0;
          saveCurrentSessionCache();
          renderCandidates();
        }
        if (forceRefresh) {
          showToast("已换一批候选句");
        }
      } else {
        // 后台返回的其他会话结果仍写入缓存，下次切回秒显示
        sessionCache.set(sc.conversationId, {
          candidates: sc.candidates,
          basedOnStepIndex: sc.basedOnStepIndex,
          activeCandidateIndex: 0,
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

  if (Array.isArray(sc.conversations)) {
    state.conversations = sc.conversations;
  }

  const prevConvId = state.activeConversationId;

  // 当 AI 显式通过 open_panel({ conversationId }) 调用时，直接绑定到该指定对话并锁定
  if (isInit && sc.requestedConversationId) {
    state.initialBoundDone = true;
    state.followLatest = false;
    state.selectedConversationId = sc.requestedConversationId;
    state.panelBoundConversationId = sc.requestedConversationId;
  } else if (!state.initialBoundDone) {
    // 首次打开面板（如从右侧边栏 "+" 菜单启动）：立刻锁定到当前命中对话，禁止后续自动乱跳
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
  renderStatus();
  renderCandidates();
  updateComposerControls();

  // 核心触发条件：仅当目标绑定对话刚完成一轮最终 PLANNER_RESPONSE 且当前无对应预测缓存时，才自动调用一次预测
  if (
    state.activeConversationId &&
    typeof state.latestReadyPlannerStepIndex === "number"
  ) {
    const readyKey = `${state.activeConversationId}:${state.latestReadyPlannerStepIndex}`;
    const cacheUpToDate =
      state.candidates.length > 0 &&
      state.basedOnStepIndex === state.latestReadyPlannerStepIndex;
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
  if (selectDirty) {
    renderSessionSelect();
  }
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
  void triggerPrediction({
    conversationId: state.activeConversationId,
    forceRefresh: true,
  });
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
  void copyInputText();
});

elBtnSend.addEventListener("click", () => {
  void sendCurrentInput();
});

// 全局键盘交互：Tab / Shift+Tab 循环切换 3 条候选句；Ctrl+Enter / Cmd+Enter 直发
document.addEventListener("keydown", (e) => {
  if (e.key === "Tab" && !e.ctrlKey && !e.altKey && !e.metaKey) {
    if (state.candidates.length > 0) {
      e.preventDefault();
      const delta = e.shiftKey ? -1 : 1;
      const nextIdx =
        state.activeCandidateIndex < 0 ? 0 : state.activeCandidateIndex + delta;
      selectCandidate(nextIdx, true);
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

    // 若握手期间宿主已回推 toolresult，立即消费；否则主动拉一次初始状态
    if (pendingInitToolResult) {
      const queued = pendingInitToolResult;
      pendingInitToolResult = null;
      applyServerState(queued, true);
    } else {
      await pollOnce();
    }

    // 仅在面板打开且可见期间轻量轮询 step_index；面板关闭 iframe 销毁后自动停止，零后台消耗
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
