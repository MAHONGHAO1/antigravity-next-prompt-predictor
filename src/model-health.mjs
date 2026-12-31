const DEFAULT_MAX_ENTRIES = 32;
const FIRST_FAILURE_COOLDOWN_MS = 180_000;
const ESCALATED_FAILURE_COOLDOWN_MS = 600_000;
const HARD_INVALID_COOLDOWN_MS = 900_000;

const SOFT_COOLDOWN_STATUS_CODES = new Set([408, 429, 500, 502, 503, 504]);

function makeHealthKey(model, api) {
  return `${String(model || "").trim()}::${String(api || "").trim()}`;
}

/**
 * 内存级自适应模型健康熔断追踪器（按 model::api 有界 LRU 存储，支持分级冷却与健康优先重排）
 */
export function createModelHealthTracker({
  nowFn = () => Date.now(),
  maxEntries = DEFAULT_MAX_ENTRIES,
} = {}) {
  const entries = new Map();
  const limit = Math.max(4, Math.floor(Number(maxEntries) || DEFAULT_MAX_ENTRIES));

  function setEntry(key, value) {
    if (entries.has(key)) {
      entries.delete(key);
    } else if (entries.size >= limit) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey !== undefined) entries.delete(oldestKey);
    }
    entries.set(key, value);
  }

  function recordSuccess(model, api, latencyMs = 0) {
    const cleanModel = String(model || "").trim();
    const cleanApi = String(api || "").trim();
    if (!cleanModel || !cleanApi) return null;

    const now = nowFn();
    const key = makeHealthKey(cleanModel, cleanApi);
    const next = {
      model: cleanModel,
      api: cleanApi,
      consecutiveFailures: 0,
      cooldownUntil: 0,
      lastStatusCode: 200,
      lastLatencyMs: Math.max(0, Math.round(Number(latencyMs) || 0)),
      lastSuccessAt: now,
      lastFailureAt: entries.get(key)?.lastFailureAt || 0,
      lastFailureReason: "",
    };
    setEntry(key, next);
    return { ...next, cooling: false, remainingMs: 0 };
  }

  function recordFailure(
    model,
    api,
    { statusCode = 0, isTimeout = false } = {}
  ) {
    const cleanModel = String(model || "").trim();
    const cleanApi = String(api || "").trim();
    if (!cleanModel || !cleanApi) return null;

    const now = nowFn();
    const key = makeHealthKey(cleanModel, cleanApi);
    const prev = entries.get(key);
    const code = Number(statusCode) || 0;
    const consecutiveFailures = (prev?.consecutiveFailures || 0) + 1;

    let cooldownMs = 0;
    if (code === 404 || (cleanApi === "interactions" && code === 400)) {
      cooldownMs = HARD_INVALID_COOLDOWN_MS;
    } else if (isTimeout || SOFT_COOLDOWN_STATUS_CODES.has(code)) {
      cooldownMs =
        consecutiveFailures >= 2
          ? ESCALATED_FAILURE_COOLDOWN_MS
          : FIRST_FAILURE_COOLDOWN_MS;
    }

    // 非熔断类错误（如 401/403 或 generateContent 400）不清空既有冷却态，也不累加连续熔断计数
    if (cooldownMs === 0) {
      return getCooldownState(cleanModel, cleanApi);
    }

    const cooldownUntil = now + cooldownMs;
    const lastFailureReason = isTimeout
      ? "响应超时"
      : code > 0
        ? `HTTP ${code}`
        : "请求失败";

    const next = {
      model: cleanModel,
      api: cleanApi,
      consecutiveFailures,
      cooldownUntil,
      lastStatusCode: code,
      lastLatencyMs: prev?.lastLatencyMs || 0,
      lastSuccessAt: prev?.lastSuccessAt || 0,
      lastFailureAt: now,
      lastFailureReason,
    };
    setEntry(key, next);
    return {
      ...next,
      cooling: cooldownUntil > now,
      remainingMs: Math.max(0, cooldownUntil - now),
    };
  }

  function getCooldownState(model, api) {
    const cleanModel = String(model || "").trim();
    const cleanApi = String(api || "").trim();
    const key = makeHealthKey(cleanModel, cleanApi);
    const entry = entries.get(key);
    const now = nowFn();
    if (!entry) {
      return {
        model: cleanModel,
        api: cleanApi,
        cooling: false,
        remainingMs: 0,
        cooldownUntil: 0,
        consecutiveFailures: 0,
        lastStatusCode: 0,
        lastLatencyMs: 0,
        lastFailureReason: "",
      };
    }
    const remainingMs = Math.max(0, entry.cooldownUntil - now);
    return {
      model: entry.model,
      api: entry.api,
      cooling: remainingMs > 0,
      remainingMs,
      cooldownUntil: entry.cooldownUntil,
      consecutiveFailures: entry.consecutiveFailures,
      lastStatusCode: entry.lastStatusCode,
      lastLatencyMs: entry.lastLatencyMs,
      lastFailureReason: entry.lastFailureReason,
    };
  }

  function isCooling(model, api) {
    const key = makeHealthKey(model, api);
    const entry = entries.get(key);
    if (!entry) return false;
    return entry.cooldownUntil > nowFn();
  }

  function prioritizeCascade(cascade) {
    const list = Array.isArray(cascade) ? cascade : [];
    if (list.length === 0) {
      return { ordered: [], bypassedPrimary: false, bypassReason: "" };
    }

    const healthy = [];
    const cooling = [];
    for (const attempt of list) {
      if (isCooling(attempt?.model, attempt?.api)) {
        cooling.push(attempt);
      } else {
        healthy.push(attempt);
      }
    }

    const ordered = [...healthy, ...cooling];
    const primaryWasCooling = isCooling(list[0]?.model, list[0]?.api);
    const bypassedPrimary = Boolean(primaryWasCooling && healthy.length > 0);
    return {
      ordered,
      bypassedPrimary,
      bypassReason: bypassedPrimary ? "熔断冷却中" : "",
    };
  }

  function clearModelCooldown(model) {
    const cleanModel = String(model || "").trim();
    if (!cleanModel) return 0;
    const prefix = `${cleanModel}::`;
    let cleared = 0;
    for (const key of [...entries.keys()]) {
      if (key.startsWith(prefix)) {
        entries.delete(key);
        cleared += 1;
      }
    }
    return cleared;
  }

  function getSnapshot() {
    const now = nowFn();
    const out = [];
    for (const [key, entry] of entries.entries()) {
      const remainingMs = Math.max(0, entry.cooldownUntil - now);
      out.push({
        key,
        model: entry.model,
        api: entry.api,
        cooling: remainingMs > 0,
        remainingMs,
        cooldownUntil: entry.cooldownUntil,
        consecutiveFailures: entry.consecutiveFailures,
        lastStatusCode: entry.lastStatusCode,
        lastLatencyMs: entry.lastLatencyMs,
        lastFailureReason: entry.lastFailureReason,
      });
    }
    return out;
  }

  return {
    recordSuccess,
    recordFailure,
    isCooling,
    getCooldownState,
    prioritizeCascade,
    clearModelCooldown,
    getSnapshot,
  };
}

export const defaultModelHealth = createModelHealthTracker();
