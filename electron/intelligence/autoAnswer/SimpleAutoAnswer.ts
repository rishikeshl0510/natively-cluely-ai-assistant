/**
 * SIMPLE Auto Answer engine (user decision 2026-08-25) — "legacy trigger,
 * judge brain".
 *
 * Six live rounds showed the V3 candidate machinery (quiet windows, revision
 * re-judging, act heuristics, channel state machine) eating real questions
 * before the judge — which was never wrong — could rule. This engine is the
 * requested middle ground:
 *
 *   interviewer speech STOPS (stability window, endpoint-shortened)
 *     → cheap local prefilter (dup / backchannel / too short — zero cost)
 *       → ONE judge call ("autoanswer yes/no" + the extracted question)
 *         → dispatch | offer | silent.
 *
 * Cost/latency discipline:
 *  - one call per STOPPAGE, never per final (V3 judged one utterance 6×);
 *  - interims and finals both restart the stability window, so the call fires
 *    only when the interviewer has actually stopped — and the window overlaps
 *    the LLM latency the user must wait through anyway;
 *  - a call is superseded (never applied) when new interviewer speech arrives
 *    while it is in flight — the next stoppage re-judges with more context;
 *  - the judge prompt's static prefix enables implicit provider caching.
 *
 * The user (candidate) channel is MOSTLY INERT (user decision 2026-09-03).
 * The user answers the moment a question lands — nobody sits in silence
 * waiting for the overlay — so their own speech never cancels a streaming
 * answer, never clears a candidate and never drops a parked or deferred
 * verdict. The mic is still transcribed (the judge sees both sides).
 * Retired the 2026-08-24 "lenient mic" policy and its echo latch with it.
 * Judge unavailable → almost-legacy fallback: dispatch only when the stopped
 * speech ends with '?'.
 *
 * ONE exception (2026-09-28, refined same day from a regex to an AI judgment):
 * a candidate utterance that is itself uncertainty/confirmation-seeking
 * directed at the interviewer — "so do you want me to do this?", "should I
 * just go with X?" — still gets judged. Grammatically it's addressed to the
 * interviewer, not a question for the assistant, but it signals the candidate
 * is unsure and a suggested answer helps most exactly there. This is a
 * SEPARATE, narrow path (its own debounce, buildCandidateJudgePrompt's own
 * framing — see AutoAnswerJudge.ts) that never touches the interviewer
 * `pending` array — ordinary candidate speech (the vast majority) is still
 * judged "silent" by that same prompt's own default-to-silent rule, so it
 * remains effectively inert without a hardcoded phrase list deciding that.
 */

import type { TranscriptSegment } from '../../SessionTracker';
import type { TranscriptTurn } from '../../llm/transcriptCleaner';
import type { Clock, ClockTimer } from './AutoAnswerClock';
import { systemClock } from './AutoAnswerClock';
import {
    JUDGE_DEADLINE_MS, JUDGE_CONTEXT_TURNS, parseJudgeVerdict, routeForVerdict, type JudgeRequest,
} from './AutoAnswerJudge';
import { isMidWordCut, joinTranscriptParts, looksIncomplete, normalizeForCompare } from './AutoAnswerText';
import type { AutoAnswerThresholds } from './AutoAnswerPolicy';
import { DEFAULT_THRESHOLDS } from './AutoAnswerPolicy';
import type { AutoAnswerQuestion, AutoAnswerTelemetryEvent } from './AutoAnswerTypes';
import type { JevGateResult } from './JevGate';

/** Default "nothing to say" shape — used whenever Jev is absent/unconfigured, so every field reads as the explicit "fall back to the existing heuristic" null. */
const NULL_JEV_GATE: JevGateResult = { turnState: null, continuation: null, hasNewInfo: null, latencyMs: 0 };

/** Interviewer-side prefilter: a candidate that is nothing but acknowledgements never costs a judge call. */
export const USER_BACKCHANNEL = /^(?:(?:yeah|yes|yep|yup|ya|mm-?hm+|mhm+|uh-?huh|ok(?:ay)?|right|sure|cool|got it|i see|nice|great|perfect|exactly|interesting|makes sense|sounds good|true|correct|wow|oh|ah|hm+|haha+|alright|of course|fair enough|no problem|totally|absolutely|definitely|indeed|good|fine)[\s,.!?-]*){1,4}$/i;
/**
 * The interviewer must be quiet this long before the judge is consulted.
 *
 * History: 900ms (original) -> 2000ms (2026-09, teleprompter rework, "~2s of
 * quiet" direction) -> 1200ms (2026-09, same week, after live latency testing
 * showed the full response chain — this wait + retrieval/generation + reveal
 * — felt too slow end-to-end with no manual override left as a fallback).
 * Reverted back to the original 900ms after live use: 1200ms made the
 * answer noticeably lag the interviewer stopping, which is worse than the
 * small risk of firing on a mid-sentence breath. Tune against real sessions
 * rather than assuming this exact value is final.
 */
export const STABILITY_MS = 900;
/**
 * Quiet needed before the judge is ASKED, as opposed to before the answer is
 * COMMITTED (that stays STABILITY_MS).
 *
 * The judge costs ~1.3 s and, until now, that whole cost sat after the 900 ms
 * window — so an answer landed ~2.2 s after the interviewer stopped, where the
 * legacy trigger fired at 900 ms flat. Asking earlier overlaps the judge with
 * the rest of the window instead of queueing behind it.
 *
 * It is deliberately a QUIET window rather than "on every final": interims
 * keep pushing it out, so during continuous speech the early judge never
 * fires. That is the whole ration — no counter, no cooldown, just the fact
 * that a talking interviewer never leaves a 120 ms gap. It also multiplies
 * only the CHEAP call: the judge is ~2.2k tokens on flash-lite and never
 * touches the answer engine, whereas prefetching the ANSWER early would take
 * activeMode out of idle and park the real dispatch behind a junk generation.
 *
 * Independent of STABILITY_MS: this is an ABSOLUTE "has the interviewer
 * paused at all" threshold, not STABILITY_MS-relative — it fires at the same
 * 120ms regardless of how long the full commit wait is.
 */
export const EARLY_JUDGE_MS = 120;
/** A provider endpoint (speech_final / <end>) confirms the stop: shorten the wait. */
export const ENDPOINT_CONFIRM_MS = 350;
/** Below this many NEW words (and no '?') we wait for more speech instead of calling. */
export const MIN_NEW_WORDS = 4;
/**
 * Fire at anything above this. The offer card is gone, so this is the only
 * line left in the dispatch decision — above it the answer is drafted, below
 * it nothing happens.
 *
 * 0.20 (user, 2026-08-25) → 0.30 (user, 2026-08-26).
 *
 * Worth knowing before tuning it again: the judge's output is effectively
 * QUANTIZED. Across every session captured so far it has returned only
 * 0 (×132), 0.1 (×69), 0.4 (×5), 0.8 (×2), 0.9 (×19) and 1.0 (×13) — nothing
 * has ever landed between 0.2 and 0.3, so this move changes no dispatch that
 * has actually occurred. The weak band that produced the one questionable
 * answer of the 2026-08-26 session ("I recommend maybe sharing your screen.")
 * is 0.4, and only a floor above 0.4 removes it.
 */
export const ANSWER_FLOOR = 0.30;
/** Judge-unavailable fallback on punctuation-less providers: interrogative-led utterances. */
export const FALLBACK_INTERROGATIVE = /^(?:(?:ok(?:ay)?|so|and|now|alright|well)[,.!\s]+)*(?:how|what|why|when|where|which|who|whose|can|could|would|should|do|does|did|are|is|will|have you|tell me|tell us|walk me|walk us|explain|describe)\b/i;
/**
 * Prefetch pacing. Starting the answer alongside the judge removes ~830 ms
 * (measured) from the critical path, but a prefetch the verdict rejects is a
 * wasted generation, so it has to be rationed.
 *
 * The first cut rationed it with the OLD heuristic scorer — which is exactly
 * the thing the judge replaced because it cannot see declarative tasks. So
 * "why did you choose Postgres?" got the speedup and "your task is to
 * recreate this game in React" did not: the case the feature exists for was
 * the one case that never benefited. Now the ration is TIME, not shape.
 *
 * Cut from 25_000 to 3_000 (2026-09, latency-focused rework), then to 500
 * (same night, explicit "3 seconds is too much" direction): with no manual
 * buttons left, EVERY question the user hears goes through this path. The
 * engine's own idle-only/no-overlapping-speculation guards (see
 * maybePrefetch and consult() above) are what actually prevent wasted/
 * stacked generations, not this interval — this interval only bounds
 * worst-case COST, not correctness, so lowering it further is a pure
 * cost-for-latency trade, not a stability risk. 500ms still exists (rather
 * than 0) purely to stop a true same-tick double-fire on a single stoppage
 * event from paying for two prefetches of the literal same candidate; it is
 * far too short to meaningfully throttle distinct questions in any normal
 * back-and-forth pace.
 */
