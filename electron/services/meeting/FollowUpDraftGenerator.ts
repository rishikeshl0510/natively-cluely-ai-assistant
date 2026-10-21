// FollowUpDraftGenerator.ts (Phase 8)
// Produces a short, human, copy-paste-ready follow-up draft from the FINAL note content
// only (overview + decisions + action items + open questions). It NEVER reads raw
// transcript and NEVER invents promises beyond what the note already contains.
//
// LLM-based via generateStructured (one small JSON call), with a deterministic fallback
// that is used when the LLM is unavailable, scope-denied, or returns nothing usable.

import type { LLMHelper } from '../../LLMHelper';
import type { ActionItem, DecisionItem, FollowUpDraft, FollowUpDraftType, FollowUpTone, MeetingSummaryV3, QuestionItem } from './MeetingSummaryV3';
import { buildFollowUpBody, INCLUDE_NEXT_STEPS } from './MeetingSummaryReducer';
import { generateStructured, NOTE_CALL_TIMEOUT_MS } from './generateStructured';

// ── Mail voice ─────────────────────────────────────────────────────────────────
// The draft type (email / project_update / …) controls the SHAPE. This controls the
// VOICE: who it's addressed to, how it opens and signs off, and its register.
interface MailProfile {
  recipient: string;      // who the message is addressed to (steers salutation + framing)
  salutation: string;     // how it opens
  closing: string;        // how it signs off
  register: string;       // voice / relationship
  structure: string;      // what the body should cover, in order
  followUp: string;       // what "following up" actually MEANS — the point of the message
  // Next-steps-free variants of the two fields above, used while INCLUDE_NEXT_STEPS
  // is false (see MeetingSummaryReducer.ts). Kept as separate strings rather than
  // patched at runtime so restoring the block is a one-line flag flip, and so the
  // prompt never carries a "list the next steps" instruction and a "do not list the
  // next steps" rule at the same time.
  structureNoNextSteps: string;
  followUpNoNextSteps: string;
  defaultTone: FollowUpTone;
}

// The colleague-recap voice (formerly the built-in General mode's profile).
const MAIL_PROFILE: MailProfile = {
  recipient: 'the other meeting participants (colleagues)',
  salutation: 'Open with "Hi team," (or "Hi all,").',
  closing: 'Sign off with "Best," on its own line.',
  register: 'Collegial and clear — a peer recapping for peers.',
  structure: 'One-line thanks → what was aligned/decided → concrete next steps with owners and dates → the single most important open question, if any.',
  followUp: 'Confirm the shared understanding and move the work forward: restate what was decided, name who owns each next step and by when, and flag the one open question that most needs an answer.',
  structureNoNextSteps: 'One-line thanks → what was aligned/decided → the single most important open question, if any.',
  followUpNoNextSteps: 'Confirm the shared understanding: restate what was decided so everyone leaves with the same picture, and flag the one open question that most needs an answer.',
  defaultTone: 'professional',
};

// Every type produces a plain-text EMAIL-shaped message — a salutation, prose body,
// and a sign-off. `interview_feedback` and `study_notes` used to describe formatted,
// labelled-section reports; they now describe the same kind of letter as every other
// type, just with a type-appropriate voice (an objective debrief, a self-directed recap).
const TYPE_GUIDANCE: Record<FollowUpDraftType, string> = {
  email: 'Write a short professional follow-up email (3-6 sentences). Open with a one-line thanks, state what was aligned/decided, then the concrete next steps with owners and dates if known, and end with the single most important open question if any.',
  slack: 'Write a concise Slack-style update as plain sentences (no greeting needed). Lead with the outcome, then next steps.',
  project_update: 'Write a short project update: what changed since last sync, decisions, owners + next steps, and any blocker. Keep it skimmable.',
  crm_note: 'Write a concise CRM note: account context, pain/need, buying signal, objection, and next step. Factual, no fluff.',
  study_notes: 'Write a short study-recap email or note (3-5 sentences): a brief opening line, then plain prose covering the core concepts to remember and the questions to review before the exam. Woven into paragraphs, not labelled sections.',
  interview_feedback: 'Write a short interview debrief as a plain email to the hiring loop (3-6 sentences): a brief greeting, then prose covering the problem, the candidate\'s approach, the concrete correctness/complexity/communication signal observed, and a clear recommendation. Woven into paragraphs, not labelled sections. Do NOT invent a final hire/no-hire if it was not decided.',
};

