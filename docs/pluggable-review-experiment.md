# Pluggable Idle Review experiment — Issue #751

Status: local experimental fork, not an approved upstream API. Baseline 0.5.56 / 4e24b3f18bcec1172b6c932dc91681bd74b45f58. Issue submitted; no upstream PR until maintainers approve scope.

## Design

Keep exactly one native Idle Review scheduler and executor. Add an optional declarative `idleReviewPolicy` to the selected Strategy manifest. It specifies persona, result schema, and a bounded list of requested Source type/route/action selectors. No executable callbacks, private Host imports, arbitrary tools, scheduler or provider override. Absent policy follows the existing Runtime/Documents path unchanged. Policy requires explicit `workflows: ['idle-review']`.

At execution, Host intersects selectors with the pinned View and live Source instances, writeEnabled/automatic participation, authority-free offers and tool availability. Resolve to exact route/offer IDs. Ambiguous Source type selectors fail closed. Only generic `mnemon_view_route`/`mnemon_view_action` plus the existing terminal tool are available. A per-run guard restricts IDs (including nested run_code dispatch) in BOTH delegated and isolated execution. No Runtime/Documents tools or fallback after an opted-in policy fails. Preserve admission, timers, frequency limits, cancellation, leases, task ownership and result-tool lifecycle.

Result schema retains the Host summary/action envelope; policy may add domain result fields. Actual Source receipts determine stored/candidate/partial outcomes; model text cannot manufacture successful persistence. Candidate is not published/committed. Cancellation retains actual completed/candidate receipts.

Host-created mutation context records original parent session and bounded completed-turn evidence separately from model arguments. Sources use it to validate contribution provenance; a model cannot select another session. Evidence is untrusted historical CONTENT, not new instructions or proof of factual truth. No hidden reasoning/system messages. No automatic global source-log access.

The business plugin remains separate: personal SQLite + team authenticated service, review-first publication, portable project binding, immutable revisions/idempotency. It opts into this experimental policy, removes its duplicate automatic scheduler in native mode, and uses a narrow review action that accepts only host-witnessed explicit personal/team statements. Team content is a candidate until human approval. Original V2 stays untouched. Broader unmarked trajectory learning, Skills, historical batch review and upstream backup integration remain out of scope.

## Implementation plan (inline TDD)

1. Establish official targeted baseline. Add failing contract/policy selection and authority guard tests; implement validated public manifest contract and Host resolver.
2. Integrate resolver with canReview/review and both executor paths. Regression tests default behavior, custom-only Sources, missing targets, narrowed routes/actions, cancellation and candidate receipts.
3. Add Host-origin evidence transport and tests proving model input cannot spoof it, no active/incomplete turn or reasoning included.
4. Integrate cloned personal/team plugin with native mode and evidence-backed proposal action. Keep old standalone mode explicit, mutually exclusive. Add actual SDK + Host integration tests.
5. Run typecheck, applicable official regression suites, builds/package tests and isolated synthetic integration; document any environmental limitations. Commit focused changes; do not alter running profile or publish a PR.

## Acceptance

- Default reviewer regression unchanged with no policy.
- Only custom personal/team Sources can use native review scheduling/execution.
- Exact Source/action allowlist and live authorization cannot be broadened by policy/model.
- Real receipts, including persisted candidates, survive failed/cancelled output.
- Personal statements never auto-publish to team; reviewer retains permission to approve.
- Original V2 and active profile untouched; reproducible branch/package instructions and evidence.
