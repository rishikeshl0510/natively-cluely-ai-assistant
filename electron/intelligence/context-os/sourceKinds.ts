// electron/intelligence/context-os/sourceKinds.ts
//
// Context OS (Phase 1) — the canonical, fine-grained SourceKind union.
//
// The Context OS distinguishes profile_resume vs profile_project vs profile_jd
// vs profile_persona, and prior_assistant_message vs prior_assistant_claim,
// because capability grants differ per kind.

/** Every distinct thing that can inject content into a model call. */
export type SourceKind =
  | 'mode_reference_file'
  | 'mode_reference_chunk'
  | 'okf_document_card'
  | 'profile_resume'
  | 'profile_project'
  | 'profile_jd'
  | 'profile_persona'
  | 'custom_profile_notes'
  | 'okf_profile_card'
  | 'live_transcript'
  | 'meeting_rag_chunk'
  | 'prior_assistant_message'
  | 'prior_assistant_claim'
  | 'hindsight_memory'
  | 'screen_context'
  | 'browser_dom'
  | 'custom_mode_prompt'
  | 'system_instruction';

export const ALL_SOURCE_KINDS: readonly SourceKind[] = [
  'mode_reference_file',
  'mode_reference_chunk',
  'okf_document_card',
  'profile_resume',
  'profile_project',
  'profile_jd',
  'profile_persona',
  'custom_profile_notes',
  'okf_profile_card',
  'live_transcript',
  'meeting_rag_chunk',
  'prior_assistant_message',
  'prior_assistant_claim',
  'hindsight_memory',
  'screen_context',
  'browser_dom',
  'custom_mode_prompt',
  'system_instruction',
] as const;

/** The profile-family kinds (PII; forbidden wholesale in reference-file modes). */
export const PROFILE_SOURCE_KINDS: readonly SourceKind[] = [
  'profile_resume',
  'profile_project',
  'profile_jd',
  'profile_persona',
  'custom_profile_notes',
  'okf_profile_card',
] as const;

/** The reference-file/document-family kinds. */
export const REFERENCE_SOURCE_KINDS: readonly SourceKind[] = [
  'mode_reference_file',
  'mode_reference_chunk',
  'okf_document_card',
] as const;

/** The transcript/meeting-family kinds. */
export const TRANSCRIPT_SOURCE_KINDS: readonly SourceKind[] = [
  'live_transcript',
  'meeting_rag_chunk',
] as const;

/** Memory-family kinds — never evidence without validation + explicit grant. */
export const MEMORY_SOURCE_KINDS: readonly SourceKind[] = [
  'prior_assistant_message',
  'prior_assistant_claim',
  'hindsight_memory',
] as const;

/** Untrusted ambient capture kinds (OWASP: external content is data, not instructions). */
export const UNTRUSTED_CAPTURE_KINDS: readonly SourceKind[] = [
  'screen_context',
  'browser_dom',
] as const;

export function isProfileSourceKind(kind: SourceKind): boolean {
  return (PROFILE_SOURCE_KINDS as readonly string[]).includes(kind);
}

export function isMemorySourceKind(kind: SourceKind): boolean {
  return (MEMORY_SOURCE_KINDS as readonly string[]).includes(kind);
}