export const PREFETCH_MIN_INTERVAL_MS = 500;
/**
 * How long after an automatic answer a manual press still counts as "that
 * answer was not good enough". Long enough for the user to read it and
 * decide, short enough that an unrelated later press is not blamed on it.
 * Unfitted placeholder — this signal exists precisely so it can be fitted.
 */
export const FEEDBACK_WINDOW_MS = 20_000;
/**
 * A verdict discarded as stale is KEPT this long, and re-applied at the next
 * stoppage, when it was positive and the candidate has only grown since.
 *
 * Live run 2026-08-25: 25 of 28 verdicts were thrown away. The engine bumps
 * `judgeSeq` on every interviewer text event, the judge takes ~950 ms, and the
 * stability window measures the gap between transcript ARRIVALS rather than
 * speech — on the relay path finals land in bursts 1-2 s apart, so a stoppage
 * fires mid-sentence and the next arriving segment kills the verdict it paid
 * for. Arrival is not resumption: the text that "superseded" the verdict was
 * usually already spoken when the judge was asked.
 *
 * Deferring instead of discarding keeps the invariant the guard existed for —
 * the held verdict is only ever applied from `onStoppage`, i.e. at a quiet
 * point, never mid-sentence.
 */
export const HELD_MAX_AGE_MS = 15_000;
/**
 * A held verdict is applied ONLY to the byte-identical candidate. Growth may
 * never be held across, in either direction, and this was proved by a test
 * before it could ship:
 *   - the growth COMPLETES the utterance ("tell me about the hardest bug you
 *     ever" + "debugged in production and how you found it?") — applying the
 *     held verdict answers a truncated question;
 *   - the growth is a NEW sentence — applying the held verdict answers Q1
 *     after Q2 arrived, which spec V2 §34 pins as an invariant.
 * So growth always re-judges, exactly as before. What this recovers is the
 * INTERIM supersede: an interim cannot change the candidate (`pending` is
 * finals-only), so a verdict it invalidated is still precisely about the text
 * on the table.
 */
/** Busy-engine retry cadence and give-up. */
export const RETRY_MS = 500;
export const RETRY_TTL_MS = 8000;
/**
 * Pending interviewer finals older than this no longer belong to the current
 * thought. Raised 30s -> 90s on 2026-08-25: a coding-interview problem
 * statement runs 45-60 s ("design a class that supports these three
 * operations…"), and a 30 s cap silently dropped its opening, so the answer
 * was drafted against two thirds of the spec. Unfitted placeholder.
 */
export const PENDING_MAX_AGE_MS = 90_000;
/**
 * Circuit breaker (2026-09, "nothing should crash the app — cut a runaway
 * loop off properly" — explicit disaster-recovery request). See the
 * `dispatchTimestamps`/`circuitBreakerUntil` fields below for the full
 * rationale: this is a pure safety net for a bug class that has never been
 * observed, not a tuning knob for normal operation. 5 dispatches within 10s
 * is already far beyond anything a real conversation could produce (each
 * one requires real speech plus a stability wait), so this window is
 * deliberately generous — it only exists to catch a genuine runaway, not to
 * throttle legitimate back-to-back questions.
 */
export const CIRCUIT_BREAKER_WINDOW_MS = 10_000;
export const CIRCUIT_BREAKER_MAX_DISPATCHES = 5;
/** How long the breaker stays open once tripped — long enough that a transient bug's storm has certainly ended, short enough that a real false trip self-heals inside one meeting. */
export const CIRCUIT_BREAKER_COOLDOWN_MS = 30_000;
/**
 * Extra quiet time granted, ONCE per candidate key, when the commit stoppage
 * finds the text still trailing off (see `looksIncomplete`). Extends past
 * STABILITY_MS rather than committing and answering the first half of a
 * still-forming question, then delivering a second, different answer for the
 * continuation once it arrives — which is indistinguishable, from the user's
 * seat, from "the answer randomly changed." Applied at most once per key so a
 * candidate that genuinely trails off forever (rare) still resolves rather
 * than waiting indefinitely.
 */
export const INCOMPLETE_EXTRA_WAIT_MS = 1500;
/**
 * Debounce for the candidate-uncertainty path, mirroring STABILITY_MS
 * (900ms). Was left at the old 1200ms when STABILITY_MS was reverted
 * earlier tonight — same "should trigger immediately" complaint applies
 * here too, and there's no reason candidate feedback should lag interviewer
 * feedback by 300ms extra.
 */
export const CANDIDATE_STABILITY_MS = 900;
/**
 * How recently the last answer must have been delivered for a new stoppage
 * to be considered a CONTINUATION of it rather than a fresh question (2026-
 * 09-28, user report: an early/premature answer to a still-forming question,
 * followed by the interviewer finishing that same question, was re-judged
 * from scratch and produced a whole new, differently-worded answer instead
 * of extending the one already on screen). 12s is generous enough to cover
 * a real pause mid-thought without being so wide it catches a genuinely new,
 * unrelated question that happens to start with similar words.
 */
export const CONTINUATION_MAX_GAP_MS = 12_000;
/**
 * INVESTIGATED AND REJECTED (2026-09-28): keeping `pending` populated after
 * dispatch, so a fast follow-up final stitches onto the just-answered
 * question instead of being judged in isolation. The concern was that a bare
 * elaboration clause ("...specifically when there's no lock available")
 * doesn't read as a question alone and could be silently dropped by the
 * judge.
 *
 * Measured before shipping: (1) the judge and the downstream WhatToAnswerLLM
 * pipeline both already receive `recentTurns`/session history independent of
 * `pending` — a live test confirmed an isolated bare fragment gets correctly
 * resolved into a coherent, connected answer without any stitching, via
 * conversation-state.ts's follow-up resolution. (2) A real regression: any
 * new, UNRELATED utterance arriving inside the stitch window got glued onto
 * the stale dispatched text too, corrupting the candidate the judge actually
 * evaluates (broke 'judge yes -> dispatch ... verdicts stand without
 * re-judging' — a wordle question got wrongly re-triggered by an unrelated
 * "New York Times website" remark 3s later, because the stitched text still
 * contained the word "wordle"). A time window alone cannot distinguish
 * "elaborating on X" from "moved on to Y" — only content can, and the
 * content-level resolver already does that correctly downstream. Left as a
 * comment, not a re-implementation, so this isn't re-attempted the same way.
 */

