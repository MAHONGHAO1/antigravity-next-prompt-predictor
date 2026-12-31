// 聚合重导出核心模块，保持对外导入接口兼容
export {
  DEFAULT_PLUGIN_DATA_PERSONA_PATH,
  DEFAULT_TEMPLATE_PERSONA_PATH,
  DEFAULT_TEMPLATE_PERSONA_PATH as DEFAULT_PERSONA_PATH,
  DISTILL_SECTION_HEADER,
  PROJECT_ROOT,
  appendPersonaRules,
  ensurePersonaFile,
  filterNovelPersonaRules,
  isPathInsideDir,
  resolveDataDirEnv,
  resolvePersonaPaths,
} from "./persona.mjs";

export {
  createModelHealthTracker,
  defaultModelHealth,
} from "./model-health.mjs";

export {
  DOMAIN_DEFINITIONS,
  buildDomainOverlayBlock,
  buildLocalOpenLoopRadar,
  detectDialogueDomains,
  formatDomainLabels,
  formatWorkspaceGitLine,
  inspectWorkspaceGitState,
  mergeOpenLoopRadar,
} from "./context-intel.mjs";

export {
  MAX_CHARS_PER_MESSAGE,
  MAX_TURNS,
  buildDialogueContextBlock,
  cleanModelReplyText,
  cleanUserRequestText,
  extractAiClosingHook,
  extractLatestTurnExecutionSignals,
  extractRecentDialogueTurns,
  inspectLatestTurnRadarInputs,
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
  FAST_TRACK_MODEL,
  GEMINI_MODEL,
  LENGTH_MODE_OPTIONS,
  MODEL_OPTIONS,
  STEER_ACTIONS,
  THINKING_LEVEL_OPTIONS,
  distillPersonaSuggestions,
  normalizeCandidates,
  normalizeLengthMode,
  predictNextSentences,
  redactSecrets,
  resolveEffectiveThinkingLevel,
  resolveGeminiApiKey,
  resolveOutboundProxyUrl,
  steerPromptText,
  supportsDualTrack,
} from "./gemini.mjs";

export {
  DEFAULT_STYLE_MEMORY_PATH,
  MAX_MEMORY_ENTRIES,
  MAX_PINNED_ENTRIES,
  classifyOutcomeAgainstCandidates,
  computeMemoryStats,
  computeTextSimilarity,
  deleteStyleMemory,
  getStyleMemoryMtimeMs,
  listStyleMemoryEntries,
  loadStyleMemory,
  recordStyleMemory,
  resolveMemoryPath,
  retrieveRelevantMemory,
  selectDistillationSamples,
  togglePinStyleMemory,
} from "./memory.mjs";

export {
  DEFAULT_QUICK_PHRASES,
  DEFAULT_UI_PREFS_PATH,
  loadUiPrefs,
  normalizeQuickPhrases,
  resolvePrefsPath,
  saveUiPrefs,
} from "./prefs.mjs";
