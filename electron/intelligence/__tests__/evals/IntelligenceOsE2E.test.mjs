// PHASE 18 — End-to-end intelligence eval. Wires the new facades together over a
// synthetic multi-mode dataset and asserts the spec's eval categories:
// meeting memory, search, lecture, diagram, PRIVACY ISOLATION. (The profile,
// routing, and fusion+prompt-assembly categories were removed 2026-10 along
// with Profile Intelligence — see the note above the Meeting memory section.)
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { SearchOrchestrator } from '../../../../dist-electron/electron/intelligence/SearchOrchestrator.js';
import { MeetingMemoryService } from '../../../../dist-electron/electron/intelligence/MeetingMemoryService.js';
import { LectureIntelligenceService } from '../../../../dist-electron/electron/intelligence/LectureIntelligenceService.js';
import { DiagramIntelligenceService } from '../../../../dist-electron/electron/intelligence/DiagramIntelligenceService.js';
import { ConversationMemoryService } from '../../../../dist-electron/electron/intelligence/ConversationMemoryService.js';

const search = new SearchOrchestrator();
const meetingMem = new MeetingMemoryService();
const lecture = new LectureIntelligenceService();
const diagrams = new DiagramIntelligenceService();

// The Profile/Routing/Fusion+Prompt-assembly categories (ProfileTreeService,
// ContextRouter, ContextFusionEngine, PromptAssemblerV2) were removed 2026-10
// with Profile Intelligence — all were confirmed shadow-only / default-off
// experimental modules with zero live behavior, superseded by the OKF Profile
// pack path (electron/services/knowledge/OkfProfileRetriever.ts).

describe('E2E — Meeting memory + search category', () => {
  const aliceMeeting = meetingMem.buildMeetingRecord({
    meetingId: 'alice-m1', mode: 'sales',
    segments: [
      // Defect B (2026-08-01): origin:'stt' = spoken provenance; extraction only mines these.
      { speaker: 'them', text: 'Can you integrate with Redis?', timestamp: 1, origin: 'stt' },
      { speaker: 'me', text: 'We decided to start a pilot next week.', timestamp: 2, origin: 'stt' },
    ],
  });

  test('meeting record extracts questions + decisions', () => {
    assert.ok(aliceMeeting.questionsAsked.some(q => /Redis/i.test(q)));
    assert.ok(aliceMeeting.decisions.some(d => /pilot|decided/i.test(d)));
  });

  test('global search finds Alice\'s Redis meeting (her scope only)', () => {
    const res = search.globalSearch([
      { meetingId: 'alice-m1', title: 'Sales call', date: 1e13, mode: 'sales', snippet: 'integrate with Redis', source: 'lexical', score: 0.9, userId: 'alice' },
      { meetingId: 'bob-m1', title: 'Bob call', date: 1e13, mode: 'sales', snippet: 'something else', source: 'lexical', score: 0.9, userId: 'bob' },
    ], { userId: 'alice' }, {});
    assert.equal(res.length, 1);
    assert.equal(res[0].meetingId, 'alice-m1');
  });
});

describe('E2E — Lecture + Diagram category', () => {
  test('lecture notes + course memory from a TCP lecture', () => {
    const notes = lecture.generateNotes({ lectureId: 'l1', course: 'CN101', title: 'TCP', segments: [
      { text: 'TCP is a connection-oriented protocol.' },
      { text: 'The client sends SYN, the server replies SYN-ACK, the client sends ACK.' },
    ] });
    assert.ok(notes.definitions.some(d => /TCP/i.test(d.term)));
    assert.equal(lecture.courseMemory.lectureCount('CN101'), 1);
  });

  test('diagram from the same TCP content is valid + ai_reconstructed', () => {
    const d = diagrams.generate({ text: 'The client sends SYN, the server replies SYN-ACK, the client sends ACK.' });
    assert.equal(d.valid, true);
    assert.equal(d.confidenceLabel, 'ai_reconstructed_diagram');
  });
});

describe('E2E — PRIVACY ISOLATION (Alice/Bob)', () => {
  test('Bob asking "what is Alice\'s project?" gets HIS scope only in search', () => {
    const res = search.globalSearch([
      { meetingId: 'alice-m1', snippet: "Alice's RecoEngine project", source: 'lexical', score: 1, userId: 'alice' },
    ], { userId: 'bob' });
    assert.equal(res.length, 0, 'Bob can never retrieve Alice\'s meeting');
  });

  test('conversation memory is per-session isolated', () => {
    const conv = new ConversationMemoryService();
    conv.record({ sessionId: 'alice-s', userMessage: 'my RecoEngine details', assistantAnswer: 'Python/PyTorch', timestamp: 1 });
    conv.record({ sessionId: 'bob-s', userMessage: 'my checkout flow', assistantAnswer: 'React', timestamp: 1 });
    assert.doesNotMatch(JSON.stringify(conv.getRecentTurns('bob-s')), /RecoEngine|PyTorch/);
  });
});