export interface SimpleAutoAnswerHost {
    isEnabled(): boolean;
    isMeetingActive(): boolean;
    meetingGeneration(): number;
    engineAccepting(): boolean;
    /** Hot window for judge context (finalized turns, both speakers). */
    recentTurns(): TranscriptTurn[];
    dispatch(question: AutoAnswerQuestion, options: { reuseSpeculative: boolean }): void | Promise<unknown>;
    /** The judge call (same hook as V3): raw model reply, parsed here. */
    judgeCandidate?(req: JudgeRequest): Promise<string | null>;
    /**
     * Fast, cheap pre-judge gate (electron/intelligence/autoAnswer/JevGate.ts,
     * TypeSafe's Jev API, ~250-350ms measured) consulted on the COMMIT pass
     * ONLY — never on the early pass, which must stay fully synchronous and
     * non-blocking. AUGMENTS, never replaces: each field is used only when
     * Jev itself is confident, and every existing heuristic (looksIncomplete,
     * the prefix-match continuation check) remains the fallback when this
     * hook is absent (every existing test) or returns nulls (unavailable,
     * timed out, or not confident enough). Must never throw/reject in a way
     * that escapes — onStoppage treats any rejection as NULL_JEV_GATE.
     */
    jevGate?(req: {
        candidateText: string;
        /** Both speakers — a turn_state/continuation judgment from the isolated utterance alone can't tell a real follow-up from nonsense. */
        recentTurns: TranscriptTurn[];
        lastAnsweredText: string | null;
    }): Promise<JevGateResult>;
    /** Key the engine's speculative cache to this candidate. */
    noteCandidate?(questionId: string, candidateGeneration: number): void;
    /** What the engine currently holds speculatively, for keyed reuse. */
    speculativeSnapshot?(): { questionId: string | null; text: string | null };
    /** Start the answer WHILE the judge decides (see PREFETCH_MIN_ANSWERABILITY). */
    prefetchAnswer?(questionId: string, text: string): void;
    /**
     * The judge decided THIS prefetched candidate will never be used (a
     * timeout/error, an unparseable reply with no fallback, or a real
     * negative/below-floor verdict) — release its speculative slot NOW
     * rather than leaving it to occupy the engine's one speculative slot
     * until its own natural expiry (2026-09-28, live session: a judge
     * timeout on one turn held the slot long enough to deny the very next,
     * genuinely answerable turn its own prefetch head start, forcing it to
     * generate cold instead of adopting a warm stream). A no-op if this
     * questionId is no longer the one currently held (already superseded by
     * a newer prefetch) — never clears state a NEWER candidate now owns.
     */
    abandonSpeculative?(questionId: string): void;
    modeName?(): string | null;
    telemetry?(event: AutoAnswerTelemetryEvent): void;
    log?(line: string): void;
    /**
     * DEV-ONLY content trace: the exact words the judge is ruling on, and what
     * it ruled. Telemetry and `log` carry lengths and reasons only, by
     * construction, which left one question unanswerable from a real run —
     * *which part of the speech was judged?*
     *
     * The engine never decides whether this is safe: the host supplies the
     * hook only while the Context-Intelligence content gate is open (dev build
     * AND verbose AND the explicit env opt-in), so a packaged build has no
     * hook at all.
     */
    logContent?(label: string, text: string): void;
}

/**
 * Trigger-side stage log (2026-09, latency debugging): SimpleAutoAnswer had
 * telemetry (`emit`) but nothing printed to the console, so a MEASURE_LATENCY
 * trace only ever showed the generation side (LLMHelper.stream) starting at
 * some unexplained offset — the wait-for-quiet + judge time before dispatch
 * was invisible. Gated identically to LLMHelper's `_stage`/`_measure` so one
 * env var shows the WHOLE chain: interviewer stops -> judged -> dispatched ->
 * (LLMHelper stages) -> first token.
 */
const _measure = (() => { try { return process.env.MEASURE_LATENCY === 'true' || process.env.PI_LATENCY_TRACE === 'true'; } catch { return false; } })();
function _atrace(line: string): void { if (_measure) console.log(`[AutoAnswer:trace] ${line}`); }

export class SimpleAutoAnswerEngine {
    private pending: Array<{ text: string; at: number; speaker?: string; glueNext?: boolean }> = [];
    /** Latest interviewer interim — the evidence for whether a final cut a word in half. */
    private lastInterviewerInterim = '';
    /** speakerId per interviewer final, when the STT diarizes. Keyed by normalized text. */
    private speakerByTurn = new Map<string, string>();
    private timer: ClockTimer | null = null;
    /** Fires EARLY_JUDGE_MS after the interviewer's last word: asks, never commits. */
    private earlyTimer: ClockTimer | null = null;
    /** Last interviewer text event of any kind — the commit clock. */
    private lastInterviewerAt = 0;
    private retryTimer: ClockTimer | null = null;
    private judgeSeq = 0;
    private sequence = 0;
    private lastJudgedKey = '';
    private lastAnsweredText: string | null = null;
    /** id/timestamp of the last DELIVERED answer, for continuation detection (see CONTINUATION_MAX_GAP_MS). */
    private lastAnsweredQuestionId: string | null = null;
    private lastAnsweredAt = 0;
    /** The automatic answer currently inside its feedback window. */
    private feedbackPending: { id: string; at: number; act: AutoAnswerQuestion['dialogueAct']; answerability: number } | null = null;
    private feedbackTimer: ClockTimer | null = null;
    /** When the last prefetch fired, for PREFETCH_MIN_INTERVAL_MS pacing. */
    private lastPrefetchAt: number | null = null;
    /** A dispatch waiting on a busy engine, so onEngineIdle can wake it immediately. */
    private parkedAttempt: (() => void) | null = null;
    /**
     * Circuit breaker (2026-09, explicit "disaster recovery" request): a
     * pure safety net, not a behavior change — in ANY normal conversation
     * this can never trip (a real question requires actual speech plus
     * STABILITY_MS of quiet before it even reaches dispatch, so 5 genuine
     * dispatches inside 10s is not humanly producible). It exists purely to
     * catch a future bug class this engine has no other defense against: a
     * runaway loop that keeps calling dispatch() far faster than any real
     * conversation could, which could otherwise pile up overlapping/stacked
     * generations. Timestamps of the last few real dispatches, oldest first.
     */
    private dispatchTimestamps: number[] = [];
    /** Set to a future clock time while the breaker is open; dispatch() is refused until then. */
    private circuitBreakerUntil = 0;
    /** A positive verdict superseded by still-arriving transcript — see HELD_MAX_AGE_MS. */
    private held: {
        id: string; key: string; text: string;
        answerability: number; act: AutoAnswerQuestion['dialogueAct']; at: number;
    } | null = null;
    /** Punctuation provenance of the latest interviewer final ('provider' family = a missing '?' means something). */
    private punctuationGuaranteed = false;
    /** What last bumped judgeSeq, so a discarded verdict can say what killed it. */
    private judgeSeqCause: NonNullable<AutoAnswerTelemetryEvent['supersededBy']> | null = null;
    private thresholds: AutoAnswerThresholds;
    /** Candidate key already granted its one INCOMPLETE_EXTRA_WAIT_MS extension — see the constant's note. */
    private incompleteExtendedKey: string | null = null;
    /**
     * The candidate-uncertainty path's own pending utterances and debounce
     * timer — deliberately separate from `pending`/`timer` so it can never
     * merge with or disrupt interviewer-side state. An ARRAY (fixed
     * 2026-09-28): the candidate can speak several FINAL segments before the
     * debounce fires — STT providers commonly cut finals at clause
     * boundaries — and a single `{text, at}` slot was overwriting itself on
     * every final, so only the LAST fragment of a longer utterance ever
     * reached the judge ("should I use a hashmap here, since the array isn't
     * sorted" arriving as two finals judged only "since the array isn't
     * sorted"). Accumulate like `pending` does and join the same way.
     */
    private candidateParts: { text: string; at: number }[] = [];
    /** Latest candidate interim when the provider never finalized it — see onCandidateStoppage's fallback. */
    private lastCandidateInterim = '';
    private lastCandidateInterimAt = 0;
    /** The last raw segment text actually processed (final OR interim), for
     *  the duplicate-re-send guard just below (2026-10-22, live bug: the
     *  timer was re-arming on EVERY ingest call unconditionally, so a
     *  provider re-sending an unchanged interim/final — observed live,
     *  roughly once a second, hours after the user had stopped talking —
     *  kept perpetually resetting the debounce and re-firing Jev on stale
     *  text, with no real new speech involved at all). */
    private lastCandidateRawText = '';
    private candidateTimer: ClockTimer | null = null;
    /**
     * An in-flight (or already-resolved) Jev gate call for THIS candidate key.
     * Kicked off on whichever pass reaches it first (usually the early pass,
     * ~780ms before the commit pass needs it) so the commit pass's await
     * resolves near-instantly instead of paying the full ~300ms itself.
     * Keyed so a changed candidate never reuses a stale call's answer.
     */
    private pendingJevGate: { key: string; promise: Promise<JevGateResult> } | null = null;

    constructor(
        private readonly host: SimpleAutoAnswerHost,
        private readonly clock: Clock = systemClock,
        thresholds: AutoAnswerThresholds = DEFAULT_THRESHOLDS,
    ) {
        this.thresholds = thresholds;
    }

    setThresholds(t: AutoAnswerThresholds): void { this.thresholds = t; }

