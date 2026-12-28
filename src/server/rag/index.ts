export { retrieveKnowledge } from "@/server/rag/retrieve";
export { hybridSearch, vectorSearch, lexicalSearch, buildOrTsQuery, type SearchFilters, type SearchMode } from "@/server/rag/search";
export { LLMReranker, HeuristicReranker, getReranker, setReranker } from "@/server/rag/reranker";
export { chunkDocument } from "@/server/rag/chunker";
export { structureText } from "@/server/rag/structure";
export { parseBuffer, formatFromName } from "@/server/rag/parsers";
export { syncManifest, loadManifest, manifestPath, repairMissingFiles, type ManifestEntry } from "@/server/rag/manifest";
export { ingestSource, ingestUpload, registerLocalFile, registerUrl, attachUploadToSource, enqueueIngest, processIngestionQueue, claimQueuedJobs, recoverInterruptedJobs, type IngestResult } from "@/server/rag/ingest";
export {
  listKnowledgeSources, getKnowledgeSource, deleteKnowledgeSource, reindexSource, getChunkPassage, toSearchHit, knowledgeStats, validateIndex,
  clearKnowledgeVectors, rebuildKnowledgeEmbeddings, rebuildAll, ingestAll,
  updateKnowledgeSource, softDeleteSource, restoreSource, purgeSoftDeleted, bulkSourceAction, replaceSourceFile, searchWithinSource, reindexVectors,
  contextualEstimate, enableContextual, errorHint, type SourcePatch, type BulkAction, type ListFilters,
} from "@/server/rag/sources";
export { watcherStatus, watcherDetails, watcherTick, scanNow, setWatcherPaused, startWatcher, stopWatcher, FileTracker, fileSig, type WatcherStatus, type WatcherDetails, type WatcherEvent, type FileStat } from "@/server/rag/watcher";
export { rewriteFollowUp, needsRewrite } from "@/server/rag/rewrite";
export { estimateContextualCost, generateContextPrefixes, type CostEstimate } from "@/server/rag/contextual";
export { assertPublicUrl, isBlockedIp } from "@/server/rag/ssrf";
export { stripInvisible, stripHiddenHtml, stripHiddenMarkdown, decodeText, looksLikeInjection, normKey, freeDiskMb } from "@/server/rag/hygiene";
export { fusionConfig } from "@/server/rag/search";
export { markEditionDuplicates, stableChunkId, assignChunkIds } from "@/server/rag/ingest";
export type { Reranker, RerankCandidate, RerankResult, RetrieveKnowledgeInput, RetrieveKnowledgeResult, RawHit } from "@/server/rag/types";
export { scanFolder, startFolderScan, getFolderScan, latestFolderScan, listDropFiles, defaultDropDir, hashFile, SUPPORTED_EXTENSIONS, type ScanOptions, type ScanReport, type ScanProgress, type FileOutcome, type FolderScanJob } from "@/server/rag/folder";
export { buildChecklist, writeChecklistFiles, type ChecklistRow, type ChecklistSummary } from "@/server/rag/checklist";
export { matchFile, normaliseStem, fuzzyScore, type MatchResult } from "@/server/rag/match";
export { IngestError, errorCodeOf, type IngestErrorCode } from "@/server/rag/errors";
