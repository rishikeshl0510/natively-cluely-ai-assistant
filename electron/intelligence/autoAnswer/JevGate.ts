// electron/intelligence/autoAnswer/JevGate.ts
//
// A fast, cheap pre-judge gate on top of TypeSafe's "Jev" System One API
// (https://api.typesafe.ai/v1/systemone), measured live (2026-10-21) at
// ~234-344ms / call — roughly 4-5x faster than the existing judge call
// (AutoAnswerJudge.ts, ~1.3s on gemini-flash-lite) and negligible cost
// ($0.042 per 1M input tokens, output free; ~366 input tokens per call).
//
// SCOPE: this is deliberately an AUGMENTING signal, not a replacement for the
// existing judge. The judge still owns question EXTRACTION (cleaned-up text),
// `dialogueAct`, and the continuous `answerability` score SimpleAutoAnswer's
// dispatch decision is built on. This module answers TWO questions in ONE
// request:
//   - turn_state    complete_question (answer now) | incomplete_question
//                   (still forming, wait) | not_answerable (backchannel/
//                   filler/rhetorical — skip)
//   - continuation  is this the same question already answered, or new?
//
// turn_state is ONE 3-way choice, not two separate yes/no questions
// ("should we answer" + "is it complete"), on purpose (user, 2026-10-21:
// "should answer, is complete... are the same thing... make it clear for
// jev to predict"). The two-question version let the model's own wording
// overlap — both questions independently reasoned about "trails off /
// incomplete," which could disagree with itself. A single 3-way choice has
// exactly one bucket per actual outcome, so there is nothing left to
// disagree about internally. `complete_question` is NOT the same as
// "should_answer=yes" in the old version naively would have implied —
// backchannel ("yeah, got it") is a COMPLETE thought that still isn't
// answerable, hence the separate `not_answerable` bucket rather than
// collapsing to a boolean.
//
// BOTH SPEAKERS, always (user, 2026-10-21: "it should compare both speaker
// and candidate... what she said he said"). Judging completeness/relevance
// from the isolated latest utterance alone is exactly how "and how would
// that change if it needed to scale?" looks like nonsense instead of an
// obvious follow-up — the state sent to Jev always includes the recent
// back-and-forth from BOTH roles (interviewer and candidate), not just the
// one utterance being judged this turn.
//
// No npm SDK exists for this (the `typesafe-sdk` name on npm is an unrelated
// squatted package). The wire contract below was read directly out of the
// installed Python SDK's source (tarr-agent/.venv/.../typesafe_sdk/_core/
// {endpoints,transport,response_types}.py): POST {base}/v1/systemone with
// {state, model, questions}, Bearer auth, answers keyed by question name as
// {type, choice, confidence, probabilities}.
//
// Connection reuse matters here the same way the Python SDK's own docstring
// says it does ("a new client per call would repeat the TLS handshake on
// every router decision") — this fires once per interviewer stoppage, so a
// pooled keep-alive connection (one `undici.Agent`, module-level, reused
// across every call) avoids re-negotiating TLS on every single turn.

import { Agent } from 'undici';

const JEV_BASE_URL = 'https://api.typesafe.ai';
const JEV_SYSTEM_ONE_PATH = '/v1/systemone';
const JEV_MODEL = 'jev-latest';
/** Generous vs the measured ~234-344ms — this runs well ahead of the commit
 *  window (started at EARLY_JUDGE_MS, consulted at STABILITY_MS, ~780ms of
 *  headroom), so it is never the thing a user is waiting on alone. */
const JEV_TIMEOUT_MS = 1500;
const JEV_RETRY_MAX = 1;
const JEV_RETRY_BACKOFF_MS = 250;
/** Looser than tarr-agent's own 0.9 default — this gate only ever AUGMENTS
 *  an existing heuristic (never solely gates dispatch on its own), so a
 *  moderately-confident wrong override is still bounded by the heuristic it
 *  would otherwise have deferred to being itself imperfect. */