    /**
     * Is the interviewer's utterance still forming — final segments already
     * pending, not yet judged/dispatched? (2026-09-28, audio/visual
     * coordination request.) Lets an INDEPENDENT trigger source (the
     * screen-only auto-answer in main.ts) defer to a spoken question that's
     * actively being asked right now, rather than racing ahead and
     * answering the screen while the real, more specific question is still
     * being spoken. Read-only — never mutates engine state.
     */
    hasPendingInterviewerSpeech(): boolean { return this.pending.length > 0; }

    /** Every supersede goes through here so the telemetry can name the cause. */
    private bumpJudgeSeq(cause: NonNullable<AutoAnswerTelemetryEvent['supersededBy']>): void {
        this.judgeSeq++;
        this.judgeSeqCause = cause;
    }

    onMeetingStart(): void { this.reset(); }
    onMeetingStop(): void { this.reset(); }
    /**
     * The engine went idle. A dispatch parked behind it should go NOW rather
     * than wait out the rest of its 500 ms poll — measured on a real interview,
     * the poll was adding most of a second on top of an already 6-second wait.
     */
    onEngineIdle(): void {
        const parked = this.parkedAttempt;
        if (!parked) return;
        this.clearRetry();
        parked();
    }

    /** Provider says the interviewer's turn ended: confirm the stop sooner. */
    onProviderEndpoint(): void {
        if (!this.host.isEnabled() || this.pending.length === 0) return;
        this.arm(ENDPOINT_CONFIRM_MS);
    }

    ingest(segment: TranscriptSegment & { speaker: string; final: boolean }): void {
        if (!this.host.isEnabled() || !this.host.isMeetingActive()) return;
        const text = (segment.text ?? '').trim();
        const now = this.clock.now();

        if (segment.speaker === 'interviewer') {
            if (!segment.final) {
                // Still talking: every interim pushes the stoppage out — and
                // supersedes any in-flight verdict (review 2026-08-25: a
                // verdict resolving after the interviewer RESUMED must not
                // dispatch mid-sentence; the next stoppage re-judges).
                if (this.pending.length > 0 || text) {
                    if (text) {
                        this.bumpJudgeSeq('interim');
                        this.lastInterviewerAt = now;
                        this.lastInterviewerInterim = text;
                    }
                    this.arm(STABILITY_MS);
                }
                return;
            }
            if (!text) return;
            this.punctuationGuaranteed = (segment as { punctuationSource?: string }).punctuationSource === 'provider' ||
                (segment as { punctuationSource?: string }).punctuationSource === 'provider_final';
            const speaker = (segment as { speakerId?: string }).speakerId;
            if (speaker) {
                this.speakerByTurn.set(normalizeForCompare(text), speaker);
                if (this.speakerByTurn.size > 64) {
                    const oldest = this.speakerByTurn.keys().next().value;
                    if (oldest !== undefined) this.speakerByTurn.delete(oldest);
                }
            }
            // Decide the seam NOW: the interim this final was cut from is still
            // in hand, and it is gone as soon as the next one arrives.
            const glueNext = isMidWordCut(text, this.lastInterviewerInterim);
            this.lastInterviewerInterim = '';
            this.pending.push({ text, at: now, speaker, glueNext });
            this.bumpJudgeSeq('final');  // supersede any in-flight verdict: it judged less than this
            this.lastInterviewerAt = now;
            this.arm(STABILITY_MS);
            return;
        }

        // ── user (candidate) channel: MOSTLY INERT (user decision 2026-09-03) ──
        // The user starts answering as soon as the question lands. Their
        // speech must not cancel the stream, clear the candidate, or drop a
        // parked / deferred verdict — the answer is wanted precisely while
        // they are talking. This branch does none of that: it debounces every
        // FINAL candidate utterance on its own timer, never touching
        // `pending`/`timer`, and lets the JUDGE decide whether it's genuine
        // confirmation-seeking worth a suggested response (2026-09-28: "regex
        // not required, let's have AI as a judge" — replaced
        // CANDIDATE_UNCERTAINTY_RE, which only recognized a fixed list of
        // phrasings, with buildCandidateJudgePrompt's own dedicated framing,
        // the same way the interviewer channel is judged rather than
        // pattern-matched). A cheap word-count floor stays, matching the
        // interviewer channel's own cost discipline — a single word is never
        // worth a judge call either way.
        if (!text) return;
        if (text.split(/\s+/).filter(Boolean).length < 2) return;
        // DUPLICATE RE-SEND GUARD (2026-10-22, live bug): a provider re-
        // sending the exact same segment text (an unchanged interim
        // "keepalive", or a duplicate final) must NOT be treated as new
        // speech — it previously re-armed the timer unconditionally below,
        // so a repeating duplicate perpetually reset the debounce and kept
        // re-firing Jev on stale, already-judged text, confirmed live with
        // zero genuinely new speech between repeats. A real continuation
        // always differs by at least the words added since the last chunk,
        // so an EXACT match this strict only ever rejects true duplicates.
        if (text === this.lastCandidateRawText) return;
        this.lastCandidateRawText = text;
        // PROVIDER NEVER FINALIZED (2026-09-28, same root cause and fix as
        // onStoppage's interviewer-side one): arm/re-arm the debounce on
        // EVERY candidate text update, final or not, and track the latest
        // interim so the timer firing (our own utterance boundary) has
        // something to act on even when the provider's `final` never comes.
        // Previously this branch did nothing at all on an interim — worse
        // than the interviewer path, which at least re-armed its timer.
        if (segment.final) {
            this.candidateParts.push({ text, at: now });
            this.lastCandidateInterim = '';
        } else {
            this.lastCandidateInterim = text;
            this.lastCandidateInterimAt = now;
        }
        if (this.candidateTimer) this.clock.clearTimeout(this.candidateTimer);
        this.candidateTimer = this.clock.setTimeout(() => {
            this.candidateTimer = null;
            this.onCandidateStoppage();
        }, CANDIDATE_STABILITY_MS);
    }

