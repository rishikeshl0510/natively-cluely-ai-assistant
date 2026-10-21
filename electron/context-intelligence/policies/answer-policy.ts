// electron/context-intelligence/policies/answer-policy.ts
//
// THE turn policy: which sources a turn may draw on, how grounding falls back,
// and the budgets the retrieval plan / packer / composer read.
//
// HISTORY
// This used to be resolved per turn from a nine-entry mode registry
// (mode-policy-registry.ts) keyed by the active ModesManager mode, plus a
// per-mode "Answer policy" user choice persisted to
// context-intelligence-answer-policy.json. The user-facing Modes system was
// removed (2026-10): the app always ran the `general` entry in practice, so
// that entry is now the one policy, inlined below, and the per-mode choice
// (which had no UI left to set it) is gone with it.

import type { SourceType, GroundingPolicy } from '../contracts/types';

export interface CapabilityPolicy {
  explainSourceContent: boolean;
  summarize: boolean;
  compareSources: boolean;
  directEvidenceInference: boolean;
  calculateFromEvidence: boolean;
  generatePseudocode: boolean;
  generateCode: boolean;
  critique: boolean;
  brainstorm: boolean;
  suggestImprovements: boolean;
  makeRecommendations: boolean;
  useGeneralTechnicalKnowledge: boolean;
  useGeneralIndustryKnowledge: boolean;
  hypotheticalExamples: boolean;
  unsupportedPersonalClaims: 'REFUSE' | 'DISCLOSE_GAP';
  externalSuggestionDisclosure: 'NONE' | 'WHEN_SOURCE_SPECIFIC' | 'ALWAYS';
}

export interface TurnPolicy {
  /** Bumped on any behavioural change; recorded in every AnswerTrace so a
   *  regression can be attributed to a policy revision. */
  version: string;

  allowedSourceTypes: SourceType[];
  sourcePriorities: Partial<Record<SourceType, number>>;

  /**
   * Which Profile Intelligence pools a turn hydrates without explicit
   * attachments (the user's active résumé / target JD / verified facts).
   * Empty = no profile hydration, which is what the `general` policy always
   * declared. Subset of allowedSourceTypes by contract.
   */
  profileSources: SourceType[];

  groundingPolicy: GroundingPolicy;
  capabilityPolicy: CapabilityPolicy;

  /** Claim classes that always require private evidence. */
  personalClaimsRequireEvidence: boolean;
  documentClaimsRequireEvidence: boolean;
  meetingClaimsRequireEvidence: boolean;
  jobClaimsRequireJdEvidence: boolean;

  retrievalPolicy: {
    enabled: boolean;
    maximumAttempts: 2;
    maximumCandidates: number;
    maximumAcceptedEvidence: number;
  };

  /**
   * Auto Answer V3 ternary dispatch thresholds (V3 Amendment 4). On the
   * extractor-scale answerability verdict:
   *   >= autoThreshold (and user silent, engine idle) → fire automatically
   *   >= offerThreshold                               → offer
   *   otherwise                                       → silent
   */
  autoAnswer: {
    autoThreshold: number;
    offerThreshold: number;
    speculationThreshold: number;
  };

  /**
   * `conversationTokens` is ENFORCED (engine-bridge trims oldest-first to
   * fit). 2400 tokens is ~6-8 completed exchanges including a screenshot
   * description.
   */
  contextBudget: {
    evidenceTokens: number;
    conversationTokens: number;
    transcriptTokens: number;
    screenTokens: number;
  };

  citations: 'HIDDEN' | 'OPTIONAL' | 'VISIBLE';
}

const OPEN_CAPS: CapabilityPolicy = {
  explainSourceContent: true, summarize: true, compareSources: true,
  directEvidenceInference: true, calculateFromEvidence: true,
  generatePseudocode: true, generateCode: true,
  critique: true, brainstorm: true, suggestImprovements: true, makeRecommendations: true,
  useGeneralTechnicalKnowledge: true, useGeneralIndustryKnowledge: true,
  hypotheticalExamples: true,
  unsupportedPersonalClaims: 'DISCLOSE_GAP',
  externalSuggestionDisclosure: 'WHEN_SOURCE_SPECIFIC',
};

/** The single turn policy (formerly the `general` mode entry, values unchanged). */
export const TURN_POLICY: Readonly<TurnPolicy> = Object.freeze({
  version: '1.0.0',
  allowedSourceTypes: ['REFERENCE_FILE', 'MEETING_TRANSCRIPT', 'CONVERSATION_STATE', 'SCREEN_CONTEXT'],
  sourcePriorities: { REFERENCE_FILE: 1, MEETING_TRANSCRIPT: 2 },
  profileSources: [],
  groundingPolicy: 'OPEN_KNOWLEDGE',
  capabilityPolicy: OPEN_CAPS,
  personalClaimsRequireEvidence: true,
  documentClaimsRequireEvidence: true,
  meetingClaimsRequireEvidence: true,
  jobClaimsRequireJdEvidence: true,
  retrievalPolicy: { enabled: true, maximumAttempts: 2, maximumCandidates: 20, maximumAcceptedEvidence: 6 },
  autoAnswer: { autoThreshold: 0.94, offerThreshold: 0.75, speculationThreshold: 0.88 },
  contextBudget: { evidenceTokens: 1500, conversationTokens: 2400, transcriptTokens: 800, screenTokens: 400 },
  citations: 'HIDDEN',
}) as Readonly<TurnPolicy>;

/** Auto Answer V3 dispatch thresholds. Returned as a fresh copy. */
export function resolveAutoAnswerThresholds(): {
  autoThreshold: number; offerThreshold: number; speculationThreshold: number;
} {
  return { ...TURN_POLICY.autoAnswer };
}

/** Is this source type authorized at all? Distinct from whether it is
 *  AUTHORITATIVE for a given claim (see source-authority-policy). */
export function policyAllowsSource(policy: Readonly<TurnPolicy>, source: SourceType): boolean {
  return policy.allowedSourceTypes.includes(source);
}

/** Policies authorize sources; they do not force them into every answer. */
export function generalKnowledgeAllowed(policy: Readonly<TurnPolicy>): boolean {
  if (policy.groundingPolicy === 'STRICT_SOURCE_ONLY') return false;
  return policy.capabilityPolicy.useGeneralTechnicalKnowledge;
}

/**
 * Terms that must never appear in user-facing grounding UI.
 *
 * §6: "Do not expose internal retrieval architecture."
 */
export const FORBIDDEN_UI_TERMS = [
  'retriev', 'embedding', 'vector', 'rag', 'chunk', 'bm25', 'rerank',
  'knowledge source', 'profile intelligence', 'okf', 'index',
] as const;