const MIN_CONFIDENCE = 0.85;
/** answerType classifies against the FULL skill-derived bank (often a dozen+
 *  categories, vs turn_state's fixed 3), so probability mass is naturally
 *  spread thinner across more candidates — reusing MIN_CONFIDENCE here meant
 *  this almost never cleared the bar and silently always fell back to the
 *  keyword matcher (confirmed live: 0% non-null over an extended test run). */
const ANSWER_TYPE_MIN_CONFIDENCE = 0.55;
/** new_info sat on the shared 0.85 bar and was observed live (2026-10-22)
 *  returning null on every single call once continuation=continuation —
 *  the exact same "threshold calibrated for a 3-way choice reused for a
 *  harder judgment" bug as ANSWER_TYPE_MIN_CONFIDENCE above. Unlike
 *  turn_state/continuation (clear-cut categorical calls), "did this add
 *  ANY new detail, however small" is a genuinely harder, fuzzier binary
 *  judgment — Jev is rarely 85%+ sure either way on it. Lowered so the
 *  skip-regeneration guard this result gates (SimpleAutoAnswer.ts) can
 *  actually fire instead of silently never triggering. */
const NEW_INFO_MIN_CONFIDENCE = 0.55;
/** ASYMMETRIC on top of the lowered bar above (2026-10-22, user: "if we
 *  lower [the threshold]... sometime we may need answer for new info, but
 *  would it still fetch it right" — a fair worry: a looser bar also makes
 *  it easier to land on a WRONG "no" in a genuinely ambiguous case, and a
 *  wrong "no" here means a real answer silently never gets generated.
 *  Fixed by requiring MORE confidence specifically to accept "no" (skip
 *  regenerating) than to accept "yes" (regenerate) — an uncertain call
 *  defaults toward the cheap mistake (an unnecessary regen) rather than the
 *  costly one (withholding an answer the user actually needed). */
const NEW_INFO_NO_MIN_CONFIDENCE = 0.8;

export type JevTurnState = 'complete_question' | 'incomplete_question' | 'not_answerable';
const TURN_STATES: readonly JevTurnState[] = ['complete_question', 'incomplete_question', 'not_answerable'];

/** One pooled connection, reused across every gate call for the lifetime of
 *  the process — see the module header's note on TLS handshake reuse. */
let _agent: Agent | null = null;
function sharedAgent(): Agent {
    if (!_agent) _agent = new Agent({ keepAliveTimeout: 30_000, keepAliveMaxTimeout: 60_000, connections: 4 });
    return _agent;
}

export interface JevGateResult {
    /** null = Jev unavailable, errored, or not confident enough to trust — caller falls back to its own heuristic. */
    turnState: JevTurnState | null;
    /** Only meaningful when `lastAnsweredText` was supplied; null otherwise or when unsure. */
    continuation: 'new' | 'continuation' | null;
    /**
     * Only meaningful when `continuation === 'continuation'` — does the
     * speech add ANY new detail at all (however small) beyond what was
     * already answered, or is it pure restatement/rambling on the same
     * point? (2026-10-22, user: "if the answer is already given... it
     * should not let overwrite" for a pure rehash, but "that new can be
     * even new small, it doesn't have to be a proper new [question]" — the
     * bar for regenerating is deliberately low, so this is a SEPARATE
     * question from `continuation` itself rather than folded into it: a
     * continuation can still carry new information worth incorporating.
     * null = unavailable/unsure — callers should treat null as "assume
     * there IS something new" (regenerate), never as "assume nothing new"
     * (skip), so an unreachable Jev never silently swallows a real answer.
     */
    hasNewInfo: boolean | null;
    latencyMs: number;
}

