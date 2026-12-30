// 聚合重导出核心模块，保持对外导入接口兼容
export {
  DEFAULT_PLUGIN_DATA_PERSONA_PATH,
  DEFAULT_TEMPLATE_PERSONA_PATH,
  DEFAULT_TEMPLATE_PERSONA_PATH as DEFAULT_PERSONA_PATH,
  PROJECT_ROOT,
  ensurePersonaFile,
  resolvePersonaPaths,
} from "./persona.mjs";

export {
  MAX_CHARS_PER_MESSAGE,
  MAX_TURNS,
  buildDialogueContextBlock,
  cleanModelReplyText,
  cleanUserRequestText,
  extractAiClosingHook,
  extractLatestTurnExecutionSignals,
  extractRecentDialogueTurns,
  inspectTranscriptSummary,
  isExplicitUserStep,
  isFinalPlannerResponseStep,
  truncateSingleMessage,
  truncateTailHeavy,
} from "./transcript.mjs";

export {
  DEFAULT_BRAIN_DIR,
  callListConversationsRpc,
  getTranscriptPath,
  listTopLevelConversations,
} from "./conversations.mjs";

export {
  DEFAULT_LENGTH_MODE,
  DEFAULT_THINKING_LEVEL,
  GEMINI_MODEL,
  LENGTH_MODE_OPTIONS,
  MODEL_OPTIONS,
  THINKING_LEVEL_OPTIONS,
  normalizeCandidates,
  normalizeLengthMode,
  predictNextSentences,
  redactSecrets,
  resolveEffectiveThinkingLevel,
  resolveGeminiApiKey,
  resolveOutboundProxyUrl,
} from "./gemini.mjs";

export {
  DEFAULT_STYLE_MEMORY_PATH,
  MAX_MEMORY_ENTRIES,
  classifyOutcomeAgainstCandidates,
  computeMemoryStats,
  computeTextSimilarity,
  getStyleMemoryMtimeMs,
  loadStyleMemory,
  recordStyleMemory,
  resolveMemoryPath,
  retrieveRelevantMemory,
} from "./memory.mjs";

export {
  DEFAULT_QUICK_PHRASES,
  DEFAULT_UI_PREFS_PATH,
  loadUiPrefs,
  normalizeQuickPhrases,
  resolvePrefsPath,
  saveUiPrefs,
} from "./prefs.mjs";
