# Deployment-aware agent routing

First executable slice of the portable TS/JS agent universe. It selects a tuple
of **agent definition + deployment + allowed model**, not just a model tier.
It is a private source package, separate from the existing fixed AaaS pilot.

```sh
cd agents/deployment-router
npm ci
npm run check
npm run demo:jcode
```

Node 24.20+ runs the TypeScript entrypoints without a compilation loader. The
demo uses a labelled deterministic provider and does **not** make model calls.
`npm test` includes an actual workerd isolate and a second Worker reached through
a service binding. These verify compatibility and contracts, not live Jev quality.
Recorded checks, regressions and limitations: [acceptance evidence](ACCEPTANCE.md).

## Architecture

```text
authenticated host context + task
  -> trusted Registry snapshot, scoped by tenant_id
  -> permissions / skills / model / capabilities / context / residency filters
  -> verified, healthy, unexpired deployment with available capacity
  -> JevRouter decision over eligible agent/deployment/model tuples only
  -> revision and eligibility recheck
  -> trusted Jcode JS handler or private Worker service binding
  -> correlated result + metadata-only lifecycle events
```

The host controls the registry, principal, binding map and handler map. A task
cannot contain tenant, permission, endpoint, code or command configuration.
Definitions and models are tenant-scoped, including their cross-references.
Registry replacement requires an increasing revision and validates the whole
snapshot before activation. `Registry.view(authenticatedTenant)` exposes the
deployment inventory for an eventual universe renderer. No map UI is added here.

An agent definition declares skills, required permissions and allowed model IDs.
A model profile describes capabilities, context capacity, available regions,
availability and optional observed cost/latency. A deployment pins the definition
version, runtime, host-owned target reference, actual deployed model IDs, region,
verification, health, expiration and available slots. Capabilities and residency
are operator assertions, not a certificate of actual model quality or location.
Hosts must refresh deployment assertions using their real deployment control plane.

## Entry points

- `src/index.ts`: portable core, schemas, registry, adapters and service selector.
- `src/jev-node.ts`: pinned upstream JevRouter SDK integration for the Node host.
- `src/cli.ts`: bounded JSON stdin/stdout decision protocol for a Rust/Jcode host.
- `examples/jcode-host.ts`: executable offline trusted JS handler demonstration.

The Node SDK imports filesystem/process modules. It is intentionally excluded
from Worker bundles. A Worker uses `JevServiceSelector(privateBinding)` to call
the decision-only JevRouter `/route` contract. `createJevService(provider)` is a
Node handler for the private transport, not a listening public server. It must
remain behind a trusted host transport, or an authenticated gateway. No public
authentication endpoint or new secret configuration is introduced.

```ts
import { AgentRouter, Registry, JcodeAdapter } from './src/index.ts';
import { createJevSelector } from './src/jev-node.ts';

// Every argument is supplied by the trusted host, not by a customer task.
const router = new AgentRouter(new Registry(trustedSnapshot),
  createJevSelector(existingAuthorizedProvider), {
    jcode: new JcodeAdapter({ analyst: trustedAnalystHandler }),
  }, { events: event => durableTenantJournal.append(event) });
const result = await router.run(authenticatedPrincipal, validatedTask, cancellation);
```

Jcode-managed handlers may call the existing JcodeBridge for inference, using
the selected `invocation.identity.model_id` and `tenant_id`. The adapter does not
implement another model client, agent loop or arbitrary npm evaluator. A Worker
handler uses the same invocation/result contract through `createAgentService`.
It must be deployed privately or protected by its own authenticated ingress.
Different-runtime model execution is a host responsibility. The library cannot
prove a handler used its declared model merely because it echoes the ID.

### Jcode/Rust decision CLI

```sh
node src/cli.ts --registry /host/registry.json --principal /host/principal.json \
  --provider openrouter < /host/task.json
node src/cli.ts --registry /host/registry.json --principal /host/principal.json --list
```

Registry/principal paths are operator configuration, never customer arguments.
The principal must be resolved from existing authenticated tenant/subject policy.
The task is the `TaskRequest` schema in `src/contracts.ts`. The registry is the
`RegistrySnapshot` schema. Examples of both are in `tests/fixtures.ts`.
`required_model_id` narrows selection, it never grants access to a model.
The CLI never executes a selected agent. Exit codes: 0 selected/list, 2 no decision,
1 invalid configuration/input or operational failure. SIGTERM/SIGINT cancel routing.

`typesafe` and `openrouter` use the upstream provider's existing environment
configuration. `demo` must be explicitly requested and remains labelled in the
receipt. There is no automatic free/cheap/strong substitution. No credential is
created, copied or stored by this package. Supplying new credentials or activating
a paid provider remains a separate approved operation.

## Safety and evidence

- Hard filters run before inference. Foreign-tenant inventory and rejected
  candidates never enter the provider request. Task input/materials are omitted.
  The task's natural-language `request` and eligible capability/model descriptions
  **are** sent to the configured decision provider, so its data policy still matters.
- Invalid, low-confidence, confirmation-required, unknown or fallback selections
  fail closed. No alternate agent/model is silently selected after failure.
- The selected registry revision is rechecked before dispatch, including after
  awaiting the start event. Expired/revoked/busy candidates cannot be invoked.
- Event persistence, if configured, is awaited before dispatch. Events contain
  tenant/task/route and selected IDs, not request text, inputs, outputs or reasoning.
- Invocation results must match every selected identity field. `executed` with
  `verification: not_performed` is not a claim that the task output is correct.
  Acceptance/semantic verification remains the host's separate step.
- Each run invokes once, with cooperative cancellation and a maximum 60-second
  deadline. There are no retries. An uncooperative handler retains its local task
  fence and capacity until it settles, even if the caller has already timed out.

## Explicit first-slice limits

This package is not activated in the existing AaaS daemon/pilot, and does not
change Jcode Rust code, its submodule, model defaults or provider configuration.
There is no production deployment, automatic discovery, heartbeat collector,
distributed lease service, durable registry database, replay queue or public API.
Persistence is an operator-owned JSON snapshot loaded by the CLI or host.

Capacity and duplicate-in-flight fencing apply to one `AgentRouter` instance.
Cross-process/isolate scheduling, restart-safe idempotency, multi-turn affinity,
long-running/background execution and irreversible effects require host-owned
durable leases/idempotency and authenticated runtime integration before activation.
Hosts must persist events and enforce task acceptance in their existing run engine.
The existing fixed analytical-brief DAG and its pinned model are unchanged.

## Upstream and reproducibility

JevRouter is MIT-licensed and pinned to upstream commit
`f4365e1d2aa01e577c79459c6124bfcd37864824`, with its license retained by the dependency.
Use the committed lockfile. Miniflare's Undici and Sharp dependencies are overridden
to patched compatible releases because the published test-tool version otherwise
reported security advisories. Runtime integration tests validate those overrides.

Source contracts inspected for this integration:

- https://github.com/BillionsBobby/JevRouter/tree/f4365e1d2aa01e577c79459c6124bfcd37864824
- https://developers.cloudflare.com/workers/testing/miniflare/core/multiple-workers/
- https://developers.cloudflare.com/workers/best-practices/workers-best-practices/

Live provider ranking accuracy, task quality, latency and savings have not been
measured. Compare cost per successfully completed task with a fixed-agent/model
baseline on representative workloads before choosing a production routing policy.
