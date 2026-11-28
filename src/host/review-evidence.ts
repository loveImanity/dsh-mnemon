import type { MemoryReviewEvidence } from '../core/contracts/index.ts'
import { deepFreeze } from '../core/definitions.ts'
import type { HostSession } from './dsh.ts'
import { reverseSessionEvents, sessionLength } from './session-events.ts'

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/** Bounded live checkpoint witness. Not a durable history export and not a team publication grant. */
export function reviewEvidence(session: HostSession, sessionId: string, maxChars: number): MemoryReviewEvidence | undefined {
  const length = sessionLength(session)
  const floor = Math.max(0, length - 2048)
  let completed: { seq: number; turn: number } | undefined
  let started = false
  const entries: MemoryReviewEvidence['entries'] = []
  let remaining = Math.max(0, Math.min(maxChars, 64_000))
  const visible = new Set(session.surface.nodes)
  for (const { seq, event } of reverseSessionEvents(session, floor, length)) {
    if (completed === undefined) {
      if (event.type === 'turn/start') return undefined // a foreground turn is already in progress
      if (event.type !== 'turn/end') continue
      if (record(event.data.reason).kind !== 'completed' || !Number.isSafeInteger(event.data.turn)) return undefined
      completed = { seq, turn: Number(event.data.turn) }
      continue
    }
    if (event.type === 'turn/end') break
    if (event.type === 'turn/start') {
      if (started || event.data.turn !== completed.turn) return undefined
      started = true
      continue
    }
    if (event.type !== 'user/message' || !visible.has(seq)) continue
    const message = record(event.data)
    if (message.role !== 'user' || record(message.source).kind !== 'user' || event.surfaceOp !== undefined && event.surfaceOp !== 'append') continue
    const blocks = Array.isArray(message.content) ? message.content : []
    const text = blocks.map(record).filter(block => block.type === 'text' && typeof block.text === 'string').map(block => String(block.text)).join('\n')
    if (text.length === 0 || text.length > remaining || entries.length >= 32) continue
    if (typeof event.time !== 'number' || !Number.isSafeInteger(event.time) || event.time < 0) continue
    entries.push({ seq, time: event.time, text }); remaining -= text.length
  }
  if (completed === undefined || !started) return undefined
  return deepFreeze({ kind: 'idle-review', sessionId, turn: completed.turn, throughSeq: completed.seq, entries: entries.reverse() })
}