export interface JevGateParams {
    apiKey: string;
    /** The candidate interviewer utterance being judged right now. */
    candidateText: string;
    /**
     * Recent transcript turns from BOTH speakers (interviewer and
     * candidate), oldest first — required, not optional: a turn_state/
     * continuation judgment made from the isolated latest utterance alone
     * cannot tell a real follow-up from nonsense. Pass an empty array only
     * when truly nothing preceded this utterance (the very first turn of
     * the meeting).
     */
    recentTurns: ReadonlyArray<{ role: 'interviewer' | 'user' | 'assistant'; text: string }>;
    /** The last question this engine actually delivered an answer for, if any. */
    lastAnsweredText?: string | null;
    /**
     * Current live-screen description, if the feature is on and a capture is
     * fresh (2026-10-21, user: "the candidate, this speaker, this screen...
     * all three resent in one call" — the screen-trigger path already got
     * its own jevGate call; the two SPEECH-triggered calls (onStoppage,
     * onCandidateStoppage) never saw screen content at all before this,
     * judging turn_state/continuation purely from transcript text even when
     * the interviewer was visibly pointing at something on screen. Optional
     * and additive — every existing caller that omits it keeps behaving
     * exactly as before.
     */
    screenText?: string | null;
    /** Per-call override; defaults to JEV_TIMEOUT_MS. */
    timeoutMs?: number;
}

interface RawChoiceAnswer {
    type?: string;
    choice?: string;
    confidence?: number;
}

interface RawSystemOneResponse {
    answers?: Record<string, RawChoiceAnswer>;
}

const NULL_RESULT = (latencyMs: number): JevGateResult => ({ turnState: null, continuation: null, hasNewInfo: null, latencyMs });

/** The winning choice, but ONLY when Jev's own confidence clears the bar — otherwise null, never a guess. */
function confidentChoice(answer: RawChoiceAnswer | undefined, allowed: readonly string[], minConfidence: number = MIN_CONFIDENCE): string | null {
    if (!answer || typeof answer.choice !== 'string' || typeof answer.confidence !== 'number') return null;
    if (!allowed.includes(answer.choice)) return null;
    if (answer.confidence < minConfidence) return null;
    return answer.choice;
}

/** "interviewer: ..." / "candidate: ..." — both roles labelled plainly so Jev reads this as a real two-person exchange, not an undifferentiated blob. */
function formatTurns(turns: JevGateParams['recentTurns']): string {
    return turns
        .map((t) => `${t.role === 'interviewer' ? 'interviewer' : 'candidate'}: ${t.text}`)
        .join('\n');
}

