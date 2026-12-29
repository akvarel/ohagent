# ohAgent Cloudflare Runtime

A standalone, first-party runtime for installed TypeScript agents. The Worker
authenticates nothing itself: it accepts jobs only from an operator-controlled
Worker through a **private service binding**. An SQLite-backed Durable Object
per (tenant ID, task ID) owns the job, its execution and its result. No Jcode,
Rust daemon, Node host, Standard Agents Builder account or uploaded code is
needed at runtime. Node is used for build and local tests only.

## Run locally

```sh
cd agents/cloudflare-runtime
npm ci
npm run check
```

This typechecks and bundles the deployable Worker with Wrangler, then runs the
bundle under Miniflare/workerd. The smoke tests call the runtime across a real
local Worker service binding. The scripted and HTTP-mock providers use no
credentials, external model calls, Cloudflare account or production data.

## Connect a dev Worker

The included `wrangler.jsonc` declares the SQLite migration and disables
`workers.dev` and preview URLs. Provision only on an approved dev account and
do not add public routes. Add the following service binding to the calling
Worker's Wrangler configuration; deploy the runtime before the caller:

```json
{ "services": [
  { "binding": "AGENT_RUNTIME", "service": "ohagent-cloudflare-runtime" }
] }
```

The caller authenticates its clients and authorizes agent/version, tenant,
model and deployment. Construct `identity` on that trusted Worker rather than
forwarding arbitrary client JSON. Treat the runtime binding as a credential:
any Worker that owns one is trusted to submit, read and cancel for any
tenant. Do not mount the runtime directly on an Internet-facing route.

Minimal invocation from that **trusted** Worker:

```ts
const invocation = {
  schema_version: 1,
  identity: {
    tenant_id: "dev-tenant",
    task_id: crypto.randomUUID(),
    agent_id: "demo.echo",
    agent_version: "1",
    deployment_id: "cf-dev",
    model_id: "none",
  },
  request: "hello",
  input: { synthetic: true },
};
const response = await env.AGENT_RUNTIME.fetch("https://agent.internal/runs", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(invocation),
});
```

| Private endpoint | Contract |
| --- | --- |
| `POST /runs` | Accepts the invocation; 202 for a pending job, 200 for a terminal duplicate. |
| `POST /runs/status` | Accepts the full `identity` object; 200 with status and event history, 404 if missing/mismatched. |
| `POST /runs/cancel` | Accepts the full `identity`; aborts a pending job and fences late results. Terminal jobs are unchanged. |
| `POST /invoke` | Compatibility with the deployment router's private WorkerAdapter wire shape. Waits up to 20 seconds; on 200 returns the identity fields plus `output`. A 504 `run_pending` is not cancellation; use status to recover it. Prefer the async API for long work. |

Request IDs must be unique within a tenant. During the 24-hour retention
window an exact logical duplicate rejoins the same job; different input,
routing identity or text under the same ID gets 409. Object key order in JSON
does not matter. Once expired, the caller must not replay old IDs expecting
deduplication. Use a new task ID to explicitly run again. State transitions
are discoverable as queued, running, succeeded, failed or cancelled.

The router PR is separate: configure its existing private WorkerAdapter
binding key to point here and register matching identities in its registry.
No existing router, Rust service or AaaS rollout is changed by this module.

## Agent catalog and model providers

- `demo.echo@1` with model ID `none`: deterministic offline sanity check.
  Use synthetic, non-secret input; the output deliberately echoes it.
- `example.meter-intent@1` with model alias `meter-default`: an example that
  takes `{ "meters": [{ "id": "m1", "name": "Water" }] }`, runs the
  allowlisted read-only `meter_context` tool over this snapshot and returns
  a reading proposal or a clarification. An unknown meter cannot be
  proposed. No changes are written to Flatly. This example does not import
  Flatly's existing agent package or implement its full interface.

To add another agent, register its `(id, version)` in `src/catalog.ts` with
a validator, decision callback, allowlisted read-only handlers and final
output validator. The runtime loop in `src/run.ts` does not need to
change. Agent IDs, versions and model aliases are restricted by the installed code. Setup for
the example offers two choices:

1. Bind a private `MODEL_PROVIDER` Worker. It receives
   `{ model, request, results }` at `POST /decide` and responds with
   `{ kind: "tool", id, name: "meter_context" }` or
   `{ kind: "final", output: proposal }`. Inspect the fixture in the test file for
   the complete shape and tool-result round trip.
2. Pin `OPENAI_MODEL` as an operator-owned Worker variable and configure
   `OPENAI_API_KEY` as a Cloudflare secret. The adapter sends Chat
   Completions to a fixed OpenAI endpoint. Select a model supporting JSON
   mode and function tools; the wire format is covered by a mock, not a live
   model test. The paid provider receives input text and, if requested by a
   tool call, the meter snapshot. This is separate from ChatGPT/Codex login.