// Next-steps-free counterparts to TYPE_GUIDANCE, used while INCLUDE_NEXT_STEPS is false.
const TYPE_GUIDANCE_NO_NEXT_STEPS: Record<FollowUpDraftType, string> = {
  email: 'Write a short professional follow-up email (3-5 sentences). Open with a one-line thanks, state what was aligned/decided, and end with the single most important open question if any.',
  slack: 'Write a concise Slack-style update as plain sentences (no greeting needed). Lead with the outcome and what was decided.',
  project_update: 'Write a short project update: what changed since last sync, decisions, and any blocker. Keep it skimmable.',
  crm_note: 'Write a concise CRM note: account context, pain/need, buying signal, and objection. Factual, no fluff.',
  study_notes: 'Write a short study-recap email or note (3-4 sentences): a brief opening line, then plain prose covering the core concepts to remember and the definitions/formulas worth memorizing. Woven into paragraphs, not labelled sections.',
  interview_feedback: 'Write a short interview debrief as a plain email to the hiring loop (3-5 sentences): a brief greeting, then prose covering the problem, the candidate\'s approach, and the concrete correctness/complexity/communication signal observed. Woven into paragraphs, not labelled sections. Do NOT invent a final hire/no-hire if it was not decided.',
};

const TONE_GUIDANCE: Record<FollowUpTone, string> = {
  professional: 'Tone: professional and neutral.',
  warm: 'Tone: warm and personable, still concise.',
  concise: 'Tone: maximally concise; cut every non-essential word.',
  friendly: 'Tone: friendly and approachable.',
};

export interface FollowUpGenerateParams {
  // Widened from the old 5-field Pick: the follow-up draft was starved of the very
  // content that says what the meeting was ABOUT. `sections` (the note sections) and
  // `risks` + `title` are the richest signal and are now fed in. Fields stay optional so callers/tests can pass a
  // partial summary.
  summary: Partial<Pick<MeetingSummaryV3,
    'title' | 'overview' | 'decisions' | 'actionItems' | 'openQuestions'
    | 'tldr' | 'whatChanged' | 'risks' | 'sections'>>;
  tone?: FollowUpTone;
  type?: FollowUpDraftType;
}

export class FollowUpDraftGenerator {
  constructor(private readonly llmHelper: LLMHelper) {}

  // Build the summary-safe inputs block (note content only, never raw transcript).
  // This is the model's entire understanding of the meeting, so it must be COMPLETE:
  // the headline, what the meeting was about (the note sections), what was
  // decided, what's outstanding, risks, and open questions. Starving this block is why
  // earlier drafts read generic.
  private buildInputs(summary: FollowUpGenerateParams['summary']): string {
    const parts: string[] = [];

    if (summary.title) parts.push(`Meeting: ${summary.title}`);

    // Headline / gist first — orients the model on what mattered.
    if (summary.tldr?.length) parts.push(`Key takeaways:\n${summary.tldr.map(s => `- ${s}`).join('\n')}`);
    if (summary.overview) parts.push(`Overview: ${summary.overview}`);

    // The note sections ARE "what the meeting was about" — none of this was reaching the
    // draft before.
    const sections = (summary.sections || [])
      .filter(s => s && s.title && Array.isArray(s.bullets) && s.bullets.length > 0)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    for (const s of sections) {
      const bullets = s.bullets
        .map(b => (b?.text || '').trim())
        .filter(Boolean)
        .map(t => `- ${t}`);
      if (bullets.length) parts.push(`${s.title}:\n${bullets.join('\n')}`);
    }

    if (summary.whatChanged?.length) parts.push(`What changed:\n${summary.whatChanged.map(s => `- ${s}`).join('\n')}`);
    if (summary.decisions?.length) parts.push(`Decisions:\n${summary.decisions.map(d => `- ${d.text}${d.owner ? ` (${d.owner})` : ''}`).join('\n')}`);
    // Action items are withheld while INCLUDE_NEXT_STEPS is false: leaving them in
    // context is what makes the model reproduce a next-steps list even when told not to.
    if (INCLUDE_NEXT_STEPS && summary.actionItems?.length) parts.push(`Action items:\n${summary.actionItems.map(a => `- ${a.owner ? `${a.owner}: ` : ''}${a.text}${a.deadline ? ` (by ${a.deadline})` : ''}${a.explicitness === 'inferred' ? ' [inferred]' : ''}`).join('\n')}`);
    if (summary.openQuestions?.length) parts.push(`Open questions:\n${summary.openQuestions.filter(q => q.status !== 'answered').map(q => `- ${q.text}`).join('\n')}`);
    if (summary.risks?.length) parts.push(`Risks / blockers:\n${summary.risks.map(r => `- ${r.text}${r.severity ? ` [${r.severity}]` : ''}`).join('\n')}`);

    return parts.join('\n\n');
  }