    /**
     * Commit point for the candidate-uncertainty path. Deliberately yields to
     * an interviewer question still forming — the interviewer's own turn
     * always takes precedence.
     *
     * "Still forming" is `this.timer !== null` (the interviewer stoppage
     * timer is armed), NOT `pending.length > 0` (fixed 2026-09-28: `pending`
     * is only cleared on a successful DISPATCH — see `deliver()` — so any
     * interviewer utterance that gets judged "no" or ignored, which is most
     * ordinary speech, left stale entries sitting in `pending` for up to
     * PENDING_MAX_AGE_MS = 90s with no re-check until the interviewer spoke
     * again. That made this guard true almost continuously in a real
     * conversation, silently dropping nearly every candidate-directed
     * stoppage. The armed timer is a live, self-clearing signal of "the
     * interviewer is actively mid-utterance right now" instead.)
     */
    private async onCandidateStoppage(): Promise<void> {
        if (!this.host.isEnabled() || !this.host.isMeetingActive()) return;
        const parts = this.candidateParts;
        this.candidateParts = [];
        // PROVIDER NEVER FINALIZED fallback (2026-09-28) — see the matching
        // comment on onStoppage's interviewer-side version for the full
        // rationale. Only when there were no real finals at all (`parts`
        // empty): a genuine final always wins over stale interim text.
        if (parts.length === 0 && this.lastCandidateInterim) {
            parts.push({ text: this.lastCandidateInterim, at: this.lastCandidateInterimAt });
            this.lastCandidateInterim = '';
        }
        if (parts.length === 0 || this.timer !== null) return;
        const candidate = joinTranscriptParts(parts).trim();
        if (!candidate) return;
        const key = normalizeForCompare(candidate);
        if (key === this.lastJudgedKey) return;
        if (this.lastAnsweredText && normalizeForCompare(this.lastAnsweredText) === key) return;

        const now = this.clock.now();

        // Jev continuation check (2026-10-21, user: "the answer keeps getting
        // reset again and again... just with pure new answers being added" —
        // this path used to go straight to consult() with NO jevGate call at
        // all, unlike onStoppage's interviewer-side version. Every debounced
        // chunk of the CANDIDATE'S OWN continuous speech (a pause every
        // CANDIDATE_STABILITY_MS) was therefore judged as a brand-new,
        // disconnected question and fired its own complete fresh answer,
        // visibly replacing whatever was already on screen every ~1-2s while
        // the user was simply still talking through one explanation. Same
        // one-source-of-truth rule as onStoppage: Jev's continuation verdict
        // wins when confident and recent (CONTINUATION_MAX_GAP_MS); a prefix
        // match is the fallback for when Jev is unconfigured/unavailable.
        const jevPromise = this.getJevGatePromise(candidate, key);
        let jev: JevGateResult = NULL_JEV_GATE;
        if (jevPromise) {
            jev = await jevPromise;
            _atrace(`${key.slice(0, 24)} candidate jev gate (${jev.latencyMs}ms): turnState=${jev.turnState} continuation=${jev.continuation} hasNewInfo=${jev.hasNewInfo}`);
        }
        if (jev.turnState === 'not_answerable') {
            this.emit({ name: 'auto_answer_ignored', skipReason: 'backchannel', candidateWordCount: candidate.split(/\s+/).filter(Boolean).length });
            return;
        }
        let continuationOf: string | null = null;
        const withinContinuationWindow = Boolean(this.lastAnsweredQuestionId && this.lastAnsweredText
            && now - this.lastAnsweredAt <= CONTINUATION_MAX_GAP_MS);
        if (withinContinuationWindow && jev.continuation !== null) {
            continuationOf = jev.continuation === 'continuation' ? this.lastAnsweredQuestionId : null;
        } else if (withinContinuationWindow) {
            const priorKey = normalizeForCompare(this.lastAnsweredText as string);
            if (priorKey.length > 0 && key.length > priorKey.length && key.startsWith(priorKey)) {
                continuationOf = this.lastAnsweredQuestionId;
            }
        }

        // An answer already stands for this: never regenerate (2026-10-22,
        // user: "if the answer is already given... I think it gets
        // triggered when the candidate talks" — confirmed scope: "yes" to
        // skip entirely, not just mark-and-regenerate). Flagging this as a
        // continuation (above) used to still fall through to a FULL fresh
        // generation, "instructed to stay consistent" with the prior answer
        // — which produced a complete rewrite, worded slightly differently,
        // that replaced the one already on screen every time the candidate
        // paused mid-explanation. The fix is to not generate at all here:
        // continuing to talk about an already-answered question is not new
        // information that needs a new answer. `lastJudgedKey` is still
        // updated so this exact text never re-reaches this point again.
        // Only skip regeneration when continuing AND nothing new was added
        // (2026-10-22 follow-up): hasNewInfo===false is the low-bar "pure
        // restatement" signal; null (Jev unsure/unavailable) must NOT skip.
        if (continuationOf && jev.hasNewInfo === false) {
            this.lastJudgedKey = key;
            this.emit({ name: 'auto_answer_ignored', skipReason: 'duplicate', candidateWordCount: candidate.split(/\s+/).filter(Boolean).length });
            this.host.logContent?.('candidate continuation with no new info — not regenerating', candidate);
            return;
        }

        const id = `${this.host.meetingGeneration()}-c${++this.sequence}`;
        this.emit({
            name: 'auto_answer_candidate', questionId: id,
            candidateWordCount: candidate.split(/\s+/).filter(Boolean).length,
            endpointSource: 'quiet_window',
        });
        this.lastJudgedKey = key;
        this.host.logContent?.(`judging (candidate-directed) ${id}`, candidate);
        _atrace(`${id} candidate-uncertainty fired — sending to judge`);
        this.host.noteCandidate?.(id, this.sequence);
        this.maybePrefetch(id, candidate, now);
        void this.consult(id, candidate, now, false, 'candidate', continuationOf);
    }

    // ── the stoppage ──────────────────────────────────────────────────────

    private arm(ms: number): void {
        this.disarm();
        this.timer = this.clock.setTimeout(() => { this.timer = null; void this.onStoppage(false); }, ms);
        // The early ASK rides the same re-arm, so continuing speech pushes it
        // out exactly as it pushes out the commit.
        const early = Math.min(EARLY_JUDGE_MS, ms);
        this.earlyTimer = this.clock.setTimeout(() => { this.earlyTimer = null; void this.onStoppage(true); }, early);
    }

    /**
     * Start (or reuse) the Jev gate call for this exact candidate key.
     * Fire-and-forget by design — the EARLY pass calls this but never
     * awaits it, so it never blocks the early pass's own synchronous path.
     * By the time the COMMIT pass reaches the same key ~780ms later
     * (STABILITY_MS - EARLY_JUDGE_MS), this is usually already resolved.
     * Returns null (not a pending promise) whenever `host.jevGate` is
     * absent — the ONLY signal onStoppage uses to decide whether to await
     * anything at all, which is what keeps it synchronous for every
     * existing test and for production until this is wired up.
     */
    private getJevGatePromise(candidate: string, key: string): Promise<JevGateResult> | null {
        if (!this.host.jevGate) return null;
        if (this.pendingJevGate?.key === key) return this.pendingJevGate.promise;
        let promise: Promise<JevGateResult>;
        try {
            promise = this.host.jevGate({ candidateText: candidate, recentTurns: this.host.recentTurns(), lastAnsweredText: this.lastAnsweredText })
                .catch((): JevGateResult => NULL_JEV_GATE);
        } catch {
            promise = Promise.resolve(NULL_JEV_GATE);
        }
        this.pendingJevGate = { key, promise };
        return promise;
    }

    private disarm(): void {
        if (this.timer !== null) { this.clock.clearTimeout(this.timer); this.timer = null; }
        if (this.earlyTimer !== null) { this.clock.clearTimeout(this.earlyTimer); this.earlyTimer = null; }
    }

