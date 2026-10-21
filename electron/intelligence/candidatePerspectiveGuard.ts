// electron/intelligence/candidatePerspectiveGuard.ts
//
// Extracted from the now-removed ProfileTreeService.ts (2026-10, Profile
// Intelligence removal): that module's instance-based résumé-tree JIT
// building (getIdentity/getProjects/getExperience/...) had zero live callers,
// but this one static method was a genuinely live, independent guard —
// deciding whether a question must be answered in the candidate's own voice
// (so an "I am Natively / an AI assistant" answer would be a leak) — used by
// ipcHandlers.ts regardless of the Profile Tree feature's fate.

import { isAssistantIdentityQuestion } from '../llm/manualProfileIntelligence';

/** Modes whose answers are spoken in the CANDIDATE/user voice (first person). In
 *  these modes a candidate question must never be answered as the assistant. */
const CANDIDATE_VOICE_MODES = new Set([
  'technical-interview', 'looking-for-work', 'general', 'recruiting',
]);

export interface CandidatePerspectiveVerdict {
  /** True when the answer to this query must speak AS the candidate/user. */
  expectCandidateVoice: boolean;
  /** True when an "I am Natively / an AI assistant" answer is a LEAK here. */
  assistantIdentityWouldLeak: boolean;
  /** True when the query legitimately asks about the app/assistant itself. */
  isAppIdentityQuestion: boolean;
  reason: string;
}

export function getCandidatePerspectiveGuard(mode: string | undefined, query: string): CandidatePerspectiveVerdict {
  const isAppIdentityQuestion = (() => {
    try { return isAssistantIdentityQuestion(query); } catch { return false; }
  })();
  const modeId = (mode || '').trim();
  // A candidate-voice mode, OR an unknown/empty mode where the question itself is a
  // candidate-identity ask (interview-prep default), expects candidate voice.
  const candidateMode = CANDIDATE_VOICE_MODES.has(modeId) || modeId === '';
  const expectCandidateVoice = candidateMode && !isAppIdentityQuestion;
  return {
    expectCandidateVoice,
    assistantIdentityWouldLeak: expectCandidateVoice,
    isAppIdentityQuestion,
    reason: isAppIdentityQuestion
      ? 'app_identity_question_exempt'
      : expectCandidateVoice
        ? `candidate_voice_mode:${modeId || 'default'}`
        : `non_candidate_mode:${modeId || 'unknown'}`,
  };
}