async function postSystemOne(
    apiKey: string,
    state: string,
    questions: Record<string, unknown>,
    timeoutMs: number,
): Promise<RawSystemOneResponse | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(`${JEV_BASE_URL}${JEV_SYSTEM_ONE_PATH}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ state, model: JEV_MODEL, questions }),
            signal: controller.signal,
            // `dispatcher` is undici-specific (connection pooling/keep-alive) —
            // not part of the lib.dom fetch typings, hence the cast.
            dispatcher: sharedAgent(),
        } as RequestInit & { dispatcher: Agent });
        if (!res.ok) return null;
        return (await res.json()) as RawSystemOneResponse;
    } catch {
        return null; // timeout, abort, connection error — this gate must never throw into a live turn
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Ask Jev the gate questions in one request. Never throws; a null field is
 * the explicit "unavailable or unsure" signal every caller must treat as
 * "fall back to what you would have done anyway."
 */
export async function jevGate(params: JevGateParams): Promise<JevGateResult> {
    const { apiKey, candidateText, recentTurns, lastAnsweredText, screenText, timeoutMs = JEV_TIMEOUT_MS } = params;
    const started = Date.now();
    if (!apiKey || !candidateText.trim()) return NULL_RESULT(Date.now() - started);

    const conversation = formatTurns(recentTurns);
    const state = [
        conversation ? `Conversation so far (both speakers):\n${conversation}` : 'No prior conversation this meeting.',
        `Most recent interviewer speech, the one to judge: "${candidateText}"`,
        lastAnsweredText ? `The last question already answered was: "${lastAnsweredText}"` : 'No question has been answered yet this turn.',
        screenText?.trim() ? `What is CURRENTLY visible on the candidate's screen right now:\n${screenText.trim()}` : '',
    ].filter(Boolean).join('\n\n');

    const questions: Record<string, unknown> = {
        turn_state: {
            type: 'choice',
            instructions: 'Given the whole conversation so far (both the interviewer and the candidate), what is the state of the most recent interviewer speech?',
            criteria: {
                complete_question: 'a complete question or task, directed at the candidate, ready to be answered now',
                incomplete_question: 'still mid-sentence or trailing off — likely to keep talking before finishing the thought',
                not_answerable: 'backchannel, acknowledgement, rhetorical, or otherwise nothing that needs an answer',
            },
        },
    };
    if (lastAnsweredText) {
        questions.continuation = {
            type: 'choice',
            instructions: 'Compared to the last question already answered, is the most recent interviewer speech continuing/elaborating on that SAME question, or asking something NEW and different?',
            criteria: { continuation: 'continuing or elaborating on the same question already answered', new_question: 'a new, different question' },
        };
        questions.new_info = {
            type: 'choice',
            instructions: 'Set this question aside from `continuation` above. Compared to the answer already given, does the most recent speech add ANY detail at all, however small — a new fact, a correction, a different angle, a follow-up specific — that is not already covered by that answer? Or is it pure restatement/rambling/filler that says nothing the existing answer does not already cover? The bar for "yes" is deliberately low: even one small new detail counts.',
            criteria: { yes: 'adds at least one new detail, however small, beyond what the existing answer already covers', no: 'pure restatement, filler, or rambling — nothing the existing answer does not already say' },
        };
    }

    let raw: RawSystemOneResponse | null = null;
    for (let attempt = 0; attempt <= JEV_RETRY_MAX; attempt++) {
        raw = await postSystemOne(apiKey, state, questions, timeoutMs);
        if (raw) break;
        if (attempt < JEV_RETRY_MAX) await new Promise((r) => setTimeout(r, JEV_RETRY_BACKOFF_MS));
    }
    const latencyMs = Date.now() - started;
    if (!raw?.answers) return NULL_RESULT(latencyMs);

    const tsChoice = confidentChoice(raw.answers.turn_state, TURN_STATES);
    const contChoice = lastAnsweredText ? confidentChoice(raw.answers.continuation, ['continuation', 'new_question']) : null;
    // Asymmetric thresholds, not a plain confidentChoice() call — see
    // NEW_INFO_NO_MIN_CONFIDENCE's comment: "yes" (regenerate) clears at the
    // lowered bar, "no" (skip) needs the stricter one.
    const newInfoAnswer = lastAnsweredText ? raw.answers.new_info : undefined;
    const newInfoRawChoice = newInfoAnswer?.choice === 'yes' || newInfoAnswer?.choice === 'no' ? newInfoAnswer.choice : null;
    const newInfoConfidence = typeof newInfoAnswer?.confidence === 'number' ? newInfoAnswer.confidence : 0;
    const newInfoChoice =
        newInfoRawChoice === 'yes' && newInfoConfidence >= NEW_INFO_MIN_CONFIDENCE ? 'yes'
        : newInfoRawChoice === 'no' && newInfoConfidence >= NEW_INFO_NO_MIN_CONFIDENCE ? 'no'
        : null;

    return {
        turnState: tsChoice as JevTurnState | null,
        continuation: contChoice === null ? null : (contChoice === 'continuation' ? 'continuation' : 'new'),
        hasNewInfo: newInfoChoice === null ? null : newInfoChoice === 'yes',
        latencyMs,
    };
}