    private async onStoppage(early: boolean): Promise<void> {
        if (!this.host.isEnabled() || !this.host.isMeetingActive()) return;
        const now = this.clock.now();
        this.pending = this.pending.filter(p => now - p.at <= PENDING_MAX_AGE_MS);
        // PROVIDER NEVER FINALIZED (2026-09-28, user: "I have built this
        // utterance boundaries myself in SimpleAutoAnswer" — this quiet-timer
        // IS the boundary; it must not still defer to the provider's own
        // `final` flag underneath it). `pending` is only ever pushed to from
        // ingest()'s `segment.final` branch — a provider that sits silent for
        // an entire utterance without ever setting `final` (live-confirmed:
        // Google STT, a whole session, zero finals on either channel) leaves
        // `pending` permanently empty even though THIS timer — armed and
        // re-armed on every interim, exactly like the final path — correctly
        // fired the instant the interims stopped arriving. Promote the
        // accumulated interim text to a synthetic final so a provider that
        // never finalizes doesn't leave automatic answering permanently
        // inert. Commit-pass only (`!early`): the early pass (120ms) is a
        // speculative judge head-start whose verdict gets HELD until this
        // real commit point anyway, and pushing here on BOTH passes would
        // double-push if a genuine final for the same text then arrived
        // between them.
        if (this.pending.length === 0 && !early && this.lastInterviewerInterim) {
            this.pending.push({ text: this.lastInterviewerInterim, at: this.lastInterviewerAt || now });
            this.lastInterviewerInterim = '';
        }
        if (this.pending.length === 0) return;
        const candidate = joinTranscriptParts(this.pending);
        const key = normalizeForCompare(candidate);
        const words = candidate.split(/\s+/).filter(Boolean).length;

        // A verdict this candidate already earned, deferred because transcript
        // kept arriving. Checked BEFORE the lastJudgedKey return: an INTERIM
        // supersede leaves the candidate byte-identical, so that return would
        // otherwise swallow the very case this exists for.
        const heldReady = this.applicableHeld(key, now);
        if (heldReady) {
            this.held = null;
            this.lastJudgedKey = key;
            this.emit({
                name: 'auto_answer_judged', questionId: heldReady.id, judgeOutcome: 'held_applied',
                judgeMs: now - heldReady.at, dialogueAct: heldReady.act, answerability: heldReady.answerability,
            });
            this.host.log?.(`[AutoAnswer:simple] applying the deferred verdict for ${heldReady.id}`);
            this.host.logContent?.(`deferred verdict applied ${heldReady.id} (a=${heldReady.answerability})`, heldReady.text);
            this.deliver(heldReady.id, heldReady.text, heldReady.answerability, heldReady.act, now);
            return;
        }

        if (key === this.lastJudgedKey) return;                     // verdict already stands
        if (this.lastAnsweredText && normalizeForCompare(this.lastAnsweredText) === key) {
            this.emit({ name: 'auto_answer_ignored', skipReason: 'duplicate' });
            return;
        }

        // Jev gate (electron/intelligence/autoAnswer/JevGate.ts): started on
        // whichever pass reaches this point first, AWAITED on the commit pass
        // only. `early` never awaits — it stays fully synchronous exactly as
        // before, it just kicks the call off in the background so the commit
        // pass ~780ms later finds it already resolved. When `host.jevGate` is
        // absent (every existing test, and production until a key is
        // configured) `jevPromise` is null and this `if` is false, so NO
        // await is ever reached on EITHER pass — behavior is byte-for-byte
        // the old heuristics-only path.
        const jevPromise = this.getJevGatePromise(candidate, key);
        let jev: JevGateResult = NULL_JEV_GATE;
        if (!early && jevPromise) {
            jev = await jevPromise;
            _atrace(`jev gate (${jev.latencyMs}ms): turnState=${jev.turnState} continuation=${jev.continuation}`);
        }

        // Jev's turn_state REPLACES the old tooShort/USER_BACKCHANNEL regex
        // pair when it has an opinion — one source of truth instead of two
        // parallel heuristics that could disagree (user, 2026-10-21: "one
        // flag", "remove that entire thread"). The regexes are the fallback
        // ONLY for when Jev is unconfigured/unavailable/unsure (`turnState
        // === null`) — never run alongside a confident Jev verdict.
        if (jev.turnState === 'not_answerable') {
            this.emit({ name: 'auto_answer_ignored', skipReason: 'backchannel', candidateWordCount: words });
            return;
        }
        if (jev.turnState === null) {
            // A short candidate waits for more speech unless it already looks
            // like a question: a literal '?' (always positive evidence) or an
            // interrogative lead (which needs no punctuation, per the
            // punctuationProvenance absence-is-NEUTRAL contract).
            const tooShort = words < MIN_NEW_WORDS && !candidate.includes('?') && !FALLBACK_INTERROGATIVE.test(candidate);
            if (tooShort) {
                this.emit({ name: 'auto_answer_ignored', skipReason: 'incomplete', candidateWordCount: words });
                return;
            }
            if (USER_BACKCHANNEL.test(candidate)) {
                this.emit({ name: 'auto_answer_ignored', skipReason: 'backchannel', candidateWordCount: words });
                return;
            }
        }

        // Continuation of the last answered question: the interviewer was
        // still completing an utterance an earlier commit already answered
        // (early/premature commit, or they simply kept elaborating), rather
        // than asking something new. Jev is the PRIMARY signal when
        // confident — unlike the prefix-match fallback, it catches a
        // continuation that is not a literal textual prefix (STT
        // re-transcription drift, a rephrased elaboration). Still bounded by
        // CONTINUATION_MAX_GAP_MS either way, so a confident Jev call long
        // after the gap never glues two unrelated questions together.
        let continuationOf: string | null = null;
        const withinContinuationWindow = Boolean(this.lastAnsweredQuestionId && this.lastAnsweredText
            && now - this.lastAnsweredAt <= CONTINUATION_MAX_GAP_MS);
        if (withinContinuationWindow && jev.continuation !== null) {
            continuationOf = jev.continuation === 'continuation' ? this.lastAnsweredQuestionId : null;
        } else if (withinContinuationWindow) {
            const priorKey = normalizeForCompare(this.lastAnsweredText as string);
            if (priorKey.length > 0 && key.length > priorKey.length && key.startsWith(priorKey)) {
                continuationOf = this.lastAnsweredQuestionId;
            }
        }
        // Same one-source-of-truth rule as turn_state above: Jev's verdict
        // wins when confident, looksIncomplete() is consulted only when Jev
        // has no opinion. `incompleteExtendedKey`'s one-shot bound exists to
        // cap a GUESS (the regex) so a candidate that never finishes still
        // resolves eventually — only meaningful for a guess, so it only
        // applies when the regex is the one that actually decided this.
        const incomplete = jev.turnState !== null ? jev.turnState === 'incomplete_question' : looksIncomplete(candidate);
        const fromGuess = jev.turnState === null;
        if (!early && incomplete && (!fromGuess || key !== this.incompleteExtendedKey)) {
            if (fromGuess) this.incompleteExtendedKey = key;
            this.emit({ name: 'auto_answer_ignored', skipReason: 'incomplete', candidateWordCount: words });
            this.arm(INCOMPLETE_EXTRA_WAIT_MS);
            return;
        }

        const id = `${this.host.meetingGeneration()}-q${++this.sequence}`;
        this.emit({
            name: 'auto_answer_candidate', questionId: id,
            candidateWordCount: words, endpointSource: 'quiet_window',
        });
        this.lastJudgedKey = key;
        this.host.logContent?.(`judging ${id} (${words}w)`, candidate);
        _atrace(`${id} quiet-window fired (${early ? 'early' : 'commit'}, ${words}w) — sending to judge`);
        // Key any speculation the engine starts on its own interims to THIS
        // candidate, so the dispatch below can claim it by id.
        this.host.noteCandidate?.(id, this.sequence);
        this.maybePrefetch(id, candidate, now);
        void this.consult(id, candidate, now, early, 'interviewer', continuationOf);
    }

    /**
     * The held verdict, if it still applies to this candidate: same text, or
     * the same text plus a little more speech. Anything else (a revision that
     * broke the prefix, a long continuation, an old verdict) is dropped here
     * so the stoppage judges afresh.
     */
    private applicableHeld(key: string, now: number): NonNullable<SimpleAutoAnswerEngine['held']> | null {
        const h = this.held;
        if (!h) return null;
        if (now - h.at > HELD_MAX_AGE_MS) { this.held = null; return null; }
        if (key !== h.key) { this.held = null; return null; }   // see the note on HELD_MAX_AGE_MS
        return h;
    }

    /**
     * Start the answer while the judge is still deciding. Rationed by time, so
     * a declarative task gets the same head start as a question mark — see
     * PREFETCH_MIN_INTERVAL_MS. The engine applies its own guards on top (idle
     * only, never over a live stream or an existing speculation), so this can
     * be optimistic without stacking generations.
     */
    private maybePrefetch(id: string, candidate: string, now: number): void {
        if (!this.host.prefetchAnswer) return;
        if (this.lastPrefetchAt !== null && now - this.lastPrefetchAt < PREFETCH_MIN_INTERVAL_MS) return;
        this.lastPrefetchAt = now;
        try {
            this.host.prefetchAnswer(id, candidate);
        } catch { /* prefetch is an optimisation; never break the pipeline */ }
    }

