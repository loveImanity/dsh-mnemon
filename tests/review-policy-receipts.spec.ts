import { describe, expect, it } from 'vitest'
import { reviewReceipt, assertPolicyReviewOutcome } from '../src/host/subagent-receipts.ts'
const candidate = { agentId: 'child', name: 'mnemon_view_action', arguments: { offerId: 'offered' }, value: {
  id: 'receipt-1', viewId: 'view', offerId: 'offered', sourceInstanceKey: 'source:team', revision: '1', status: 'succeeded', completion: 'candidate', details: { cardId: 'card-1' },
} }
describe('custom review durable receipt authority', () => {
  it('retains candidate side effects on failure without calling them published commits', () => {
    expect(reviewReceipt(candidate)).toBeUndefined()
    expect(reviewReceipt(candidate, true)).toMatchObject({ action: 'candidate', sourceInstanceKey: 'source:team', offerId: 'offered', revision: '1' })
    expect(reviewReceipt({ ...candidate, value: { ...candidate.value, completion: 'accepted' } }, true)).toBeUndefined()
    expect(reviewReceipt({ ...candidate, arguments: { offerId: 'different' } }, true)).toBeUndefined()
  })
  it('rejects fabricated success and preserves actual partial writes despite skipped prose', () => {
    expect(() => assertPolicyReviewOutcome({ action: 'stored' }, [])).toThrow(/receipt/)
    expect(() => assertPolicyReviewOutcome({ action: 'stored' }, [candidate])).toThrow(/candidate/)
    expect(() => assertPolicyReviewOutcome({ action: 'skipped' }, [candidate])).toThrow(/receipt/)
    expect(() => assertPolicyReviewOutcome({ action: 'candidate' }, [candidate])).not.toThrow()
    expect(() => assertPolicyReviewOutcome({ action: 'skipped' }, [])).not.toThrow()
  })
})