// ── answerType classification (2026-10-21, user: "replace properly") ───────
//
// A SEPARATE call from jevGate() above — different consumer (AnswerPlanner's
// `answerType`, not SimpleAutoAnswer's trigger), different shape, different
// criteria set. Shares only the HTTP plumbing (postSystemOne/sharedAgent).
//
// This REPLACES AnswerPlanner.ts's ~31-branch regex cascade as the PRIMARY
// signal, but the regex is NOT deleted — it stays as the fallback for when
// Jev is unavailable/unconfigured/unsure (see AnswerPlanner.ts's planAnswer,
// which only skips its own regex when a confident jevAnswerType is passed
// in). That fallback matters for more than convenience: `ethical_usage_answer`
// is the safety-decline route, and a silent misclassification there with no
// fallback would mean the decline-and-redirect simply never fires.
//
// The actual criteria set is NOT fixed in this file (2026-10-21, user: "we
// need to create skill files for each and this answerType should match with
// any skills that I create like have an answertype bank that I can keep
// updating via MCP"). The caller passes a LIVE bank built from whatever
// skills are currently enabled and tagged
// (SkillsManager.buildAnswerTypeBank()) — adding a skill via the
// natively-interview-knowledge MCP server's create_skill tool changes what
// Jev can classify into on the very next call, no code change here at all.
//
// DEFAULT_ANSWER_TYPE_BANK below is a SAFETY-NET FALLBACK ONLY, used when the
// caller's bank is empty (e.g. a fresh install with zero skills authored
// yet) — it is the 38 AnswerType values from AnswerPlanner.ts's own union,
// so a bare-skills install still has the safety-critical categories
// (ethical_usage_answer, the decline-and-redirect route) available to
// classify into rather than nothing at all. Kept here as string literals
// rather than importing AnswerPlanner.ts directly — this module intentionally
// has no dependency on its consumer, the same choice
// electron/services/skills/skillMatcher.ts documents for the same reason (an
// unrecognized tag just never matches instead of failing to load).
export const DEFAULT_ANSWER_TYPE_BANK: Record<string, string> = {
    identity_answer: 'who the candidate is / "tell me about yourself"',
    profile_fact_answer: 'a direct fact about the candidate\'s profile',
    project_answer: 'about a project the candidate built',
    skills_answer: 'about the candidate\'s skills generally',
    skill_experience_answer: 'self-rating or experience with one specific skill',
    experience_answer: 'past work experience, behavioral in flavor',
    jd_fit_answer: 'how well the candidate fits the job description',
    gap_analysis_answer: 'the candidate\'s weakness or gap for the role',
    jd_summary_answer: 'what kind of candidate/role the job description wants',
    jd_requirements_answer: 'top skills/responsibilities/requirements in the job description',
    jd_fact_answer: 'a specific job-description fact (salary, location, relocation, etc.)',
    resume_jd_fit_answer: 'which of the candidate\'s own projects best matches this job description',
    resume_jd_gap_answer: 'the candidate\'s gap specifically against this job description',
    resume_jd_intro_answer: 'self-introduction tailored to this specific role',
    behavioral_interview_answer: '"tell me about a time..." STAR-style question',
    project_followup_answer: 'a follow-up drill-in on a project already discussed',
    coding_question_answer: 'write or implement code (non-DSA)',
    dsa_question_answer: 'a named data-structures-and-algorithms coding problem',
    technical_concept_answer: 'explain a technical concept (what is X)',
    system_design_answer: 'design a system/architecture',
    debugging_question_answer: 'debug or fix a described issue',
    negotiation_answer: 'salary or offer negotiation',
    sales_answer: 'selling a product to a customer/prospect',
    product_candidate_mix_answer: 'a sales question mixed with a candidate-fit question',
    lecture_answer: 'an extended teaching/explaining request',
    definitional_answer: 'define a term, from an uploaded document',
    list_answer: 'list items, from an uploaded document',
    exact_numeric_answer: 'an exact numeric fact, from an uploaded document',
    document_structure_answer: 'document navigation (chapter/page/section) for an uploaded document',
    document_absent_fact_refusal: 'a fact that is likely NOT in the uploaded document',
    document_followup_answer: 'a follow-up about an uploaded document',
    follow_up_answer: 'a generic follow-up to the answer just given',
    unknown_answer: 'no identifiable question at all',
    general_meeting_answer: 'about the meeting/conversation itself, not the candidate',
    project_link_answer: 'asking for a project\'s link, repo, or URL',
    source_code_evidence_answer: 'asking for the actual real source code of a loaded project',
    ethical_usage_answer: 'asking how to hide this tool / evade detection or proctoring',
    project_about_answer: 'asking about this product/app itself (not the candidate)',
};