    private async consult(id: string, candidate: string, committedAt: number, early = false, perspective: 'interviewer' | 'candidate' = 'interviewer', continuationOf: string | null = null): Promise<void> {
        const seq = this.judgeSeq;
        const generation = this.host.meetingGeneration();
        let timer: ClockTimer | null = null;
        let timedOut = false;
        const turns = this.turnsBefore(committedAt);
        const parts = this.pending.map(p => ({ speaker: p.speaker, text: p.text }));
        let raw: string | null = null;
        let outcome: 'verdict' | 'timeout' | 'error' | 'unparseable' | 'absent' = 'verdict';
        if (!this.host.judgeCandidate) {
            outcome = 'absent';
        } else {
            try {
                raw = await Promise.race([
                    this.host.judgeCandidate({
                        candidateText: candidate,
                        recentTurns: turns,
                        speakers: turns.map(t => (t.role === 'interviewer' ? this.speakerByTurn.get(normalizeForCompare(t.text)) : undefined)),
                        candidateParts: parts,
                        modeName: this.host.modeName?.() ?? null,
                        questionId: id,
                        lastAnsweredText: this.lastAnsweredText,
                        perspective,
                    }),
                    new Promise<null>((resolve) => {
                        timer = this.clock.setTimeout(() => { timedOut = true; resolve(null); }, JUDGE_DEADLINE_MS);
                    }),
                ]);
                if (timedOut) outcome = 'timeout';
            } catch {
                outcome = 'error';
            } finally {
                if (timer !== null) this.clock.clearTimeout(timer);
            }
        }
        const judgeMs = this.clock.now() - committedAt;
        // Parse FIRST (it is pure and cheap), so that a verdict about to be
        // discarded still reaches telemetry. Live run 2026-08-25: 25 of 28
        // verdicts were dropped here and the record could not say whether a
        // single one of them had said 'answer'.
        const verdict = outcome === 'verdict' ? parseJudgeVerdict(raw, candidate) : null;
        // Superseded: more interviewer speech arrived, the meeting moved on.
        if (seq !== this.judgeSeq || !this.host.isMeetingActive() || this.host.meetingGeneration() !== generation) {
            this.emit({
                name: 'auto_answer_judged', questionId: id, judgeOutcome: 'stale', judgeMs,
                supersededBy: !this.host.isMeetingActive() ? 'meeting_ended'
                    : this.host.meetingGeneration() !== generation ? 'meeting_reset'
                    : (this.judgeSeqCause ?? undefined),
                ...(verdict ? {
                    judgeIsAsk: verdict.isAsk, judgeDirectedAtUser: verdict.directedAtUser,
                    dialogueAct: verdict.act, answerability: verdict.answerability,
                } : {}),
            });
            this.host.logContent?.(
                `superseded ${id} by ${this.judgeSeqCause ?? 'unknown'} after ${judgeMs}ms`
                + (verdict ? ` — it had said ${verdict.isAsk ? 'ASK' : 'not-ask'} a=${verdict.answerability}` : ''),
                candidate);
            // Unconditional (2026-09-28, live session: "it didn't answer at
            // all, it is just stuck" / "not triggering on my testing" —
            // traced back to THIS branch having no visible-by-default trace
            // at all, unlike the timeout/error/unparseable branch below,
            // which does. A candidate that gets superseded repeatedly before
            // its judge call ever survives long enough to dispatch looks
            // identical to "nothing is happening" without this — the content
            // trace above is gated behind a separate debug flag most users
            // never enable.
            _atrace(`${id} superseded by ${this.judgeSeqCause ?? 'unknown'} after ${judgeMs}ms`
                + (verdict ? ` — verdict was ${verdict.isAsk ? 'ASK' : 'not-ask'} a=${verdict.answerability} (${verdict.answerability > ANSWER_FLOOR ? 'held for next stoppage' : 'discarded, below floor'})` : ' — no verdict (timed out/errored before supersede)'));
            // Defer, don't discard. Only a POSITIVE verdict is held: a silent
            // one must not veto the grown candidate, because the ask may be in
            // the very words that superseded it.
            let heldThisOne = false;
            if (verdict && this.host.isMeetingActive() && this.host.meetingGeneration() === generation) {
                const superseded = routeForVerdict(verdict);
                if (superseded.route === 'evaluate' && superseded.action === 'answer'
                    && superseded.answerability > ANSWER_FLOOR) {
                    this.held = {
                        id, key: normalizeForCompare(candidate),
                        text: superseded.questionText ?? candidate,
                        answerability: superseded.answerability, act: superseded.act, at: this.clock.now(),
                    };
                    heldThisOne = true;
                }
            }
            // Release the speculative slot for a superseded candidate with
            // nothing worth holding — see abandonSpeculative's own doc.
            if (!heldThisOne) this.host.abandonSpeculative?.(id);
            return;
        }
        if (!verdict) {
            if (outcome === 'verdict') outcome = 'unparseable';
            if (outcome !== 'absent') this.emit({ name: 'auto_answer_judged', questionId: id, judgeOutcome: outcome as 'timeout' | 'error' | 'unparseable', judgeMs });
            // A transient judge failure must not silence the question forever
            // (review 2026-08-25): clear the key so the next stoppage retries.
            this.lastJudgedKey = '';
            // Near-legacy fallback: a trailing '?', or — on providers that
            // never guarantee punctuation — an interrogative-led utterance.
            const interrogative = FALLBACK_INTERROGATIVE.test(candidate);
            const willFallbackDispatch = /\?\s*$/.test(candidate) || (!this.punctuationGuaranteed && interrogative);
            // "Just hangs, nothing displayed" (2026-09): this branch previously had
            // NO console-visible trace at all for timeout/error/unparseable outcomes
            // — only a telemetry emit() (not printed) and, IF the fallback below
            // fires, a log line. A candidate that doesn't end in '?' and doesn't open
            // with an interrogative word (common for a multi-sentence question whose
            // LAST clause is a trailing remark, e.g. "...documents? All right.") gets
            // NO fallback and therefore NO output whatsoever — indistinguishable from
            // the judge call still being in flight. Trace unconditionally so a
            // timeout/error is visibly different from "still waiting".
            _atrace(`${id} judge ${outcome} after ${judgeMs}ms — ${willFallbackDispatch ? 'fallback dispatch (trailing ? or interrogative lead)' : 'NO fallback (silently dropped — candidate has neither a trailing ? nor an interrogative lead)'}`);
            if (willFallbackDispatch) {
                this.host.log?.(`[AutoAnswer:simple] judge ${outcome} — fallback dispatch`);
                this.deliver(id, candidate, 0.9, 'general_question', committedAt);
            } else {
                // Nothing will adopt this prefetch — free it now rather than
                // waiting out its own expiry (see abandonSpeculative's doc).
                this.host.abandonSpeculative?.(id);
            }
            return;
        }
        this.emit({
            name: 'auto_answer_judged', questionId: id, judgeOutcome: 'verdict', judgeMs,
            judgeIsAsk: verdict.isAsk, judgeDirectedAtUser: verdict.directedAtUser,
            dialogueAct: verdict.act, answerability: verdict.answerability,
        });
        _atrace(`${id} judge verdict in ${judgeMs}ms — isAsk=${verdict.isAsk} act=${verdict.act} answerability=${verdict.answerability}`);
        const route = routeForVerdict(verdict);
        this.host.logContent?.(
            `verdict ${id} → ${route.route === 'evaluate' ? route.action : route.route}`
            + ` (${verdict.act}, a=${verdict.answerability}, ${judgeMs}ms)`,
            route.route === 'evaluate' ? (route.questionText ?? candidate) : candidate);
        if (route.route !== 'evaluate') {
            const reason = route.route === 'wait_incomplete' ? 'incomplete' : route.reason;
            this.emit({ name: 'auto_answer_ignored', questionId: id, skipReason: reason, dialogueAct: verdict.act, answerability: verdict.answerability });
            if (route.route === 'wait_incomplete') this.lastJudgedKey = '';   // more speech may finish it → re-judge then
            this.host.abandonSpeculative?.(id);
            return;
        }
        const text = route.questionText ?? candidate;
        // Answer or nothing. The judge decides, and the only number left in
        // the decision is ANSWER_FLOOR — the per-mode bars no longer gate a
        // dispatch, because the thing they used to demote to (the offer card)
        // is gone.
        if (route.action === 'answer' && route.answerability > ANSWER_FLOOR) {
            // An EARLY verdict was asked after EARLY_JUDGE_MS of quiet, which
            // is not enough to call the turn over. If the judge happened to be
            // fast enough that STABILITY_MS has still not elapsed, hold the
            // verdict — the commit timer is already armed and will apply it —
            // rather than answering into a breath. Usually the ~1.3 s judge has
            // outlasted the window on its own and this commits immediately.
            if (early && this.clock.now() - this.lastInterviewerAt < STABILITY_MS) {
                this.held = { id, key: normalizeForCompare(candidate), text, answerability: route.answerability, act: route.act, at: this.clock.now() };
                return;
            }
            this.deliver(id, text, route.answerability, route.act, committedAt, continuationOf);
        } else {
            this.emit({ name: 'auto_answer_ignored', questionId: id, skipReason: 'low_answerability', answerability: route.answerability });
            this.host.abandonSpeculative?.(id);
        }
    }