## Standard Agent Specification port (experimental)

The [0.2.0 Workers port and compatibility checklist](STANDARD-COMPATIBILITY.md)
documents the separate host for packed and local agent sources and its
workerd tests. It is not enabled by the standalone runner configuration.
A separate opt-in, test-only leased Standard profile below composes the same
engine with the bounded job runner.

## Queue runner with an application-owned job ledger

`src/leased/` is a separate, opt-in mode. An application that already owns the
job ledger should use this mode, **not** create a shadow job in the standalone
Durable Object. The platform delivers a single opaque job ID. The runner
claims the job from an independently authenticated authority, executes an
installed read-only operation and submits the result with a fenced claim and
stable idempotency key. Only the authority can accept the result or attest
that a job is terminal or durably deferred. Transient failures and rejected
leases are retried; queue retry exhaustion is not a terminal ledger state.

- `runner.ts`: queue lifecycle and integration interfaces. Bind the real
  queue in your application's Worker; the sample standalone Wrangler config
  does not provision queues or enable this mode.
- `https.ts`: reference transport with an operator-pinned HTTPS origin,
  endpoints and service credential. Its generic fixture API is not a deployed
  application's API. Replace the adapter if the application has different
  endpoints or authentication. Never use a browser session or treat the
  encrypted envelope as sender authentication.
- `envelope.ts`: strict ML-KEM-1024 / AES-256-GCM decoder for PKCS#8 recipient
  keys (Java accepts the paired SPKI for the public key). The integration
  supplies its agreed AAD prefix, key allowlist, instance and recipient.
  Keep plaintext and envelope out of queue messages, persisted state and
  logs. Enable the [modern Web Crypto compatibility flag](https://developers.cloudflare.com/workers/runtime-apis/web-crypto/#modern-algorithms).
- `openrouter.ts`: provider adapter with a fixed OpenRouter endpoint, no
  redirects and an operator-pinned model. The adapter receives the credential
  separately from prompt content. As a bounded first slice, each run can call
  the provider once. The request may still be repeated on a future claim
  after an ambiguous failure.

The experimental `standard-operation.ts` / `standard-provider.ts` profile
runs a trusted single-prompt Standard JSON proposal in a private job-scoped
DO. Queue and private binding carry only the ID; claim authentication,
decryption, host-bound model invocation and completion happen inside that DO.
It checkpoints the exact attempt and can reuse its committed result on
same-generation completion retry without model replay. The mock fixture and
its dry-run config are not a production Flatly runner. It requires a pinned
one-call model, strict local result validator, serialized job delivery and
a 32-byte storage secret. The actual application owns authorization, lease
generations and business record acceptance; the profile retains only its
local last attempt/conversation, not another application ledger. See the
[profile limits and evidence](STANDARD-COMPATIBILITY.md#bounded-leased-standard-execution).

To require the synthetic Java 25 sender test locally, use
`JAVA_25=/path/to/jdk-25/bin/java REQUIRE_JAVA_INTEROP=1 npm run check`.
This verifies Java JCA encapsulation and GCM against workerd, not a live
application, Vault, or provider. The reference workerd fixture also exercises
service credentials, queue delivery, stale completion and cancellation
responses, and tamper rejection. Production claim/recovery, job-scoped
permissions and refresh rotation remain application integration work. The
lease mode must not replace the authority's checks on every application
data read and result write.

## Execution and boundaries

- Runs use alarms for bounded, sequential model/tool steps. Each completed
  tool result is stored before the next model step; durable checkpoints
  between steps can resume. A watchdog fails an interrupted in-flight
  step rather than replaying a potentially paid model request. This is
  intentionally not a guarantee of exactly-once external effects.
- A cancellation fences the result even if an upstream call is already in
  flight. Aborting the wait, or cancelling after a request has left the
  Worker, cannot undo work already accepted by a provider.
- The example is proposal-only. There is no generic shell, arbitrary HTTP,
  untrusted script execution, tool URL, DB write or uploaded agent loader.
  Callers own tenant-level authorization, quotas, consent, data selection,
  and any approval/write workflow downstream.
- Requests are capped at 48,000 bytes. Model steps, tool calls and response
  sizes are bounded. Terminal jobs discard original input and tool context;
  identity, request digest, event timestamps and final output are retained for
  up to 24 hours, then the cleanup alarm deletes the record. The demo output
  itself can contain the input. Raw upstream errors are not returned.
- This is a bounded single-run profile, **not** a conformant [Standard Agent
  Specification 0.2.0 runtime](https://standardagentspec.org/0.2.0/infrastructure/runtime/). It does not yet support imported packages,
  persistent multi-turn threads, client streaming, subagents, attachments,
  approvals, effects or isolated `runCode`. Production deployment and live
  provider credentials are not part of this change.
