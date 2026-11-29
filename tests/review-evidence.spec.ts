import { describe, expect, it } from 'vitest'
import type { HostSession, HostSessionEvent } from '../src/host/dsh.ts'
import { sessionLog } from './fixtures/session-log.ts'
import { reviewEvidence, reviewEvidenceReferences } from '../src/host/review-evidence.ts'
function session() {
  const events = [
    { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '【团队事实】本项目使用 Node 24。' }] }, surfaceOp: 'append' },
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'tool/result', data: { message: { content: [{ type: 'text', text: 'tool secret must not be copied' }] } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ].map((event, seq) => ({ ...event, seq, time: 1700000000000 })) as HostSessionEvent[]
  return { events, value: { ...sessionLog(events), header: { id: 'original-session' } } as HostSession }
}
describe('Host-bound review provenance', () => {
  it('publishes bounded numbered previews so non-memory lines are not miscounted', () => {
    const evidence = { kind: 'idle-review' as const, sessionId: 'parent', turn: 2, throughSeq: 30, entries: [{ seq: 23, time: 1, text: 'context\r\n【团队事实】synthetic fact' }] }
    expect(reviewEvidenceReferences(evidence)).toEqual([{ seq: 23, lines: [{ line: 0, preview: 'context' }, { line: 1, preview: '【团队事实】synthetic fact' }] }])
    expect(reviewEvidenceReferences(undefined)).toEqual([])
  })
  it('binds only direct user text to original completed events, not child/model-provided ids', () => {
    const { value } = session()
    expect(reviewEvidence(value, 'original-session', 2000)).toEqual({ kind: 'idle-review', sessionId: 'original-session', turn: 1, throughSeq: 3, entries: [{ seq: 0, time: 1700000000000, text: '【团队事实】本项目使用 Node 24。' }] })
  })
  it('omits aborted checkpoints, oversized text and injected messages', () => {
    const { value, events } = session()
    expect(reviewEvidence(value, 'original-session', 5)?.entries).toEqual([])
    events[0]!.data = { role: 'user', source: { kind: 'plugin' }, content: [{ type: 'text', text: 'not user' }] }
    expect(reviewEvidence(value, 'original-session', 2000)?.entries).toEqual([])
    events[3]!.data = { turn: 1, reason: { kind: 'cancelled' } }
    expect(reviewEvidence(value, 'original-session', 2000)).toBeUndefined()
  })
})