    /** Dispatch now, or retry while the engine is busy — woken early by onEngineIdle. */
    private deliver(id: string, text: string, answerability: number, act: AutoAnswerQuestion['dialogueAct'], committedAt: number, continuationOf: string | null = null): void {
        const deadline = this.clock.now() + RETRY_TTL_MS;
        const seqAtDeliver = this.judgeSeq;
        const attempt = () => {
            if (!this.host.isMeetingActive() || this.judgeSeq !== seqAtDeliver) {
                // Live session 2026-09-03 (13-q6): a verdict of 1.0 was parked
                // behind the engine's own prefetch, the next candidate bumped
                // the sequence, and this branch exited with nothing — no
                // telemetry, no log, no answer. A park was armed, so its death
                // is an outcome and must be reported like every other one.
                // Identity, not mere presence: deliver() arms a new retry timer
                // without clearing the previous one, so a stale attempt closure
                // can still fire while a NEWER, still-valid dispatch holds the
                // park. Nulling that one here would cost it its onEngineIdle
                // fast-wake and mis-attribute the drop to the wrong question.
                const wasParked = this.parkedAttempt === attempt;
                if (wasParked) this.parkedAttempt = null;
                if (wasParked) {
                    const reason = this.host.isMeetingActive() ? 'superseded_while_parked' : 'meeting_inactive';
                    this.host.log?.(`[AutoAnswer:simple] parked dispatch for ${id} dropped: ${reason}${reason === 'superseded_while_parked' ? ` (by ${this.judgeSeqCause ?? 'unknown'})` : ''}`);
                    this.emit({ name: 'auto_answer_ignored', questionId: id, skipReason: reason, answerability });
                }
                return;
            }
            if (!this.host.engineAccepting()) {
                if (this.clock.now() >= deadline) {
                    this.parkedAttempt = null;
                    this.emit({ name: 'auto_answer_ignored', questionId: id, skipReason: 'engine_busy_or_cooling' });
                    return;
                }
                this.parkedAttempt = attempt;
                this.retryTimer = this.clock.setTimeout(attempt, RETRY_MS);
                return;
            }
            // Circuit breaker (see CIRCUIT_BREAKER_* constants and the
            // dispatchTimestamps field for the full rationale): checked here,
            // the actual dispatch chokepoint, so it catches a runaway
            // regardless of which path fed it — judge verdict, fallback
            // dispatch, or a held/superseded verdict re-applying.
            const now = this.clock.now();
            if (now < this.circuitBreakerUntil) {
                this.parkedAttempt = null;
                this.host.log?.(`[AutoAnswer:simple] CIRCUIT BREAKER OPEN — dropping dispatch for ${id} (reopens in ${Math.ceil((this.circuitBreakerUntil - now) / 1000)}s)`);
                this.emit({ name: 'auto_answer_ignored', questionId: id, skipReason: 'circuit_breaker_open', answerability });
                return;
            }
            this.dispatchTimestamps.push(now);
            this.dispatchTimestamps = this.dispatchTimestamps.filter((t) => now - t <= CIRCUIT_BREAKER_WINDOW_MS);
            if (this.dispatchTimestamps.length > CIRCUIT_BREAKER_MAX_DISPATCHES) {
                this.circuitBreakerUntil = now + CIRCUIT_BREAKER_COOLDOWN_MS;
                this.dispatchTimestamps = [];
                this.parkedAttempt = null;
                console.error(
                    `[AutoAnswer:simple] CIRCUIT BREAKER TRIPPED — ${CIRCUIT_BREAKER_MAX_DISPATCHES + 1} dispatches within ${CIRCUIT_BREAKER_WINDOW_MS}ms `
                    + `(not humanly possible from real conversation — this indicates a runaway loop). `
                    + `Pausing auto-answer for ${CIRCUIT_BREAKER_COOLDOWN_MS / 1000}s rather than let it keep firing.`
                );
                this.emit({ name: 'auto_answer_ignored', questionId: id, skipReason: 'circuit_breaker_tripped', answerability });
                return;
            }
            this.parkedAttempt = null;
            const q = this.question(id, text, answerability, act, committedAt, continuationOf);
            // If the engine already has an answer in flight for THIS question
            // (our prefetch, or its own interim speculation keyed by
            // noteCandidate), adopt it instead of starting over — that is the
            // whole point of prefetching.
            const snapshot = this.host.speculativeSnapshot?.();
            const reuseSpeculative = Boolean(snapshot && snapshot.questionId === id && snapshot.text);
            this.lastAnsweredText = text;
            this.lastAnsweredQuestionId = id;
            this.lastAnsweredAt = this.clock.now();
            this.pending = [];
            this.lastJudgedKey = '';
            this.emit({ name: 'auto_answer_decision', questionId: id, action: 'auto', answerability });
            if (reuseSpeculative) this.host.log?.(`[AutoAnswer:simple] reusing the prefetched answer for ${id}`);
            this.armFeedback(id, act, answerability);
            void this.host.dispatch(q, { reuseSpeculative });
        };
        attempt();
    }

    private question(id: string, text: string, answerability: number, act: AutoAnswerQuestion['dialogueAct'], committedAt: number, continuationOf: string | null = null): AutoAnswerQuestion {
        const now = this.clock.now();
        return {
            id, text,
            confidence: answerability, answerability, completionConfidence: 1,
            dialogueAct: act,
            isFollowUp: act === 'follow_up_question', followUpTarget: '',
            startedAt: this.pending[0]?.at ?? committedAt, lastUpdatedAt: now, committedAt,
            endpointSource: 'quiet_window',
            sourceSegments: this.pending.map(p => p.at),
            candidateGeneration: this.sequence,
            meetingGeneration: this.host.meetingGeneration(),
            ...(continuationOf ? { isContinuation: true, appendToQuestionId: continuationOf } : {}),
        };
    }

    private turnsBefore(cutoff: number): TranscriptTurn[] {
        // Judge context: the hot window minus the pending finals themselves.
        const pendingSet = new Set(this.pending.map(p => normalizeForCompare(p.text)));
        return this.host.recentTurns()
            .filter(t => !(t.role === 'interviewer' && pendingSet.has(normalizeForCompare(t.text))))
            .slice(-JUDGE_CONTEXT_TURNS);
    }

    /**
     * A manual What-to-Answer started. Inside the feedback window that is the
     * user telling us the automatic answer missed; the offer card (if any) is
     * committed either way.
     */
    onManualAnswerStarted(): void {
        const pending = this.feedbackPending;
        if (!pending) return;
        this.clearFeedback();
        const feedbackMs = this.clock.now() - pending.at;
        this.emit({
            name: 'auto_answer_feedback', questionId: pending.id, feedback: 'superseded', feedbackMs,
            dialogueAct: pending.act, answerability: pending.answerability,
        });
        this.host.log?.(`[AutoAnswer:simple] superseded by a manual answer after ${feedbackMs}ms`);
    }

    private armFeedback(id: string, act: AutoAnswerQuestion['dialogueAct'], answerability: number): void {
        this.clearFeedback();
        this.feedbackPending = { id, at: this.clock.now(), act, answerability };
        this.feedbackTimer = this.clock.setTimeout(() => {
            const pending = this.feedbackPending;
            this.feedbackTimer = null;
            this.feedbackPending = null;
            if (!pending) return;
            this.emit({
                name: 'auto_answer_feedback', questionId: pending.id, feedback: 'kept',
                dialogueAct: pending.act, answerability: pending.answerability,
            });
        }, FEEDBACK_WINDOW_MS);
    }

    private clearFeedback(): void {
        if (this.feedbackTimer !== null) { this.clock.clearTimeout(this.feedbackTimer); this.feedbackTimer = null; }
        this.feedbackPending = null;
    }

    private clearRetry(): void {
        if (this.retryTimer !== null) { this.clock.clearTimeout(this.retryTimer); this.retryTimer = null; }
    }

    private dropParked(): void { this.parkedAttempt = null; this.clearRetry(); }

    private reset(): void {
        this.disarm();
        this.dropParked();
        this.clearFeedback();
        this.pending = [];
        this.lastInterviewerInterim = '';
        this.lastInterviewerAt = 0;
        this.speakerByTurn.clear();
        this.lastJudgedKey = '';
        this.lastAnsweredText = null;
        this.lastAnsweredQuestionId = null;
        this.lastAnsweredAt = 0;
        this.lastPrefetchAt = null;
        this.held = null;
        this.incompleteExtendedKey = null;
        if (this.candidateTimer) { this.clock.clearTimeout(this.candidateTimer); this.candidateTimer = null; }
        this.candidateParts = [];
        this.lastCandidateInterim = '';
        this.lastCandidateRawText = '';
        this.lastCandidateInterimAt = 0;
        this.pendingJevGate = null;
        this.bumpJudgeSeq('meeting_reset');
        this.sequence = 0;
    }

    private emit(event: Omit<AutoAnswerTelemetryEvent, 'meetingGeneration'>): void {
        try {
            this.host.telemetry?.({ ...event, meetingGeneration: this.host.meetingGeneration() } as AutoAnswerTelemetryEvent);
        } catch { /* telemetry must never break the pipeline */ }
        if (event.name === 'auto_answer_ignored') this.host.log?.(`[AutoAnswer:simple] skipped: ${event.skipReason}${event.questionId ? ` (${event.questionId})` : ''}`);
    }
}