  async generate(params: FollowUpGenerateParams): Promise<FollowUpDraft> {
    const type: FollowUpDraftType = params.type || 'email';
    const profile = MAIL_PROFILE;
    // While INCLUDE_NEXT_STEPS is false the prompt is built from the next-steps-free
    // variants — removing the positive instruction is not enough on its own (a
    // follow-up email is conventionally expected to end in a next-steps list, so the
    // model regrows one), hence the explicit prohibition in STRICT RULES below and
    // the withheld "Action items" input block.
    const typeGuidance = INCLUDE_NEXT_STEPS ? TYPE_GUIDANCE[type] : TYPE_GUIDANCE_NO_NEXT_STEPS[type];
    const structure = INCLUDE_NEXT_STEPS ? profile.structure : profile.structureNoNextSteps;
    const followUpMeaning = INCLUDE_NEXT_STEPS ? profile.followUp : profile.followUpNoNextSteps;
    // Tone: explicit caller wins; otherwise the profile's default.
    const tone: FollowUpTone = params.tone || profile.defaultTone;
    const inputs = this.buildInputs(params.summary);
    // The next-steps rule is the ONLY part of STRICT RULES that legitimately differs
    // between the two INCLUDE_NEXT_STEPS branches. Every other rule — including the
    // plain-text and no-absence-statements rules below — is assembled OUTSIDE this
    // ternary so it can never be silently dropped from one branch (a prior version of
    // this file lost its entire STRICT RULES block that way).
    const nextStepsRule = INCLUDE_NEXT_STEPS
      ? '- If the notes genuinely contain no real outcomes or next steps, keep it short and honest rather than padding.'
      : '- Do NOT add a next-steps / action-items / to-do list, and do NOT add a "Next steps", "Owners & next steps" or "Action items" heading, bullet list, or closing "next steps are…" line. That block is deliberately omitted — the reader tracks those elsewhere. If one outstanding commitment is genuinely essential to the message, fold it into a sentence; never enumerate it as a labelled list.\n- If the notes genuinely contain no real outcomes, keep it short and honest rather than padding.';

    const decisions = params.summary.decisions || [];
    const actionItems = params.summary.actionItems || [];
    const deterministic = (): FollowUpDraft => ({
      type,
      ...(type === 'email' ? { subject: subjectFromContent(params.summary) } : {}),
      body: buildFollowUpBody(decisions, actionItems),
      tone,
      ...(actionItems.length ? { basedOnActionItemIds: actionItems.map(a => a.id).filter(Boolean) as string[] } : {}),
      ...(decisions.length ? { basedOnDecisionIds: decisions.map(d => d.id).filter(Boolean) as string[] } : {}),
    });

    // No content at all → deterministic empty-ish draft.
    if (!inputs.trim()) return deterministic();

    const systemPrompt = `You are the user's assistant, drafting the follow-up they will copy and send after a meeting run in "general" mode.
${typeGuidance}
${TONE_GUIDANCE[tone]}

FIRST, understand the meeting from the notes below: what was it about, what actually happened, and what genuinely needs a follow-up. Not every note deserves to be in the message — pick the few things that matter and would be embarrassing to drop.

WHAT "FOLLOWING UP" MEANS HERE:
${followUpMeaning}

AUDIENCE & VOICE:
- Addressed to: ${profile.recipient}
- Salutation: ${profile.salutation}
- Sign-off: ${profile.closing}
- Register: ${profile.register}
- Cover, in order: ${structure}

STRICT RULES:
- Ground everything in the notes below. Do NOT invent decisions, owners, deadlines, numbers, pricing, or promises that aren't there.
- Be specific to THIS meeting — reference the actual topics, names, and outcomes from the notes, not generic filler. A reader should be able to tell exactly which meeting this was about.
- Write natural prose, not a hollow scaffold or a formatted report. It must read like a person who was in the room wrote it, in a plain-text email.
- Match the salutation and sign-off to the audience above — do NOT default to "Hi team," unless this is an internal-team message.
- NEVER emit placeholder syntax — neither bracketed placeholders ([Name]) nor curly braces ({first name} / {interviewer name}). If a name is unknown, phrase around it naturally or use "Hi there," / "Dear Hiring Team,".
- Plain text only — do NOT use any markdown formatting: no **bold**, no _italics_, no # headings, no backticks, and no "-" or "*" bullet markers. Email clients render these characters literally as visible asterisks/hashes/dashes, not as formatting, so markdown syntax would show up as clutter in the sent message. This applies to every draft, including Slack-style updates.
- Never state what was NOT discussed, decided, or covered (e.g. "no hiring signal was discussed," "no decisions were made," "nothing was mentioned about X"). If a topic is absent from the notes, simply omit it — do not narrate the gap.
- Keep it tight and copy-paste ready.
- Do not mention transcripts, AI, summaries, or that this was auto-generated.
${nextStepsRule}

${type === 'email' ? 'The "subject" must be grounded in the meeting title or the first takeaway below — a short noun phrase grounded in something in the notes, NOT a list of topics. Example good subject: "Follow-up: Acme Q3 renewal kickoff".' : 'No "subject" key — this draft is not an email.'}

MEETING NOTES:
${inputs}`;

    const jsonShapeHint = type === 'email'
      ? `{"subject": "a short noun-phrase subject grounded in the meeting title or first takeaway", "body": "the follow-up email text"}`
      : `{"body": "the follow-up message text (no subject key)"}`;

    const result = await generateStructured<{ subject?: string; body: string }>({
      schemaName: 'FollowUpDraft',
      systemPrompt,
      jsonShapeHint,
      userContent: inputs,
      llmHelper: this.llmHelper,
      // Timeout only — deliberately NOT routed to purpose:'extraction'. Drafting a
      // follow-up is a writing task, not the benchmarked structured-extraction route.
      callOpts: { timeoutMs: NOTE_CALL_TIMEOUT_MS },
      validate: (raw) => {
        if (!raw || typeof raw !== 'object') return { ok: false, errors: ['not an object'], repaired: false };
        const body = typeof (raw as any).body === 'string' ? (raw as any).body.trim() : '';
        if (!body || body.length < 12) return { ok: false, errors: ['missing or too-short body'], repaired: false };
        const subject = typeof (raw as any).subject === 'string' ? (raw as any).subject.trim() : undefined;
        return { ok: true, data: { ...(subject ? { subject } : {}), body }, errors: [], repaired: false };
      },
    });

    if (!result.ok || !result.data) return deterministic();

    // Email subjects must be grounded — reject placeholder syntax and subjects that
    // share zero meaningful words with the notes. Recurring "Mentions of X, Y, and Z"
    // hallucinated subjects from small models get caught here.
    const validatedSubject = (() => {
      if (type !== 'email') return undefined;
      const raw = (result.data.subject || '').trim();
      if (!raw) return undefined;
      // Hard reject anything with placeholders (curly or square brackets around names).
      if (/[{}\[\]<>]/.test(raw)) return undefined;
      // Drop a leading "Subject: " prefix the model occasionally writes.
      const cleaned = raw.replace(/^subject\s*:\s*/i, '');
      // Tokenise against the note corpus.
      const subjTokens = new Set(
        cleaned.toLowerCase().split(/\W+/).filter(w => w.length >= 4)
      );
      if (subjTokens.size === 0) return undefined;
      const corpus = [
        params.summary.title || '',
        ...(params.summary.tldr || []),
        ...(params.summary.whatChanged || []),
        params.summary.overview || '',
        ...(params.summary.sections || []).flatMap(s => (s.bullets || []).map(b => b?.text || '')),
      ].join(' ').toLowerCase().split(/\W+/).filter(w => w.length >= 4);
      if (corpus.length === 0) {
        // No usable corpus (sparse summary) — accept the subject rather than drop it;
        // subjectFromContent has nothing better to fall back to either.
        return cleaned.slice(0, 160);
      }
      const corpusSet = new Set(corpus);
      let overlap = 0;
      for (const t of subjTokens) if (corpusSet.has(t)) overlap++;
      // Require ≥1 overlapping meaningful word. Subjects without ANY overlap with the
      // notes are hallucinated topics lists ("Mentions of X, Y, and Z"); subjects with
      // even one shared word are grounded.
      return overlap >= 1 ? cleaned.slice(0, 160) : undefined;
    })();

    return {
      type,
      ...(validatedSubject ? { subject: validatedSubject } : (type === 'email' ? { subject: subjectFromContent(params.summary) } : {})),
      body: result.data.body.slice(0, 4000),
      tone,
      ...(actionItems.length ? { basedOnActionItemIds: actionItems.map(a => a.id).filter(Boolean) as string[] } : {}),
      ...(decisions.length ? { basedOnDecisionIds: decisions.map(d => d.id).filter(Boolean) as string[] } : {}),
    };
  }
}

