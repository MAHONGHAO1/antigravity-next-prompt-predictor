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
  extractRecentDialogueTurns,
  inspectTranscriptSummary,
  isExplicitUserStep,
  isFinalPlannerResponseStep,
  truncateSingleMessage,
} from "./transcript.mjs";

export {
  DEFAULT_BRAIN_DIR,
  callListConversationsRpc,
  getTranscriptPath,
  listTopLevelConversations,
} from "./conversations.mjs";

export {
  GEMINI_MODEL,
  normalizeCandidates,
  predictNextSentences,
  redactSecrets,
  resolveGeminiApiKey,
  resolveOutboundProxyUrl,
} from "./gemini.mjs";