export interface JevAnswerTypeParams {
    apiKey: string;
    /** The question text to classify. */
    question: string;
    /** Recent transcript turns from both speakers, oldest first — same reasoning as jevGate's recentTurns. */
    recentTurns: ReadonlyArray<{ role: 'interviewer' | 'user' | 'assistant'; text: string }>;
    /**
     * The live answerType bank (SkillsManager.buildAnswerTypeBank()) —
     * category -> short hint, built from currently-enabled tagged skills.
     * Falls back to DEFAULT_ANSWER_TYPE_BANK when omitted or empty, so a
     * fresh install with no skills authored yet still has somewhere to
     * classify safety-critical categories into.
     */
    criteria?: Record<string, string>;
    timeoutMs?: number;
}

export interface JevAnswerTypeResult {
    /** One of the bank's categories as a plain string, or null when Jev is unavailable/unsure — caller falls back to its own regex classification. */
    answerType: string | null;
    latencyMs: number;
}

/**
 * Classify a question into one of the caller-supplied bank's categories.
 * Never throws; null is the explicit "fall back to the regex cascade" signal.
 */
export async function jevClassifyAnswerType(params: JevAnswerTypeParams): Promise<JevAnswerTypeResult> {
    const { apiKey, question, recentTurns, timeoutMs = JEV_TIMEOUT_MS } = params;
    const started = Date.now();
    if (!apiKey || !question.trim()) return { answerType: null, latencyMs: Date.now() - started };

    const criteria = params.criteria && Object.keys(params.criteria).length > 0
        ? params.criteria
        : DEFAULT_ANSWER_TYPE_BANK;

    const conversation = formatTurns(recentTurns);
    const state = [
        conversation ? `Conversation so far (both speakers):\n${conversation}` : 'No prior conversation this meeting.',
        `Question to classify: "${question}"`,
    ].join('\n\n');

    const questions: Record<string, unknown> = {
        answer_type: {
            type: 'choice',
            instructions: 'Classify this question into the ONE category that best describes what kind of answer it needs. Use the whole conversation for context.',
            criteria,
        },
    };

    let raw: RawSystemOneResponse | null = null;
    for (let attempt = 0; attempt <= JEV_RETRY_MAX; attempt++) {
        raw = await postSystemOne(apiKey, state, questions, timeoutMs);
        if (raw) break;
        if (attempt < JEV_RETRY_MAX) await new Promise((r) => setTimeout(r, JEV_RETRY_BACKOFF_MS));
    }
    const latencyMs = Date.now() - started;
    if (!raw?.answers) return { answerType: null, latencyMs };

    const choice = confidentChoice(raw.answers.answer_type, Object.keys(criteria), ANSWER_TYPE_MIN_CONFIDENCE);
    return { answerType: choice, latencyMs };
}

// ── chunk reranking (2026-10-21, user: "send jev prompt along with the
// chunks for it to rerank and share the ones [relevant]") ──────────────────
//
// WHY THIS, SPECIFICALLY: investigated first (user: "check how these are
// chunked... it should only send the ones relevant to the asked question").
// The actual cause was not a chunking bug — ModeHybridRetriever's FTS+vector
// scoring is fine — it's that `agenticRetrieve.ts` (interview-knowledge
// retrieval, the live Q&A path) calls `retriever.retrieve({ allowRerank:
// false })` at EVERY call site. Reranking there isn't broken; it's never
// attempted at all, by deliberate design (ModeHybridRetriever.ts's own
// comment: "live transcript turns leave it false so first-token latency is
// never gated on a (cold) model load" — about the LOCAL cross-encoder's cold
// start specifically). Jev has no cold-start cost (pure network call), so
// this is a SEPARATE post-pass bolted onto agenticRetrieve.ts's own output,
// not a change to ModeHybridRetriever's `allowRerank` gate or the existing
// local-reranker protection — zero risk to that documented live-latency
// guarantee for everyone who hasn't configured a Jev key.
//
// Reuses Jev's `choice` primitive the same way tarr-agent's own decide.py
// `rank()` function does: every candidate is one option, and the returned
// PROBABILITIES (which sum to 1 across all options, a side effect of asking
// "which ONE best answers this") are the relative ranking — not an
// independent 0-1 relevance score per item the way a cross-encoder gives one.
// That is still a real, useful listwise signal for "which of these chunks
// should survive the token budget first," which is exactly what reordering
// before `packContext` needs.

