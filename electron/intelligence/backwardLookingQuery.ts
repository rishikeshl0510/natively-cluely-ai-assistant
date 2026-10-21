// electron/intelligence/backwardLookingQuery.ts
//
// Extracted from the now-removed ContextRouter.ts (2026-10): that module was a
// shadow-only decision harness with zero live behavior, but this one function
// was a genuinely live, independent gate for Hindsight long-term-memory recall
// (ipcHandlers.ts) — not tied to ContextRouter's profile-routing logic at all.

// Questions that look backward at prior meetings/conversations → long-term memory
// territory (Hindsight + MeetingMemory + GlobalSearch when they exist).
// Tightened 2026-06-14: bare tokens (`earlier`/`before`/`history`/`recurring`) used to
// over-trigger recall on unrelated prose ("explain BFS before recursion", "browser
// history"). They now require a meeting/conversation/discussion anchor nearby, so only a
// genuinely backward-looking ASK fires the (gated, timeout-bounded) Hindsight recall.
const RECALL_RE = /\b(last (time|meeting|call|session)|previous (meeting|call|session|conversation|time)|(earlier|before)\s+(meeting|call|session|conversation|we (?:discuss|talk|spoke|met|covered))|past (meetings?|calls?|sessions?|conversations?)|recurring (topic|theme|issue|question|pattern)|we (discuss|discussed|talked|spoke) (about|on)|did (we|they|i) (discuss|talk|cover|say|mention)|summari[sz]e (all|our|the|my)( (previous|past|recent|prior|last))? (meetings?|calls?|sessions?|conversations?)|what did .* (say|ask|mention) (about|last|before|earlier)|came up (in|before|earlier|previously)|prior (call|meeting|interview|session|conversation))\b/i;

/**
 * Is this question backward-looking — i.e. asking about PRIOR meetings/conversations
 * ("what did we discuss last time", "did we cover X before", "previous call")? Used to
 * gate long-term-memory (Hindsight) recall so it ONLY fires for genuinely backward asks
 * and adds zero latency to normal/coding/identity questions. Never throws.
 */
export function isBackwardLookingQuery(query: string): boolean {
  try {
    RECALL_RE.lastIndex = 0;
    return typeof query === 'string' && RECALL_RE.test(query);
  } catch {
    return false;
  }
}