// Titles that look fine but are generic filler (auto-created meetings, default
// reducers, etc.) — would yield unreadable subjects like "Follow-up: Meeting Notes".
const GENERIC_TITLES = /^(untitled|meeting notes?|new meeting|notes?)$/i;
// A subject needs at least one real character — emoji-only or symbol-only titles
// are rejected. `Array.from(t).length` counts code points, not UTF-16 units.
function isUsableTitle(t: string | undefined): t is string {
  if (!t) return false;
  const norm = t.replace(/\s+/g, ' ').trim();
  if (norm.length < 3) return false;
  if (GENERIC_TITLES.test(norm)) return false;
  const charLen = Array.from(norm).length;
  if (charLen < 3) return false;
  // Require at least one letter or digit so emoji/punctuation-only titles are rejected.
  return /[\p{L}\p{N}]/u.test(norm);
}

function truncateWithEllipsis(s: string, max: number): string {
  // Truncate at a word boundary when possible, append an ellipsis if we cut content.
  if (Array.from(s).length <= max) return s;
  const cutAt = Array.from(s).slice(0, Math.max(1, max - 1)).join('');
  const lastSpace = cutAt.lastIndexOf(' ');
  const safe = lastSpace > 16 ? cutAt.slice(0, lastSpace) : cutAt;
  return safe + '…';
}

function subjectFromContent(summary: FollowUpGenerateParams['summary']): string {
  // Prefer the meeting's own title (concrete, recognisable) over a truncated takeaway.
  const title = summary.title?.replace(/\s+/g, ' ').trim();
  if (isUsableTitle(title)) {
    return `Follow-up: ${truncateWithEllipsis(title, 70)}`;
  }
  // Prefer a substantive tldr over a chopped title when both exist.
  const tldrCandidate = (summary.tldr || []).find(t => Array.from(t || '').length >= 20 && t.split(/\s+/).length >= 4);
  const fallback = tldrCandidate || summary.whatChanged?.[0] || summary.overview;
  if (fallback && fallback.trim()) {
    return `Follow-up: ${truncateWithEllipsis(fallback.trim(), 70)}`;
  }
  return 'Follow-up: your meeting';
}