const JEV_RERANK_MAX_CANDIDATES = 250; // Jev's own documented ceiling per choice question (tarr-agent's MAX_OPTIONS)

export interface JevRerankCandidate {
    /** Caller's own id for this chunk (e.g. `${sourceId}:${chunkIndex}`) — returned alongside its score, never re-derived from position. */
    id: string;
    text: string;
}

export interface JevRerankParams {
    apiKey: string;
    /** The live question being answered. */
    query: string;
    candidates: JevRerankCandidate[];
    /** Prepended to the query so Jev judges relevance WITHIN this company/interview's context, not generically — e.g. a KnowledgeCollection's name + context notes. */
    collectionContext?: string | null;
    timeoutMs?: number;
}

export interface JevRerankResult {
    /** Candidate ids in BEST-FIRST order with their relative score, or null when Jev is unavailable/the candidate set was too large/malformed — caller keeps its existing order. */
    ranked: Array<{ id: string; score: number }> | null;
    latencyMs: number;
}

/**
 * Rerank already-retrieved chunks against the live question. Never throws;
 * `ranked: null` is the explicit "keep what you already had" signal.
 */
export async function jevRerankChunks(params: JevRerankParams): Promise<JevRerankResult> {
    const { apiKey, query, candidates, collectionContext, timeoutMs = JEV_TIMEOUT_MS } = params;
    const started = Date.now();
    if (!apiKey || !query.trim() || candidates.length === 0 || candidates.length > JEV_RERANK_MAX_CANDIDATES) {
        return { ranked: null, latencyMs: Date.now() - started };
    }

    const state = [
        collectionContext ? `Context for this question: ${collectionContext}` : '',
        `Question: "${query}"`,
    ].filter(Boolean).join('\n\n');

    const criteria: Record<string, string> = {};
    for (const c of candidates) criteria[c.id] = c.text;

    const questions: Record<string, unknown> = {
        most_relevant: {
            type: 'choice',
            instructions: 'Which of these passages is most directly relevant to answering the question?',
            criteria,
        },
    };

    let raw: RawSystemOneResponse | null = null;
    for (let attempt = 0; attempt <= JEV_RETRY_MAX; attempt++) {
        raw = await postSystemOne(apiKey, state, questions, timeoutMs);
        if (raw) break;
        if (attempt < JEV_RETRY_MAX) await new Promise((r) => setTimeout(r, JEV_RETRY_BACKOFF_MS));
    }
    const latencyMs = Date.now() - started;
    const answer = raw?.answers?.most_relevant;
    const probs = (answer as { probabilities?: Record<string, number> } | undefined)?.probabilities;
    if (!probs || typeof probs !== 'object') return { ranked: null, latencyMs };

    const ids = new Set(candidates.map((c) => c.id));
    const ranked = Object.entries(probs)
        .filter(([id]) => ids.has(id))
        .map(([id, score]) => ({ id, score: Number(score) }))
        .filter((r) => Number.isFinite(r.score));
    // Same "all or nothing" discipline as confidentChoice/toSeamResults
    // elsewhere in this codebase (RerankerRegistry.ts's own toSeamResults) —
    // a partial ranking silently sinks every unscored chunk, which is worse
    // than keeping the pre-rerank order.
    if (ranked.length !== candidates.length) return { ranked: null, latencyMs };

    ranked.sort((a, b) => b.score - a.score);
    return { ranked, latencyMs };
}
