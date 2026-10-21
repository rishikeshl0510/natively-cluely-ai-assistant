// electron/llm/whatToAnswerRequestSnapshot.ts
//
// Audit findings #3 (full) + #9 (full): a single request-scoped, immutable
// snapshot minted ONCE at the start of IntelligenceEngine.runWhatShouldISay and
// threaded through the pipeline stages that would otherwise re-read live,
// mutable state at different points across `await` boundaries.
//
// WHY (finding #3 — live token supersession id):
//   The snapshot carries the request's `generationId`, which is stamped onto the
//   `suggested_answer_token` → `intelligence-token-batch` payload so the renderer
//   can drop batches belonging to a superseded live answer (engine-side
//   supersession already blocks most emits; this is renderer-side defense-in-depth
//   for the already-queued-batch window).
//
// WHY (finding #9 — joinable telemetry):
//   The snapshot carries the `requestId` (shared with the PiLatencyTrace) plus
//   sessionId / meetingId / surface so the engine's IntelligenceTrace can
//   be correlated with the latency trace and joined across IPC → engine →
//   provider. IDS / MARKERS ONLY — never raw transcript / prompt / profile /
//   question content.
//
// This module is intentionally a tiny plain data carrier (NOT a framework / god
// object). It is pure and dependency-light so it can be unit-tested directly.

/**
 * An immutable, request-scoped snapshot of the mutable state runWhatShouldISay
 * reads more than once. Built ONCE at t0; never mutated. Optional everywhere it
 * is consumed so existing callers/tests that don't supply it fall back to the
 * current live reads (backward compatible).
 */
export interface WhatToAnswerRequestSnapshot {
  /** Correlation id shared with the PiLatencyTrace so the engine IntelligenceTrace,
   *  the latency trace, and downstream provider logs can be joined (#9). */
  readonly requestId: string;
  /** Session id (per-meeting) marker for telemetry correlation (#9). */
  readonly sessionId?: string;
  /** Stable meeting marker for telemetry correlation (#9). Ids only. */
  readonly meetingId?: string;
  /** The surface that originated this request — always 'what_to_answer' for the
   *  live path (vs. 'manual' for the chat handler). */
  readonly surface: 'what_to_answer';
  /** The generation id for this request. Stamped onto every emitted live token so
   *  the renderer can reject tokens from a superseded answer (#3). */
  readonly generationId: number;
  /** CONTEXT INTELLIGENCE V3 (Phase 6): when present, this composed prompt DRIVES
   *  the provider call verbatim — system and user both — and the legacy
   *  assembly's output strings are not sent. Populated only when the V3 flag is
   *  on and the bridge produced a decision; absent → legacy assembly, byte-for-
   *  byte unchanged. Carried on the snapshot rather than a new parameter so the
   *  13-argument generateStream signature does not grow again, and so the prompt
   *  is FROZEN with the rest of the t0 decision. */
  readonly v3Prompt?: {
    readonly system: string;
    readonly user: string;
    /**
     * The evidence block this prompt was composed from — what the model was
     * actually given, as opposed to what a later retrieval happens to return.
     *
     * Added 2026-08-28 for the post-stream doc-grounded validator, which used
     * to re-retrieve through the LEGACY path and judge a V3-grounded answer
     * against a different evidence set, overwriting a correct answer with the
     * canonical refusal when the two disagreed. Empty string means the turn
     * genuinely had no evidence.
     */
    readonly evidenceBlock?: string;
  };
  /** Context OS (H1): when present AND `contextOsEvidencePackEnabled`, the typed
   *  EvidencePack GOVERNS the WTA factual prompt — the raw context block is replaced
   *  by the rendered contract + evidence pack and the candidate_profile factual
   *  block is suppressed. Opaque (`unknown`) to avoid a cross-module type cycle;
   *  WhatToAnswerLLM narrows it at the use site. Absent → legacy assembly. */
  readonly contextOsGeneration?: unknown;
}

export interface BuildSnapshotInput {
  requestId: string;
  generationId: number;
  sessionId?: string;
  meetingId?: string;
}

/** Build the immutable request snapshot. Never throws. */
export function buildWhatToAnswerRequestSnapshot(
  input: BuildSnapshotInput,
): WhatToAnswerRequestSnapshot {
  return Object.freeze({
    requestId: input.requestId,
    sessionId: input.sessionId,
    meetingId: input.meetingId,
    surface: 'what_to_answer' as const,
    generationId: input.generationId,
  });
}

/**
 * Renderer-side / main-side reducer for live-answer token supersession (#3).
 * Mirrors chatStreamGuard's "newest wins" policy but for the live
 * `suggested_answer` token-batch path, which is keyed only on intent.
 *
 *   - no incoming id            → accept, active id unchanged (backward compatible)
 *   - no active id yet          → accept, adopt incoming id
 *   - incoming id === active id  → accept, active id unchanged
 *   - incoming id  >  active id  → accept, adopt incoming id (newer answer took over)
 *   - incoming id  <  active id  → DROP (stale superseded answer still trickling)
 */
export function resolveLiveAnswerBatch(
  activeId: number | null | undefined,
  incomingId: number | null | undefined,
): { accept: boolean; activeId: number | null } {
  const cur = typeof activeId === 'number' ? activeId : null;
  if (typeof incomingId !== 'number') {
    return { accept: true, activeId: cur };
  }
  if (cur === null) {
    return { accept: true, activeId: incomingId };
  }
  if (incomingId === cur) {
    return { accept: true, activeId: cur };
  }
  if (incomingId > cur) {
    return { accept: true, activeId: incomingId };
  }
  return { accept: false, activeId: cur };
}
