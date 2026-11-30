# Deployment router acceptance, 2026-11-30

## Scope

First local executable routing slice in `agents/deployment-router`. No activation
in the existing AaaS pilot, Rust daemon, Jcode submodule or production services.
The host supplies authenticated context, registry assertions, private bindings,
trusted JS handlers and its existing authorized model provider.

## Executed checks

Environment: Linux x86_64, Node 24.20.0, npm 11.19.0.

| Requirement | Executed check and observed result |
| --- | --- |
| Reproducible installation without SSH credentials | `GIT_SSH_COMMAND=false npm ci --no-fund --cache <new temporary cache>` passed. Temporary cache removed after completion. Public upstream pinned by commit in the lockfile. |
| TypeScript contracts | `npm run typecheck` passed. |
| Routing and isolation | `npm test`: 31 passed, zero failed/skipped. Includes tenant isolation, capability/context/permission/residency/model filters, immutable registry and revision/version checks. |
| Upstream integration | Actual pinned JevRouter SDK with explicitly labelled deterministic fixture providers. SDK and private service paths passed; provider failure, invented choice, fallback and confirmation receipts rejected. |
| Local host execution | Separate Node process loaded persisted registry/principal JSON and returned a decision-only receipt. Host example invoked trusted JS, preserved selected model identity and emitted lifecycle events. |
| Worker portability | esbuild browser bundle excludes the upstream Node SDK. Actual workerd router isolate invoked the pinned SDK over the test's private Node transport, then a second Worker through a real service binding. Correlated output passed without Node compatibility flags. |
| Cancellation and leases | Cancelled/uncooperative executor retained its task fence and occupied slot until settling. Pre-dispatch expiration and registry changes during awaited event persistence rejected. |
| Private transport safety | Manual redirect mode and 3xx rejection, bounded streams despite dishonest Content-Length, invalid UTF-8, cycles and oversize payloads tested. Malformed results record failure and release the local lease. |
| Source coverage | `node --experimental-test-coverage --test-coverage-include='src/**' --test tests/*.test.ts`: reported 100% lines, 94.47% branches, 98.65% functions. This is Node-side coverage, not instrumentation of the bundled workerd isolate. CLI branch coverage is 28.57%, so it is not an exhaustive subprocess/error/signal matrix. |
| Dependency audit | `npm audit`: zero vulnerabilities. Patched Miniflare dependency overrides exercised by the real-runtime tests. |
| Existing agent regression | `npm test` in `agents/standardagent-analytical-brief`: 3 passed. |

## Regressions found and fixed during acceptance

1. An uncooperative executor originally released duplicate-task fencing when the
   caller cancelled. Added a failing regression, then kept the fence until the
   executor actually settles.
2. The pinned workerd runtime rejected Request construction with redirect mode
   `error`. Both private transports now use `manual`, explicitly reject 3xx and
   never follow redirects. Actual workerd acceptance and redirect-negative tests pass.
3. Malformed executor output originally omitted the failure lifecycle event.
   Added a failing regression and unified result validation with failure recording.

## Limits and claims not made

- Fixture providers perform no live model inference. Ranking quality, provider
  latency, task correctness and cost savings have not been measured.
- The Jcode example executes trusted JS in Node, not actual JcodeBridge inference.
  The CLI provides a Rust-host integration protocol, not a change to Jcode itself.
- Capacity and duplicate-task fencing are local to one router instance, not
  distributed or restart-safe. Production activation needs durable host leases,
  idempotency, authenticated ingress, live health/discovery and task acceptance.
- No production deployment, paid activation, credential or access-control change.
- Existing user-owned AaaS and session-log edits are outside this change.
