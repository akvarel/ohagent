# Standard Agent Specification 0.2.0 on Workers

**Status: experimental port; do not claim full conformance or deploy as the
Flatly runner yet.** The SDK package number (0.45.14) is independent of the
document version (0.2.0). The reused MIT execution engine is
`@t-works/standardagents-runtime@0.2.5`; its Node test suite is useful baseline
evidence, not a proof of the Workers port or a certification suite.

## Design

- Prepared at build time from pinned, integrity-checked npm packages. The patch
  script replaces exact known upstream fragments and will fail on drift. The
  license accompanies the adapted engine. No managed Builder or Jcode dependency.
- Install a trusted packed module at build time; `standardHost` receives its
  static bundle. The sample Worker exposes only `ohagent-standard-fixture`.
  It will not download source, resolve a client-supplied path, or install an
  executable package at request time.
- The caller is a trusted service binding. Only it can resolve tenant and root
  tree. Never expose the sample Worker or forward a caller-supplied tenant.
  A SQLite-backed Durable Object owns a root thread and its children. Each
  thread stores the qualified identity of its executing agent. Trusted packages
  installed in the Worker have separate registries: a foreign entry agent
  can be composed by qualified name, but foreign tools, prompts, models,
  effects and non-entry agents do not resolve. Required parent hooks are
  verified against package metadata and run in the declaring package's
  namespace while operating on the parent thread.
- The supported core includes prompt/handler/human sides, tools and hooks
  from the reused engine, persisted messages and tool results, thread KV,
  copied file bytes, child threads, effects triggered by alarms, and
  `ThreadState.decide()` outside a turn.
- `runCode` uses statically bundled QuickJS/Wasm and a fresh guest context.
  Type erasure uses Sucrase. Guest heap is capped at 64 MiB with host CPU
  checkpoints and an asynchronous deadline. Normal execution and a tight
  synchronous loop are covered by Workerd tests. Untrusted packages are not
  the same as untrusted code passed through this sandbox: do not install them.
- Use a 32-byte random Worker secret as hex `STANDARD_STORAGE_KEY` to encrypt
  any thread environment values at rest. The synthetic secret is only in the
  tests. Thread and file rows are chunked. KV caps: 1024 keys, 512 bytes/key,
  64 KiB/value and 1 MiB/thread; single attachment limit 16 MiB. There is no
  silent eviction.
- The standard host is separate from the existing leased runner. Flatly would
  continue to own job leases, credential envelopes and final result acceptance.
  The Standard Agent conversation store owns neither of those duties and the
  sample host does not consume any Flatly credentials.

## Reproduce

```sh
npm ci
npm run bundle:standard
node --test test/standard.test.mjs
# All runtime profiles (Java 25 optional locally, required by CI):
npm run check
```

The standard fixture tests in workerd cover packed entry discovery,
deterministic prompt/tool round trip and system-message hook, real
TypeScript execution in QuickJS, interrupted synchronous code, durable KV and
attachments after workerd restart, handler restart and ordered accepted
messages, isolated tenant lookups, an internal subagent and recursive
termination, deferred effects with decision inference outside a turn,
and cross-package child composition with colliding local definition names.
The cross-package tests include the required parent hook, refusal to resolve
foreign private definitions, recovery of the child's namespace after workerd
restart, and a cross-package handoff that keeps a single thread and avoids
colliding tool and provider names.
They make no external model or provider calls.

## Full release: open requirements

| Area | Work remaining before claiming full compatibility |
| --- | --- |
| [Packaging](https://standardagentspec.org/0.2.0/distribution/packaging/) | Packed-to-packed visibility and required parent hooks are covered. Remaining: unpacked/global definitions and discovery, additional package manifest validation and packed endpoint routing. |
| [Runtime lifecycle](https://standardagentspec.org/0.2.0/infrastructure/runtime/) | Fault injection across queue drain, handler delivery, tool checkpoints, effects and eviction/redeploy. An ambiguous interrupted execution currently fails rather than replaying provider or tool effects. The in-order test is not a crash-proof handler guarantee. |
| Context and subagents | Cover all hook positions and snapshot/ordering semantics in workerd, tool errors, opposite-side history, all stop conditions, scoped bootstrap, parent/child attachment transfer in both directions. Check prompt and handoff tools, not just function tools. |
| [Thread Endpoints](https://standardagentspec.org/0.2.0/specification/threads/endpoints/) | Mount package-defined endpoints at rest with access policy and route precedence. Not implemented. |
| [Thread Client API](https://standardagentspec.org/0.2.0/specification/threads/client-api/) | Optional to omit under the base requirement (SHOULD), but needed for full client compatibility: named routes, bearer authentication, single-use tickets, WebSocket frames, stop semantics and files. The private fixture API is not this API. |
| Sandbox | Run the complete isolation, linking, export-resolution, cloning, memory-limit and termination suite in workerd, including timers and the 50-ms cancellation criterion. Verify hostile guest code within Cloudflare's account CPU and memory limits. |
| Flatly wiring | Connect the leased runner/authorization to Standard Agent execution without storing per-attempt credentials or duplicating the Flatly ledger. Run end-to-end on a dev Worker with synthetic data before any production change. |

The UserState and related user endpoints are currently described as a draft
rather than a frozen spec surface. Optional runtime streams are not exposed.
Neither is silently claimed. Standards pages and runtime implementation
details should be checked when updating the pinned versions.
