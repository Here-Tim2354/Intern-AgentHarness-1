export {
  buildRuleBasedSummary,
  COMPACTION_LOOP_NAME,
  COMPACTION_SUMMARY_MARKER,
  estimateMessageChars,
  extractExistingSummary,
  type MessageTurnSplit,
  runCompactionLoop,
  splitMessagesByTurnBoundary,
} from './compaction.js';
export {
  CORE_LOOP_NAME,
  type CoreLoopParams,
  createInitialMessages,
  runCoreLoop,
} from './core-loop.js';
export {
  MEMORY_DREAM_LOOP_NAME,
  runMemoryDreamLoop,
  runRuleBasedMemoryDeduplication,
} from './memory-dream.js';
export {
  COMPACTION_SYSTEM_PROMPT,
  DEFAULT_SYSTEM_PROMPT,
  MEMORY_DREAM_SYSTEM_PROMPT,
} from './prompts.js';
