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
  static bundle. The sample Worker exposes only synthetic definitions.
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
- Packed `threadEndpoints` share a method-aware URL namespace at
  `/standard/threads/{threadId}/{path}` (configurable prefix). The host requires
  a trusted ingress adapter for thread location, credential verification and
  thread access; without it the endpoint routes are not served. The fixture
  credentials and locator headers are for workerd tests only. Duplicate route
  shapes fail at host configuration. Each handler executes in its declaring
  package. The at-rest endpoint view shares the thread's persisted state but
  does not expose active execution or its abort signal. The bound Worker calls
  the Durable Object through internal RPC, not through client-set identity headers.
- The supported core includes prompt/handler/human sides, tools and hooks
  from the reused engine, persisted messages and tool results, thread KV,
  copied file bytes, child threads, effects triggered by alarms, and
  `ThreadState.decide()` outside a turn.
- `runCode` uses statically bundled QuickJS/Wasm and a fresh guest context.
  Type erasure uses Sucrase or TypeScript for namespaces. Guest heap is capped at 64 MiB, and a CPU safety
  cap counts QuickJS interrupt checkpoints. There is no implicit wall-clock
  timeout: an agent can impose one with `CodeExecution.terminate()`. Untrusted
  packages are not the same as untrusted code passed to the sandbox: do not
  install them.
- Use a 32-byte random Worker secret as hex `STANDARD_STORAGE_KEY` to encrypt
  any thread environment values at rest. The synthetic secret is only in the
  tests. Thread and file rows are chunked. KV caps: 1024 keys, 512 bytes/key,
  64 KiB/value and 1 MiB/thread; single attachment limit 16 MiB. There is no
  silent eviction.
- The durable KV interface is private to the originating thread. Public
  parent/child relationship handles deny reads and writes to a foreign KV
  namespace, including transitive sibling access. Traversal back to the
  original thread retains its own KV access. Internal lifecycle operations
  use canonical thread records; ordinary explicit messaging/file transfer
  remain separate. This is the documented ThreadState interface boundary,
  not a security sandbox for arbitrary native package code.
- The standard conversation host remains separate from the application-owned
  job ledger. A test-only leased Standard profile now composes the prior
  claim/decrypt/complete runner and the same CloudRuntime in a private,
  job-scoped SQLite Durable Object. Its package/model and JSON result schema
  are operator-pinned; it does not consume Flatly credentials or call Flatly.

## Reproduce

```sh
npm ci
npm run bundle:standard
node --test test/standard.test.mjs test/leased-standard.test.mjs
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

A workerd fixture verifies [cross-thread attachments](https://standardagentspec.org/0.2.0/infrastructure/runtime/#8-cross-thread-communication)
on the initial and later parent messages and on child `sessionStop` and
`sessionFail` notifications. Each transfer gets its own destination-local
path. Forwarding a new file under the same source name leaves the prior
attachment and any same-path destination file alone. The fixture checks
bytes, display names, MIME type and metadata, deletes the original files,
and reopens both histories and all four copies after restart.

[Initial parent delivery](https://standardagentspec.org/0.2.0/infrastructure/runtime/#74-initial-payload-mapping)
to a newly created child commits its destination-local referenced copies and
first queue entry together, after creation hooks and before dispatch. Workerd
verifies a mapped message, attachment-only input and the blocking JSON
arguments fallback. An unavailable source file or a failed queue write leaves
no initial input or orphan transfer files. The already-created child and
completed creation hook effects are not rolled back; a parent can retry
delivery to that child with `subagent_message`. A separate workerd fixture
restarts after committing the mapped input but before starting the child.
The alarm delivers the same ID, path and bytes once, without replaying child
creation or the interrupted parent handler.

Later `subagent_message` deliveries to an existing child use the same
SQLite transaction. Both paths check the persisted parent registry and child
linkage and both deletion fences. Workerd injects the missing file and queue
failure, and in separate cases reopens rolled-back or already-committed
storage before dispatch.

[Blocking create-or-continue](https://standardagentspec.org/0.2.0/specification/subagents/#33-blocking-and-create-or-continue)
uses the same transaction when a singleton child already exists. In workerd
an idle child retains its ID, history, display name and spawn-time arguments.
A new mapped message, attachment-only message or JSON arguments reaches the
same child and the caller receives the new session's result. Missing files
and injected queue-write failures leave the prior history and files intact.
A restart after commit but before dispatch delivers the original queued ID
and local file once; an interrupted waiting parent is not replayed or shown
a result it did not receive.

When a blocking continuation reaches an already-running child, its in-memory
waiter follows the accepted queue ID, not the promise for whichever session
was already active. On session close, an input still queued cannot return that
session's result. The waiter captures the result before the next start
can reset it. Workerd gates both sessions to verify that the previous result
cannot release the caller, even after the second input leaves the queue.
Stopping the waiting parent releases its waiter but preserves the accepted
child message; terminating the busy child releases the parent with an error.
This is evidence for the tested prompt-backed child and handler caller,
not recovery of a waiting caller, inline materialization failures, earlier
creation/hook crashes or external exactly-once effects.

For implicit [completion/failure returns](https://standardagentspec.org/0.2.0/infrastructure/runtime/#82-child---parent),
the runtime commits destination copies, the parent registry status update and
the parent queue entry together. A missing referenced second file or injected
queue-write failure leaves no partial parent attachment or notification.
A workerd restart after commit but before the parent is dispatched preserves
the same silent notification ID, child reference and file; the child tool
result already stored is not replayed. An explicit relationship updates the
registry without copying or queueing a result. The same transaction records
the terminal status of the matching live child run. Workerd restarts at the
post-commit boundary for both `session_stop` and `session_fail`, preserving
the exact final status while delivering the parent queue entry once; it also
verifies that a later execution on the same thread sets its own status. A Stop
request after the commit is idempotent and does not undo that result. An
uncommitted source intent, crashes before the return transaction, and external
side-effect semantics remain outside this coverage.

A workerd [context assembly](https://standardagentspec.org/0.2.0/infrastructure/runtime/#4-context-assembly)
fixture checks `after_system_message`, `filter_messages`, provider projection,
`prefilter_llm_history`, and the first provider dispatch in that order. A
silent input injected by the system hook is visible in the current request;
one injected inside the filter remains in history but is visible only to the
next request, even across a restart. Each fixture hook runs once per assembly.
The filter can rewrite its view, including nested metadata, without changing
persisted messages. This is coverage for the tested prompt path and is not a
complete suite of hook positions or provider-specific history projection.

A separate two-sided prompt fixture captures the actual provider requests
before and after workerd restart. Own turns project as assistant messages,
and the opposite side receives their text as user messages without call IDs,
results or reasoning. Each side receives its own current call and result with
matching IDs. On the next turn, `includePastTools` retains only the owning
side's older pairs when enabled. With `includeChat: false`, the runtime now
keeps the previous-turn cutoff fixed while executing tools: the current
call/result survives into the next model step without restoring older turns.
This focus case stopped re-invoking the same tool on each step in workerd.

A [message visibility](https://standardagentspec.org/0.2.0/specification/threads/messages/#3-message-injection)
fixture injects two silent opposite-side messages between an assistant's
two tool calls and their results. The first request snapshot now fixes the
same-side past-tool boundary for that turn. The next request receives both
tool results under their original IDs, adjacent to the initiating assistant
message, followed by both newly eligible inputs in order. It retains older
conversation text but not older tool exchanges when `includePastTools` is
off. A filter that hides one result also omits its unmatched provider call;
nothing is fabricated or restored by the projection. SQLite history keeps
its chronological order and original IDs across workerd restart. This is
the top-level prompt view, not nested-prompt or real-provider conformance.

The workerd QuickJS suite also checks the configured export: named and default
values, typed arguments, top-level await, nested thenables, and errors for a
missing export or arguments to a non-function. A throwing then getter produces
a settled error; a successful getter is evaluated once. Additional cases
round-trip lists, maps, sets, dates, typed arrays and bigint through the
async host bridge without sharing mutable references or leaking host frames.
An outstanding bridge may finish after the guest without touching its disposed
context. This is coverage for the tested values, not the full sandbox suite.

[Code Execution §3.5](https://standardagentspec.org/0.2.0/specification/threads/code-execution/#35-bridged-value-marshaling)
also covers standalone ArrayBuffer. The binary codec now copies its bytes
(including empty buffers), uses the actual typed-array kind rather than a
mutable constructor property, and limits typed-array decoding to a fixed
list of supported constructors in each engine. Guest-supplied wire data
cannot select any other host constructor; malformed bytes are rejected
rather than silently truncated. The workerd fixtures verify independent
copies via globals, imports, execute arguments, synchronous and asynchronous
bridges, reports, logs and the final export. Standard typed-array and
DataView clones preserve their actual offset, length and entire cloned
ArrayBuffer, including backing identity across distinct views in one value
graph. Actual internal slots are used even if own properties shadow them.
Changes through one cloned view are visible through another cloned view,
not through any original view in the other runtime. A host should pass an
explicit copy of the visible slice when surrounding bytes must not travel.
Nonstandard Node Buffer slices retain the earlier visible-byte-only behavior
to avoid implicitly disclosing a pooled allocation. Representative BigInt,
clamped and floating-point arrays retain their values, including negative
zero and non-finite numbers. Forged type, byte, range and backing-reference
tags fail before the host callback; a fresh run still succeeds. This does
not claim all optional binary engine types or arbitrary guest-intrinsic
tampering coverage.

The plain-record codec also retains own data properties named `__proto__`,
`constructor` and `toString`, without changing the reconstructed object's
prototype. Negative zero and invalid Date values survive JSON wire encoding,
distinct from zero and the epoch. Workerd verifies these values in execute
arguments, globals, imports, synchronous/asynchronous bridge arguments and
returns, reports, logs and final exports, and checks that mutating the guest
copy does not affect the host original.

Array transfer encodes the logical length and enumerable own key/value
entries, not a length-proportional list. Holes, explicit undefined and null,
trailing holes, non-index keys and own data properties such as `__proto__`
and `map` survive without copying inherited or non-enumerable properties.
Both engines reconstruct a normal array with own data property definitions;
malformed array lengths, duplicate keys, an explicit length property and
out-of-range indices are rejected. Workerd verifies arguments, globals,
imports, synchronous/asynchronous bridge arguments and returns, reports,
logs and final exports, and independent host/guest mutation. A million-slot
array with three entries crosses the boundary within a 512 KiB guest heap.
Forged array wire fails before a host callback; a fresh guest still succeeds.
These are sparse/dense array shape checks, not host resource-exhaustion
guarantees.

Within an individual marshaled value graph, the codec now assigns
consecutive object-definition IDs and emits backward references rather than
recloning repeated objects or failing on a cycle. Both receivers register
plain records, arrays, maps and sets before filling their entries, preserving
self-references, shared keys and values, sparse array shapes and safe own
record keys. Repeated Date, ArrayBuffer and typed-array objects retain
identity within that graph. Distinct objects remain distinct; no host object
is shared. Only previously registered definitions may be referenced, and
malformed, duplicate or forward IDs, malformed map/set/record shapes,
duplicate map keys/set members and forged capability tags fail on host
decode. Actual workerd cases cover arguments, globals, imports, synchronous
and asynchronous bridge inputs and results, reports, logs and final exports,
including independent mutations and a noncyclic alias control. Each selected
export call, synchronous/asynchronous host call and console invocation
uses one argument graph, preserving aliases and cycles across its
individual slots as well as within a slot. The outbound codec requires a
list with exactly the actual argument count and rejects invalid nested
values before invoking a host callback or appending a log; zero arguments
and explicit undefined/null remain distinct. The graph is fresh per call;
mutations do not propagate back to the original graph. This does not claim
identity across separate calls or transfers, or function/Promise proxy
identity. Multiple binary views within one graph
share the cloned backing only, not host memory. The caller must handle cyclic
data when serializing to JSON.

Native host Promise values now cross as guest Promises in execute arguments,
globals, nested import data and object returns from synchronous/asynchronous
bridges, without waiting for resolution before guest evaluation. The promise
bridge shares the pending registry and heap/termination fence with existing
function-return promises. Workerd tests cover actual Promise type in the
guest (not host references), a pending argument that is released after guest
entry, an already-resolved global, nested import and bridge data, rejected
values with a guest error but no host stack, a top-level await, an over-budget
resolution, cancellation before late settlement, and unused late resolution
and rejection after disposal. This does not claim Promise instance aliasing,
general thenable inputs, guest-to-host Promise transfers, or every native
promise-allocation failure boundary.

[Code execution options](https://standardagentspec.org/0.2.0/specification/threads/code-execution/#3-options)
are checked before source erasure or guest initialization. An unknown
top-level or `execute` control, including a proposed timeout, or a malformed
option shape settles the handle with `error` and a `TypeError`, with no result,
logs or guest work. The keys inside import, module and global maps are not
option names. The workerd fixture uses fixed invalid inputs and observes that
the guest callback was not invoked, then verifies a valid run on the same thread.

For [Runtime §14.1](https://standardagentspec.org/0.2.0/infrastructure/runtime/#141-isolation),
configured globals and the default console are entry-module bindings.
Runtime-provided namespaces are registered before entry or dependency source
executes, without changing guest-visible global properties during linking,
top-level execution, or dynamic imports. The workerd fixture compares the
global shape at these points and verifies that repeated and concurrent runs
have independent global state, intrinsic prototypes and module counters.
The Worker host prototypes are unchanged; injected labels and captured logs
are scoped to their calls. This is not a comprehensive sandbox audit.

The [module graph](https://standardagentspec.org/0.2.0/specification/threads/code-execution/#33-modules)
tests link sibling and parent modules from a nested entry filename and confirm
that static and dynamic references share a module instance only within that
run. The entry and its dependencies report synthetic `import.meta.url`
values. Synthetic bare modules expose default and named exports, including
string export names. Missing static or dynamic modules, missing named
exports and URL imports settle as `link_error` in workerd. Configuring a
relative or URL key in the bare-import map does not make it resolvable.
No network or host module lookup is used.

Workerd also distinguishes malformed source (`link_error`) from an ordinary
`SyntaxError` thrown during evaluation (`error`). The fixtures cover entry
files, statically and dynamically imported relative JavaScript modules, and
TypeScript source rejected during erasure. JavaScript diagnostics and Sucrase
errors point to the original source coordinates; when QuickJS rejects
already-lowered TypeScript, the diagnostic names the source but omits positions
rather than guessing a source map. An unreferenced module is not parsed.

The workerd [heap budget](https://standardagentspec.org/0.2.0/specification/threads/code-execution/#65-memory-is-capped)
fixture allocates a fixed 512 KiB guest buffer. It succeeds under 2 MiB and
returns `memory` under 256 KiB from entry, synchronous export and asynchronous
export evaluation. Budgets too small for the fixed VM bootstrap settle as
`memory` before running guest code. Invalid negative, fractional or non-finite
limits return a range error instead of reaching QuickJS; a fresh run on the
same thread still succeeds after failures.

The same cap applies when input values enter the guest. The workerd fixture transfers globals, bare import values, and multiple export
arguments at 2 MiB, and checks that 256 KiB produces a structured `memory`
result before the entry or callable export starts, as applicable. A typed
array also tests exhaustion while decoding an input whose transport string
fits. A non-transferable argument instead produces `SerializationError`.

The configured export path also accounts for the guest heap used to encode
its final value. A 32K-element typed array is constructed at both budgets,
including after an await. It crosses intact under 2 MiB. Under 256 KiB its
encoding settles as `memory` with the effective limit and no partial result.
A class instance remains a `SerializationError`, and the same thread can
start a healthy run after either error. These are guest-heap limits, not
limits on Worker memory or host-side encoding. The result does not report
peak heap usage.

A parked async host bridge receiving a fixed 512 KiB value also obeys the
guest cap. The workerd test covers a suspended export and top-level await:
under 256 KiB a native transfer failure wakes the pump and settles as
`memory` without executing the guest continuation or its catch block.
The same input succeeds at 2 MiB; ordinary host rejection remains
catchable, caller cancellation wins if already requested, and a subsequent
run succeeds.

The same fixed-size synchronous bridge return now reports the effective
guest heap limit instead of a caught empty error and false success. The
workerd fixture covers a selected synchronous export, module evaluation,
and a synchronous call inside a resumed async export. Further host bridge
callbacks are fenced after the native transfer fault, and settlement
discards the returned guest value. This does not claim that all purely
synchronous guest instructions stop immediately. Ordinary host exceptions
and unsupported host values remain catchable; a subsequent run succeeds.
Guest-to-host argument encoding also observes the guest heap cap. A
32K-element typed array is constructed at both budgets. At 2 MiB the
bridge receives the original scalar and intact array; at 256 KiB no
host call or later callback occurs, and the result settles as `memory`.
The same fixture covers module evaluation and a resumed async export.
A normal unsupported class argument still raises a catchable clone error
without invoking the host. Built-in console capture follows the same
boundary: the healthy call records both arguments and a subsequent log;
the exhausted call records neither a partial log nor a later log. The
borrowed guest argument handles remain owned by the native callback.
The codec can itself execute a guest getter or a mutated intrinsic.
A nested synchronous bridge may latch a terminal heap fault while its
outer codec still returns valid JSON. The runtime now checks the
latched fault at owned native value-transfer boundaries and disposes
the outer result before invoking a host function, recording a console
call, emitting a report, resolving a bridge promise, or publishing an
export result. An ordinary clone error after the nested fault cannot
mask the memory outcome. Async rejection/reentrant promise resolution
also wakes the parked pump, and a guest loop after the nested fault
interrupts at the next engine checkpoint without replacing it with a
CPU-limit termination. Explicit caller cancellation retains precedence.
Workerd fixtures exercise object getters during outer arguments,
console and report capture, export values (including an unsupported
value), incoming synchronous and asynchronous bridge decoding through a
mutated intrinsic, a then getter during async bridge resolution, and
a synchronous loop after failure. The same programs succeed at 2 MiB
except the intentionally unsupported export; 256 KiB produces the
effective memory limit and no later effect or result. Completed
console/report calls before the fault remain visible. Another run on
the same thread succeeds. Other bridge and near-cap allocation paths,
including additional structured-clone types, are still open.

The workerd [cancellation tests](https://standardagentspec.org/0.2.0/infrastructure/runtime/#149-conformance-checklist)
exercise a guest parked at an await boundary, with reports collected in order
and visible both before and after cancellation. The `report` bridge is
module-scoped and opt-in through `options.report`. Termination preserves the
first reason, sets `running` to false, settles within 50 ms as measured inside
the test Worker, and ignores a late bridge completion without running any
further guest code. The same fixture verifies cancellation before guest entry.
A caller-bridged timer still succeeds after 2.5 seconds, and the sandbox has no
ambient timers. The separate synchronous safety-cap test still terminates a
CPU-bound guest. These timing observations are not a production SLA.

The packed endpoint tests exercise access levels, verified and anonymous
callers, denied mutation, static/dynamic/catch-all precedence, standard error
responses, controller mounting, foreign package scope, request body forwarding,
at-rest QuickJS execution during an active turn, and endpoint writes after
restart. They make no external model or provider calls.

The workerd-only client HTTP harness also exercises authenticated
message reads with filtering and pagination, message deletion (including
tool-result cascade), and binary file reads with the required response
headers. Message acceptance validates and writes attachments in the same
SQLite transaction as the queue entry; a successful response returns the
eventual message ID. The harness verifies a completed message and its file
after restarting workerd.

A pending client input is also addressable by its accepted message ID
before materialization (Client API §§12–13). Deletion recognizes an exact
queued message, atomically removes its durable wake with the history update,
and leaves its uploaded file accessible. The queue drain verifies that the
same ID is still pending both before attachment materialization and after
the asynchronous before-create hook. When all original target-side inputs of an input-only wake disappear
before the initial drain completes, it does not start a phantom prompt
turn from old history; other queued work remains for the next drain.
Deletion later in request assembly remains a separate boundary. Workerd
tests observe the pending WebSocket ID, deny another caller's deletion,
delete while the creation hook is parked, verify no late message frame,
no extra model invocation, preserved prior history and independent successor,
and repeat the successor case across eviction. A separate workerd fixture
deletes a materialized but unclaimed message while an earlier handler is
executing; iteration over the old history cannot deliver the deleted
message, and the next handler input executes once. These checks do not
undo a hook or handler already invoked, or promise cancellation of arbitrary
external effects.

The same opt-in fixture also exercises thread WebSockets through a private
Durable Object binding. Stream tickets use high-entropy tokens, store only a
hash in SQLite, expire after 45 seconds, and consume atomically on the exact
path. Tests cover refusal, concurrent reuse, persistence across workerd
restart, concurrent connections, first status, pending/completed messages,
silent-message filtering, application events and per-connection heartbeat.
An independent workerd fixture verifies the stored ticket deadline against
its issuance interval, sets only that fixture ticket's expiry in SQLite,
restarts the authority, and rejects it even with a valid bearer credential.
A fresh ticket resolves the original caller, not an accompanying bearer.
This tests the expired-record branch, not a 45-second clock or latency soak.
A second fixture uses a trusted message hook to create known-depth visible
and silent records at depths 1 and 2. Four concurrent sockets receive exactly
their HTTP history selection, while status and application events reach every
socket. The recorded depths and IDs survive restart and a reconnect receives
no replay. This checks message-data filtering independently of native prompt execution.
With the client fixture enabled, assistant turns consume the Standard provider
stream. A workerd test gates the second provider delta until the first is visible
on the socket and absent from HTTP history. Visible deltas reach both sockets;
transient reasoning deltas reach only the opted-in socket, whereas finalized
reasoning and opaque reasoning details reach both and match HTTP after reconnect.
A failed partial stream settles the same draft without retrying published output.
The first published delta now has a durable identity-only marker. The final
message write and marker clearance are one SQLite transaction. If the
execution is lost, the recovery pump settles that ID as failed without
reconstructing raw partial text or reasoning, or retrying the provider.
A workerd fault after the final message write but before clearance rolls
back the full transaction; a renewed recovery alarm survives restart
without a new client turn. Recovery emits a single failed record; after a
subsequent successful stream and restart, completed history is unchanged.
Broader nested-prompt message projection and built-in/provider-specific
streaming parity are still open.

[Sub-prompt tool configuration §3.3](https://standardagentspec.org/0.2.0/specification/prompts/#33-sub-prompt-tool-configuration)
now resolves a single path or ordered list from the configured argument using
only the invoking thread's local file store. A workerd provider fixture sees the
exact image bytes for a vision model, placeholders for other files or a text-only
model, and a plain initial user message when attachments are omitted. Named
prompt tools preserve the configuration through another nested call after restart.
A malformed path, directory, or file that exists only in another thread fails
the call before provider invocation; no URL is fetched. This does not verify
provider-native document inputs or the full nested context and hook lifecycle.

[Prompt input validation §5.2](https://standardagentspec.org/0.2.0/specification/prompts/#52-schema-usage)
uses the parsed tool arguments for both initial text and attachment selection.
A workerd provider fixture checks transformed text and a schema default,
verifies that a configured but stripped argument does not reappear, and
confirms no nested provider request for an invalid value. This does not
imply that caller-side tool logs or persisted history contain only parsed data.

[Nested prompt context](https://standardagentspec.org/0.2.0/specification/prompts/#12-optional-properties)
uses its own system, history-filter and provider-message hooks for each request.
`includeChat: true` projects a fresh stable persisted snapshot from the
invoking side; the default focused sub-prompt starts from its initial user
message without persisted history. `includePastTools` governs persisted
tool exchanges, not the nested prompt's in-memory exchanges. The two-sided
workerd fixture checks hook transformations without history edits, a silent
input that becomes eligible only on the next assembly, and a completed
same-side call/result across restart. It excludes the unfinished calling tool
and the other side's tool data and reasoning. Full nested execution provenance, direct named prompt traces,
and the full tool lifecycle remain open.

A workerd fault-injection test rejects the first durable write of an accepted
queue message. The live cache cannot mark it present until SQLite saves it.
The alarm retries the same message ID, the handler sees the create hook's
persisted result, and both message and reply appear once after restart.
This does not prove recovery during a handler invocation or its side effects.

An exception thrown by a handler records a failed delivery on the input
message (`metadata.handler_outcome`), logs a runtime-origin error with
correlation IDs but without raw exception text, and does not fail the thread
or replay that invocation. A workerd test queues another message before the
exception, checks its successful delivery, and confirms after restart that
the failed input and the handler's pre-error write were preserved once.
A separate restart test stops workerd while a handler is waiting, after the
handler writes a message and the client queues a successor. SQLite atomically
records the delivery flag and the in-flight message ID before invocation. On
restart an unreconciled claim becomes `handler_outcome: interrupted` with
a correlated runtime log (or `aborted` for a recorded Stop). The queued
successor completes without repeating the interrupted invocation. The queue
also retains a handler-target message after history persistence until its
claim and acknowledgment commit together. A workerd test resets the process
at this earlier cutpoint and verifies one delivery under the original ID,
without submitting another message to wake the handler. Deletion removes the
unclaimed message and queue entry together. The interval between claim and
the first handler instruction remains ambiguous; external effects are not
guaranteed exactly-once.

[Named tool dependencies](https://standardagentspec.org/0.2.0/specification/tools/#21-tool-dependencies)
are checked before `queueTool` writes anything to SQLite. A workerd handler
test verifies that an empty `uses` list and an undeclared qualified name are
rejected, a local qualified alias is accepted, and a queued function's schema
error is persisted. Queued tools resolve against their recorded calling
package, not the current prompt's display aliases. A foreign endpoint test
restarts workerd before drain, then verifies that its own private tool runs
and an explicitly qualified foreign private tool stays inaccessible.

A separate [ordered tool failure](https://standardagentspec.org/0.2.0/infrastructure/runtime/#5-tool-execution)
fixture returns two function calls from the same model response. The first
throws; the second runs only after the first error has been stored. Workerd
verifies the start, before-store, failure/success and done hooks in order, and
that both results reach the next provider request under their original call
IDs. The final result text from each hook path masks stored thread environment
values marked secret before writing history; the fixture checks provider
input, WebSocket messages and HTTP history after restart. Each result also
publishes the [completion event](https://standardagentspec.org/0.2.0/specification/hooks/#55-tool_call_done)
with its call ID, name and status after persistence. This is coverage for
plain-text function results, not redaction of arbitrary encodings or file
contents, full streaming start-hook timing, or nested-prompt parity.

[Tool hooks](https://standardagentspec.org/0.2.0/specification/hooks/#5-tool-execution-hooks)
now cover ordinary runtime functions within a nested prompt. Workerd verifies
that the nested prompt, not the caller, resolves start, success/failure and
completion hooks. The first call can throw and the second still runs. Start
and done events carry their respective call IDs and status; literal stored
secret values in result/error text are masked after result hooks and before
the next nested provider request. Completion observers cannot rewrite that
text or status. For model-invoked prompts the before-store hook and durable
nested tool result now precede the completion observer. This does not cover
nested agent/prompt tool result hooks, provider-native functions,
direct named prompt trace, broader nested stream parity, or completion hooks
across Stop/handoff.

[Message lineage](https://standardagentspec.org/0.2.0/specification/threads/messages/)
for model-invoked prompt tools now records validated initial input, local file
references, assistant calls and responses, and returned tool records with the
calling message ID and incremented depth. Workerd traverses two prompt levels,
checks reasoning text/details and nested message lifecycle hooks, matches the
same stored records on depth-filtered HTTP and WebSocket reads, and verifies
exact records after restart. Root context and handler delivery exclude nested
rows; the independent nested provider context still uses its existing request
assembly. This does not verify direct named invocations, all recovery boundaries
of partially written model-invoked traces, or nested context reconstruction from the
stored records.

For [reasoning continuation](https://standardagentspec.org/0.2.0/specification/threads/messages/#13-reasoning),
a nested prompt now projects one assistant response with the entire ordered
tool-call batch, followed by its corresponding results, rather than a separate
assistant row per tool. The current assistant's reasoning text and opaque
details stay on that response, using the persisted message when available.
The SDK's per-call `extraContent` stays with each call in this in-memory
exchange. With `reasoning.include: false`, neither reasoning field is sent in
that continuation, without erasing the durable record. A workerd provider
fixture observes both streaming and generated nested responses and both
include settings (including detail-only output), verifies the two results
and exact assistant request, and checks stored history after restart.
The nested request boundary additionally associates an in-memory assistant
row with the actual successful dispatch's model and cached provider instance.
On each attempt, opaque reasoning details and per-call provider extensions
are projected only for the same origin and unchanged row; unverifiable rows
lose these fields, not their portable text, calls or results. The original
records are unchanged. A workerd fixture forces the primary to fail before
publishing its second response, invokes a different fallback, then returns to
the primary. Both stream and generate prove that the primary retains its own
details and extensions, neither provider receives the other's, and both
durable details remain after restart. Before the fix the fallback received
the primary's opaque data. This is conservative nested-loop isolation, not
general provider-format negotiation: cloned or modified prefilter rows
remain unverifiable unless provenance can be established.

Root model responses now commit a private, keyed fingerprint of the actual
configured model/provider and a bound source-message snapshot in the same
SQLite transaction as the final record (and published marker settlement).
The fingerprint uses the qualified model, package revision, model ID, factory
source, resolved connection slots, provider protocol/name and effective
provider options; it does not expose credentials or rely on provider-returned
metadata. The projection preserves only attributable details, including across
restart when that fingerprint matches; changed source rows, unknown legacy
origins, or mismatched dispatch configuration omit opaque details while
retaining portable text and the stored record. Deletion removes the private
origin with its message. Workerd forces root primary → fallback → primary,
then restarts twice with unchanged and changed connection slots: only the
matching primary retains its details, and both recorded details remain
unchanged. The existing two-sided restart and nested tests also pass.
This establishes local configured-provider attribution, not proof of
an upstream router's actual backend or cross-provider format conversion.
Dynamic createFetch configurations do not get durable fingerprints.
Root tool-call extensions (`ProviderToolCallPart.extraContent` in the SDK)
now use the same source binding even if no reasoning was returned. JSON-object
extensions are stored in a private authenticated-encrypted record as ordered
slots, not exposed by the standard tool_calls schema or prefilter hooks.
At dispatch, only the matching origin's unchanged projected call row receives
its extensions. When pairing omits a call, the retained call object determines
the original slot; IDs alone are not used to match metadata. A workerd provider
fixture with reasoning disabled and no primary reasoning output verifies two
distinct extensions, fallback omission, same-provider restart, selective
result filtering and a changed connection slot. The public history has
the same canonical calls and no extension. An additional workerd fixture throws after the private origin write, before
the enclosing transaction commits. Direct inspection of all three SQLite
documents confirms that the new final record and origin roll back while the
published marker and prior origins survive. The recovery alarm settles the
original ID as interrupted without rerunning the provider or tool; a fresh
turn retains its own extension. Removing the encompassing transaction in a
temporary mutation causes the regression to fail. Swapping the encrypted
extension between two messages from the same configured provider fails
authentication (the unrelated original extension still projects); an
unauthorized deletion preserves the origin, while authorized deletion
removes exactly the addressed origin and related results, with unchanged
history after restart. This verifies the specified storage cut and ciphertext
binding, not arbitrary crash boundaries, native extension encodings, or
broader hook interaction.

[Message deletion](https://standardagentspec.org/0.2.0/specification/threads/messages/#6-deleting-messages)
uses the persisted calling order and the conversation's depth and parent
ID to correlate tool results instead of interpreting a provider call ID as
globally unique. It recursively removes rows with explicit parent links and
their corresponding tool results, while preserving other messages and the
thread's files. A workerd client test uses the same provider ID in two root
calls and their respective nested prompts. Denied and faulted deletion
leave history unchanged; the successful nested and root cascades preserve
unrelated calls, results and exact records after restart. The repeat delete
returns 404. Any still-queued messages in the deletion set have their wakes
removed in the same SQLite transaction. A second fixture deletes either the
root caller or its depth-one relay while a depth-two provider is parked
between chunks. The deletion atomically clears the descendant stream marker;
later chunks, nested records and tool results belonging to the deleted
caller are fenced, including the message commit after asynchronous creation
hooks. An intact enclosing caller receives an error rather than replaying
the deleted relay; deletion of the root caller ends that side turn. Previous
history remains unchanged, the provider is not called again for the deleted
branch, and restart and a later independent turn preserve the result.
This is not rollback of an already-dispatched effect, nor coverage of every
active deletion boundary, hook race or malformed lineage.

A further [client deletion](https://standardagentspec.org/0.2.0/specification/threads/client-api/#13-deleting-a-message)
fixture addresses the exact pending ID previously published on the stream,
even though it does not yet appear in ordinary message history. The durable
marker is cleared with the deletion transaction; an unknown or repeated ID
still returns 404. Subsequent stream deltas and final or failed settlement
require that exact marker, including the check after an asynchronous
before-create hook. A deleted root result does not dispatch its proposed
tools, and a deleted nested result is not persisted or replayed. Workerd
covers both root and depth-two streams, denied deletion, the late successful
and failed provider paths, deletion while the final creation hook is parked,
a fault after marker removal before transaction commit followed by a retry,
and restart while the provider remains parked. Unrelated prior records
remain intact and a later independent turn succeeds. Deletion does not
cancel an already-running provider or retract previously delivered deltas,
nor does it imply rollback of an upstream action.

[Thread stream depth and message identity](https://standardagentspec.org/0.2.0/specification/threads/client-api/#16-thread-stream)
now cover assistant-side model-invoked prompts with a durable calling
message and no secret-valued thread environment at dispatch. A workerd
fixture parks a depth-two provider between deltas. Four concurrent sockets
verify depth and reasoning opt-in, the pending ID and parent, generation
order, and the same completed ID and timestamp in HTTP history after
restart. The producing prompt's message hooks still run on the committed
record, not for individual chunks. A provider error or cooperative Stop
after a depth-one delta closes the same partial record as failed.
Direct named invocation without lineage and side-B model turns remain
on the generated-response path. Nested prompts with secret-valued thread
environment also retain that path rather than add raw live secret deltas;
a fixture verifies a literal secret is masked in stored and streamed records
without publishing nested chunks.
This is not a streaming redaction guarantee: split/dynamically changed
secrets, provider-native stream parity, interrupted storage/handoff,
deeper queued calls and other live deletion/termination boundaries
remain unverified. A root and depth-two fixture now interrupt a parked
provider after the first published delta, restart workerd, and recover the
original pending ID, parent, depth, timestamp and prompt as one failed
record with the recovered failed run status on its reconnecting socket.
No partial raw output is stored by the recovery marker and the provider
observations do not increase. Recovery is an authority bookkeeping write rather than a
replay of the message creation hooks. This does not cover every failure
around post-settlement hooks. Recorded Stop recovery is covered at the
boundaries described below. A first-marker fault fixture now throws after
the marker write but before its SQLite transaction commits, for both a root
and a model-invoked nested prompt. No pending or final assistant identity
or raw content/reasoning is exposed for that failed write; the nested caller
receives the error. The primary provider is observed once, the configured
fallback is not invoked, and recovery neither invents a failed record nor
replays the provider. The next independent stream succeeds after restart
and remains in history after a second restart. An ordinary pre-stream
provider failure demonstrates that the same configured fallback works; a
local negative-control run with the persistence-failure guard removed
incorrectly invokes that fallback. This verifies the specified transaction
cut, not arbitrary storage or provider failure semantics.
The client API is still fixture-only.

[Tool choice `none`](https://standardagentspec.org/0.2.0/specification/prompts/#42-tool-choice-behavior)
is sent with unchanged definitions. Both streamed and generated responses
are rejected before dispatch and persistence if they still contain tool
calls, report provider-executed tools, or finish requesting tools. Workerd
verifies ordinary text is accepted; a nonconforming streamed reply closes
the same partial draft as failed without running the function, persisting
its proposal or broadcasting its completion, including after restart. A
nested nonconforming response becomes the parent tool's error, without a
retry through another model. The guard cannot undo a provider-side action
and does not affect independently queued named tools.

[Tool choice `required`](https://standardagentspec.org/0.2.0/specification/prompts/#42-tool-choice-behavior)
retries a clean completion with no tool call at most once in the same model
step. The same request is sent without appending the rejected response to
history. Required-mode streams are buffered until validation: discarded text
and reasoning never create a draft, and an accepted response is published
as a completed message before its call is dispatched. Workerd verifies
one dispatch and durable call/result after the first response omits a call,
and no dispatch, assistant message or model fallback after two omissions.
A finish label alone, an incomplete tool stream or a reported native
tool/search without a runtime call fails without that retry. The nested
generate path verifies the retry limit and terminal native report as an
error of the enclosing tool. These are fixture results: native-only
tool-choice semantics and real provider behavior remain unverified.

A queued tool now publishes its call message and claims only its own queue
entry in one SQLite transaction. Untouched successors remain durable. A
workerd restart after the first tool writes but before its result proves
that the tool is not replayed, an interrupted result is linked by call ID,
and both untouched successors run in order. A restart after result
persistence preserves the committed result; a cooperative Stop records
an aborted result while retaining untouched successors. This is not an
exactly-once guarantee for a claimed tool's external effects, and it does
not make before-create hooks replay-safe.

[Required prompt variables](https://standardagentspec.org/0.2.0/specification/tools/#3-variable-declarations)
now gate a root prompt step after draining queued work but before context
rendering, context hooks, draft publication or provider dispatch. A missing
required value previously allowed a provider request to proceed. The Worker
keeps the accepted input, ends the run with the runtime-specific
`required_variables_missing` reason, and emits only the sorted unresolved
variable names. A workerd fixture verifies two missing values, then an
explicitly configured empty string (resolved, not absent) leaving one
missing value, with no hook/provider calls in either case. After supplying
the remaining secret and reopening durable storage, a new input completes
once; the same fixture checks the thread/agent/prompt/instance precedence,
optional missing value, and no secret in its request or public history.
[Prompt content §2.1](https://standardagentspec.org/0.2.0/specification/prompts/#21-string-prompts)
and [Thread environment §2.3](https://standardagentspec.org/0.2.0/specification/threads/#23-environment-variable-resolution)
also constrain environment interpolation. Previously the built-in renderer
inserted secret thread values and agent/prompt/instance defaults directly
into the provider system message. Both inline and structured environment
parts now permit only explicitly text-classified thread values, excluding
scoped/runtime-only values regardless of classification. The same workerd
fixture tests actual provider requests after restart: synthetic secret and
all three non-thread defaults are absent, text is present in both forms,
and executable code can still resolve each value. This does not sanitize
arbitrary hook-authored system messages, static prompt literals, or other
untrusted interpolation sources.
The ordinary required variable in the scoped-child fixture now has a normal
prompt default without being promoted into the scoped bootstrap request.
This covers root prompt steps. Function tools now also validate their
required variables before invoking the body through the shared named/model
dispatch; missing values yield a correlated tool error rather than executing
the body and discovering the missing value during a side effect.
[Function tool environment defaults](https://standardagentspec.org/0.2.0/specification/prompts/#32-tool-configuration-with-environment-values)
previously disappeared from the resolved tool specification. Root and nested
model calls now retain that configuration in an invocation-local async
scope, below thread and agent values and above the active prompt/instance
fallback. It is not copied into persistent env, a named child call, sibling,
queued call or new conversation flow. Configured values default to secret:
tool result/error/stack text, structured error string values, and emitted
event text are masked before the scope exits. The workerd fixtures verify
missing required values (no body execution), valid configured defaults,
different defaults for different functions, direct and queued named calls
without those defaults, ordinary siblings, nested model calls, an authorized
at-rest read during a configured invocation, and thread overrides after
restart. The fixture provider also rejects any request containing the
synthetic secrets. This does not prove redaction of arbitrary attachment
bytes, hook-authored content or all environment sources.

Nested prompts now resolve their own defaults and required variables before
persisting nested input or dispatching a provider. Their defaults and model
tool configuration live in a separate invocation-local scope; root defaults
are not inherited, and a nested function retains the current prompt scope
beneath its own configured defaults. Thread and agent values still take
precedence. Configured nested values no longer mutate root defaults or
siblings. A workerd fixture uses an outer-only variable to reject two nested
model calls (including one at depth two), a direct named call and a queued
named call, with no missing-prompt provider invocation or nested input.
The positive nested prompt resolves its own defaults and configured override;
its model-selected function sees those defaults, while the root sibling sees
only its root defaults. Its known synthetic secret is masked in stored and
returned text, and the next provider request rejects any leakage. The
nested generate path is used when these defaults contain nonempty values
rather than publishing raw stream deltas. History remains identical after
restart. This is not exhaustive proof of arbitrary provider extensions,
attachment bytes, hook-authored content, all environment sources or
user-account environment resolution.

Root model response text and reasoning previously bypassed the thread
redactor, including live WebSocket deltas. Known resolved thread, agent,
prompt, tool configuration and root-prompt-declared instance environment
values now share the text redactor; only explicitly text-classified thread
values are excluded. The lookup does not enumerate instance bindings.
The root model uses the nonstreaming path when known nonempty secret
values are present, and masks final text and reasoning before creating
the message, including the failed-draft and model-error text boundaries.
A workerd provider intentionally echoes four synthetic values from thread,
agent, prompt and declared instance sources: its final text and reasoning
are masked, no raw chunks are emitted, and its history survives restart.
The next turn verifies a runtime function returns the same four masked
values in its tool result and JSON event, and the next provider receives
no raw credentials from history. This does not cover arbitrary provider
metadata, tool-call argument or attachment content, unlisted instance
values, dynamic changes during an already-started stream, or hook-authored
messages.

Nested model dispatch now uses the same known-secret decision before
publishing live deltas. The invocation scope includes only the nested
prompt's declared variable names; their instance fallback is redacted
without inheriting the caller's declarations. A workerd provider echoes
the agent default and a nested-only declared instance value in both
text and reasoning. Neither is transmitted as a raw delta or returned
to the parent model, and a thrown provider error is masked before
leaving the nested scope. The same test reopens durable storage and
checks the error on a further turn, then shadows the agent default with
explicit thread text. This leaves only the declared instance secret:
the text label remains visible and the instance value is still masked
without raw deltas. Arbitrary instance-access names outside declared
prompt variables, dynamic stream changes, and
provider extension/attachment content remain outside this model coverage.

Function invocations additionally carry their own declared variable names
in the existing invocation-local scope. The known-secret lookup combines
only those declarations with the current prompt's declarations and
resolved defaults, not with other tools' declarations. Previously a value
available exclusively through a tool's declared instance fallback could
escape in a direct return, queued/model result or event. Workerd now
verifies the actual synthetic instance value is masked in model-selected
success/error results, direct success/structured error/stack/thrown
exception, a queued named result, a nested function result, and all seven
emitted events. The fixture provider rejects any raw value in a subsequent
request, and persisted history reopens identically. Masking occurs before
the function's declaration scope closes, rather than relying on the
caller's different scope. Secret values accessed outside declared names,
hook-authored output, arbitrary keys and binary attachments remain open.

[Hidden lifecycle relationships](https://standardagentspec.org/0.2.0/infrastructure/runtime/#73-optional--immediate--hidden-branches)
remain accessible to runtime code but must not be offered as model tools.
Named `queueTool("subagent_create" | "subagent_message" | "subagents", ...)`
previously fell through named registry lookup and returned unknown-tool
errors. The queue dispatcher now recognizes these reserved lifecycle names
only on the code-queued path, using the entry's side and the owning agent's
relationship namespace. It keeps the original durable claim/result path;
model-facing lifecycle specs still filter hidden relationships. A workerd
prompt fixture directly invokes a hidden child and queues creation, later
input, visible child creation and listing with exactly one result per
original call; disabled and over-cap creation return actionable errors.
Both hidden children are omitted from the model's declared tool choices
and its listing, and attempts by the model to guess the hidden relationship
for create or message are rejected. Child input and echo records survive
restart. A handler fixture also queues the three reserved operations and
parks before claim; after eviction, the unclaimed original IDs execute
once, the interrupted handler is not replayed, and the same child receives
both inputs in order. This does not establish recovery after an individual
lifecycle operation's side effects begin, nor all cross-package lifecycle
scopes or deferred scoped-variable bootstraps.

A [named queued handoff](https://standardagentspec.org/0.2.0/specification/tools/#21-tool-dependencies)
can transfer ownership between model steps. Workerd verifies that a function
declaring a qualified agent dependency queues one call and hands off the
same thread without another source model response. The queued call/result
IDs survive restart and the next user message uses the receiving package.
With a second already-queued function, the successor retains its declared
source namespace but executes under the new owner in a different flow;
the handoff and successor each produce one correlated result. The old
execution exits the drain before claiming that successor. This covers a
named handoff with no mapped initial input. For that direct queued
handoff, the ownership transaction also records the committed transition
against the exact in-flight draft ID. On recovery, this authoritative
internal transition is settled as a correlated success rather than an
ambiguous tool failure; the missing source hook/result pipeline is not
replayed. When the same target still owns the interrupted running thread,
its old status settles atomically with the claim/result. Workerd parks
after the ownership commit before the source result and restarts, with and
without a previously queued successor. The claim is not replayed; without
a successor the thread waits for human input, and with one the untouched
source-namespace tool is executed once in a new target flow. The same
thread, original claim and results survive a second restart and later input.
Previously the committed transition was reported as an unknown error and
the no-successor thread was left failed. This covers that specific commit
boundary. A second workerd fixture parks after the ordinary result is
committed and the queue claim is cleared, before the source status settles.
That cut formerly left the completed transition's thread failed on restart.
A generation-bound settlement receipt now survives claim clearance and is
retired atomically with the terminal status (or when its exact owner/run
generation is superseded). Recovery of the old run keeps the existing result
byte-for-byte; an authorized Stop recorded for that generation settles it
as aborted_by_user without reversing the committed handoff. Both variants
recover without new input, then process later input under the target;
ordinary uninterrupted handoff clears its receipt. A further workerd fixture
injects a synchronous fault after both the new owner/arguments and the
direct queue-claim receipt have been written, but before their transaction
commits. A source result hook parks before result persistence. The actual
SQLite rows retain the original owner/arguments, the original claim with
no handoff receipt, and any unclaimed successor. After restart without
new input, the original call is settled as an interrupted error, not
a successful handoff. With a successor, it executes once in a new source
flow; without one, the lost run fails. Later input uses the source owner.
Temporarily removing the outer transaction makes the fixture fail at the
uncommitted claim receipt assertion. This verifies rollback at this
boundary, not arbitrary source hooks/effects or all ownership races.

The named queued prompt case is covered separately. A foreign endpoint
invokes a function declaring its private prompt dependency. Three calls
remain queued while the host thread's handler is occupied. Workerd restarts
before the first claim, then again after the first nested provider has
started but before its result. The interrupted call is linked to its
original queue ID and is not replayed. The invalid successor is rejected
by schema validation without reaching a provider. The valid successor
receives only the parsed, trimmed argument and calls its own package's
private function, then returns the nested text and tool result to the host
thread. Both the prompt and provider names collide with local definitions;
the provider trace and the private function result verify origin scope.
All three correlated results and the exact provider trace survive another
restart. The original durable claim message is now the parent of the
validated nested input, and that partial trace survives interruption with
no replay. A separate interrupted queued-prompt fixture deliberately reuses the active
claim's call ID in a completed nested runtime tool. On restart the nested
result remains committed, the root claim receives its own interrupted
result, and the untouched successor runs once. Recovery no longer treats
an unrelated nested result as settlement of the root claim.
The invalid successor has no nested records. The successful
successor has its own input, model call, tool result and final response, all
linked to its distinct claim at depth one. Lifecycle hooks execute in the
producing package and observe their committed record; a separate fixture with
no prompt hooks resolves the owner agent's fallback in its own package,
while the provider remains foreign. This does not establish recovery within
an individual nested tool effect, post-result hook replay, direct named
invocation lineage, or arbitrary external side-effect recovery. A separate
foreign queued prompt fixture checks the pending and completed record and
one content chunk under its committed claim, with owner lifecycle hooks.

The fixture also exercises authenticated HTTP Stop. Stop signals an active
execution, settles it as idle with `aborted_by_user`, leaves the thread open,
and does not emit a new frame or store a message on an idle repeat. Tests cover
a canceled provider stream, a cooperative handler, a handler awaiting a QuickJS
guest, and delivery of a later queued message. Package-side synchronous code or
external side effects that do not obey the abort signal cannot be rolled back.
A workerd restart fixture parks a deliberately noncooperative provider after
its first published delta and queues an independent successor. When Stop is
accepted before eviction, the existing alarm recovers the exact run; when
requested after eviction but before recovery, Stop now binds to the durable
running record and wakes recovery instead of returning a false success.
Both paths settle the published identity once with null content/reasoning
and an aborted outcome, publish the idle aborted status before successor
execution, preserve the queued successor's ID and leave the thread open.
Neither path replays the interrupted provider; another restart and a later
independent turn show that the stop does not leak into later executions.
Denied Stop and an idle repeat remain harmless. This does not cover every
stop/settlement storage failure, cancellation race, nested or external effect.
The fixture is not a deployment profile.

The fixture now lists executable package entry agents and supports creating,
listing, reading and updating client-managed threads. The identity resolver
supplies an authoritative tenant; ordinary listings show only the caller's
threads, and administrative listings remain tenant-scoped. Client-created
threads start idle; enabled immediate child relationships are persisted
recursively during creation without kicking execution. A workerd test
checks the idle parent, child, and grandchild before any input and after
restart, then verifies that the first handler sees the same descendant IDs.
Previously deferred experimental records still bootstrap on their first run.
Tested metadata and queued work survive workerd restart. The
fixture directory groups rows by tenant and initial package and fans out
across the installed catalog; a production deployment still needs bounded
indexing, a real identity adapter, and a public-endpoint locator where needed.

A separate [object-form](https://standardagentspec.org/0.2.0/specification/subagents/#32-immediate-spawning)
fixture starts an enabled hidden child and a visible peer before input, gets
the opted-in name and description hints from the caller's environment, and
omits the hidden branch when its optional flag is off. Declared scoped values
are not inherited by a sibling or propagated by later parent updates. Only
the granted child reads its own encrypted copy after restart: the test also
checks the SQLite files for absence of the synthetic plaintext. Scoped names
are excluded from the built-in prompt renderer (both inline interpolation
and structured env parts); the parent model can list its visible child but
not its hidden one. This is coverage of runtime-owned transfer and rendering,
not a storage guarantee for trusted code that separately writes a secret.
No optional bootstrap-model pass is used.

For [Subagents §5.2](https://standardagentspec.org/0.2.0/specification/subagents/#52-scoped-variable-bootstrap),
an on-demand `subagent_create` now checks directly configured child-side
prompts for missing variables declared both scoped and required, after
validating the invocation arguments and before creating the child. Transferred
values and the child-side defaults are recognized. An existing blocking
continuation does not require provisioning again. The fixture returns an error
with a durable request ID; authenticated
`GET /threads/{parent_thread_id}/variables/{request_id}` returns only missing
names, never values or invocation arguments. Requests are bound to the parent
record, issuing side and relationship, capped at 16 unexpired records per
parent and expire after five minutes. A handoff invalidates its outstanding
requests, even if the original agent later owns the thread again. Workerd
covers exact parent and tenant authorization, expiry, deletion, and normal
creation with configured scoped values excluded from built-in prompt rendering.

The fixture also supports `POST` for direct, nonblocking model-originated
creation of a prompt-backed child with original mapped text and/or
thread-local attachment paths and a mapped display name, without immediate
descendants or after-create hooks. It
keeps the original validated payload encrypted while pending. Only the exact
parent owner can submit a strict `{values: {...}}` object with the requested
names, never replacement arguments. The runtime rechecks current authority,
relationship, capacity and missing scope after parsing. One SQLite transaction
creates the child with encrypted runtime-only values, copies selected files
to child-local paths, inserts the original initial queue entry, and consumes
the request, clearing the deferred payload.
A recovery alarm is armed before commit. The `202` response identifies the
accepted child, not a finished session; read the same receipt by GET if the
response is lost. A repeated POST returns conflict and cannot change values
or create another child. Workerd covers concurrent submissions, rollback at
queue write, restart after commit and before dispatch, and absence of the
synthetic submitted values in plaintext SQLite and built-in child rendering.

For mapped attachments, the runtime binds the original ordered paths plus a
fingerprint of stored metadata and file bytes inside the encrypted pending
payload. The same parent-local objects are rechecked synchronously in the
acceptance transaction before copying; replaced or missing files fail closed,
and a queue write failure rolls back the copies and receipt. Limits for
this path are eight references and 4 MiB total. Workerd recovers the exact
committed child-local paths and bytes after restart and verifies file-only
input, cross-thread isolation, rejection of foreign paths, URLs and inline
content, and rejection of substituted paths at POST.

For [Runtime §7.4](https://standardagentspec.org/0.2.0/infrastructure/runtime/#74-initial-payload-mapping),
a nonblank string selected by `initAgentNameProperty` from the validated
creation arguments becomes the child display name. The lifecycle tool still
requires its explicit name, used as fallback for an absent, blank or non-string
mapping. The runtime keeps the input arguments unchanged, saves the mapped name
in the parent registry and child record, and initializes a client-editable
`name:<value>` thread tag. An existing blocking child keeps its original name
during continuation. Deferred acceptance uses only the encrypted original
arguments and rechecks the mapping property; the name and tag roll back on
failed acceptance and survive restart after commit with the original input. The immediate
`nameEnv` behavior is unchanged.

Older discovery-only requests cannot submit. Unsupported blocking, handler,
immediate and creation-hook flows fail closed; this is not full scoped-variable
graph coverage or proof of exactly-once external effects. Other attachment
representations, transitive child-graph discovery,
handler/tool declarations and immediate bootstrap edge cases remain open.

Client-managed threads can also be deleted recursively. SQLite first fences
the entire descendant set against new work and late writes. The runtime
signals active runs, closes streams with code 1000, and removes message,
attachment, queue, effect, metadata and KV rows together. The retained fence
contains UUIDs only. A simulated post-fence failure stays closed to work after
workerd restart, and an authorized retry finishes the deletion. Non-cooperative
runs cause a retryable failure rather than a false confirmation; exhaustive
storage and crash coverage is still release work.

Packed catalog installation checks each declared tool `uses` list against
its namespace before opening a thread. Local tools and prompts, installed
public entry agents, and built-in lifecycle tools can be named. Misspelled
or private foreign dependencies and malformed declarations fail installation.
An entry agent's disclosed parent hook must be present even if no host agent
composes it yet. Required hooks with an invalid type, missing implementation,
or user scope are rejected before namespace wrappers are applied. The workerd fixture exercises both accepted and rejected
catalogs; it does not infer dependencies from tool bodies.

The optional build-time [packed discovery](https://standardagentspec.org/0.2.0/distribution/packaging/#discovery)
command reads one trusted project's `node_modules` (including scoped packages)
and `agents/packed` directories:

```sh
node scripts/discover-standard-packs.mjs /path/to/trusted/project .runtime-standard-packs.ts
```

Import the resulting `discoveredPacks` map into the Worker entry's
`standardHost`. Generation reads metadata without executing packages.
It emits static imports, rejects duplicate IDs and entry paths outside a
package, and checks runtime export metadata against package.json when the
Worker loads the bundle. As with manually supplied packs, imported modules
must be trusted by the operator. This profile supports file-based ESM root
exports in explicitly scanned directories; it does not walk dependency
trees, install packages, or implement arbitrary conditional resolution.
Workerd executes an agent discovered in the development directory; scoped
npm discovery and rejection cases are checked independently by Node tests.
A separate interoperability fixture creates a real offline npm tarball of
a scoped, conventional ESM package (manifest, entry module and declarations)
and extracts it into the fixture project's node_modules before discovery.
The unchanged installed files are checked against the package source. The
pinned, unmodified Node reference runtime loads that installed package by
name; workerd uses the same discovered entry in its static bundle. Two
sequential inputs exercise a private tool, schema, prompt and system hook,
synthetic provider call/result, QuickJS arithmetic, private agent lookup
and persisted KV. Both profiles reopen storage between turns and produce
the same normalized message/tool trace, amounts (51 and 48 cents, running
total 99) and terminal reason. The Worker also rejects external creation
of the private helper and returns the npm-origin package signature for
both definitions through the package's own endpoint. No registry or model
network calls are needed. This is one controlled packaged artifact, not
general third-party package or provider certification.

An independent published npm artifact is also exercised, the MIT-licensed
[`@cintelisai/motion-agent@0.2.0`](https://www.npmjs.com/package/@cintelisai/motion-agent/v/0.2.0).
The test-only project installs its pinned registry tarball and dependencies
with npm ci and lifecycle scripts disabled. Its lockfile retains the exact
SDK 0.45.10 required by its Anthropic provider, independently of the
Worker runtime's 0.45.14 SDK; both declare spec 0.2.0. No package/provider
source is copied to or modified in this repository. Selected installed
source bytes (manifest, entry, agent, model, prompt, tools and engine) are
checked against SHA-256 digests of the published tarball. Conventional
build-time discovery imports the package's unmodified ESM root export.
The unmodified Node reference runtime needs Node's `--conditions=import`
for this import-only package export because its loader uses require.resolve.

The same synthetic user message drives both profiles through the actual
published Anthropic adapter and real package tools: motion_reference,
create_animation, then the final response. A fixed synthetic transport
rejects other destinations and keys; Node uses nonstreaming and workerd
uses streaming Anthropic-shaped responses. The normalized request histories,
tool names/call IDs, message/result histories and final idle reason match.
The tool actually produces a checked, script-free SVG rather than a stub
attachment. Workerd returns its exact Node-matching bytes through the
authenticated file route, denies the visitor, serves active SVG as an
attachment, and preserves the same message history and file after reopening
Durable Object storage without a new provider request. The SHA-256 filename
prefix, reported byte count and motion duration are independently checked.
The same fixture project also installs the MIT-licensed published
[`@cintelisai/diagram-agent@0.2.0`](https://www.npmjs.com/package/@cintelisai/diagram-agent/v/0.2.0)
without changing its package or provider source. Its `#wasm-module` conditional
import selects the precompiled Rust `drawgen_core.wasm` via the workerd build,
while the Node profile uses the default loader. The dry-run Worker bundle
contains both QuickJS and the original diagram Wasm (exact SHA-256), without
the Node base64 module payload. Miniflare supplies both compiled Wasm modules.
The original `spec_reference` and `create_diagram` tools run in the same three
synthetic provider steps. Node/workerd request and message histories,
terminal reason and generated SVG bytes match. The diagram checker reports
one page, six cells and zero errors/warnings; the embedded draw.io XML has
the requested source, sink and connecting edge, and independently hashes
to the filename prefix. The authenticated file download and exact history
survive a workerd restart without provider replay, as for the motion agent.
Each scenario uses a separate fixture tree and synthetic transport.

The mock is not an actual Anthropic account/model, a model-quality benchmark
or a production provider/Worker deployment. No credentials or private inputs
are used. These are two reviewed external artifacts from one publisher and
one provider; broader package layouts, unrelated packages/providers and real
application integration remain open.

A trusted Worker may also supply a static unpacked definition map and
revision as the fourth argument to `standardHost`. Unpacked agent IDs are bare
in the client API; the internal scope is reserved and never accepted as a
client agent identifier. Global definitions see their own scope and qualified
public packed entry agents, while packed code cannot load global or foreign
private definitions. Named calls from at-rest endpoints resolve in the
endpoint's scope even when a different package's prompt is running. Local and
packed endpoints share the same thread URL namespace and collision checks.
Workerd covers execution, client access after restart, route conflicts and
scope isolation.

For the [Builder-style project layout](https://standardagentspec.org/0.2.0/getting-started/examples/),
generate the unpacked catalog alongside the packed map:

```sh
node scripts/discover-standard-local.mjs /path/to/trusted/project .runtime-standard-local.ts 1.0.0
```

Pass `discoveredLocal` from that generated file as the fourth argument to
`standardHost`. Use a catalog revision that identifies your Worker build and
regenerate before bundling. Directories under `agents/` named `agents`,
`prompts`, `tools`, `models`, `hooks`, `handlers` and `effects` each supply
default-exported `.ts` or ESM `.js` definitions keyed by their file stem.
Keep other code outside those directories and import it normally. The scan does
not recurse in definition categories. It walks `agents/api/` recursively for
[file-based thread endpoints](https://standardagentspec.org/0.2.0/specification/threads/endpoints/#2-file-based-routing).
It skips hidden entries and type declarations, rejects duplicate IDs and
symlinks in the scanned entries, and does not execute modules during discovery.
Only bundle trusted source and dependencies: these definitions execute as
Worker code, outside the guest sandbox. No client chooses a source path.
Workerd starts the discovered local agent and invokes its JavaScript tool.
It also dispatches default GET and nested method-suffixed POST routes with
decoded parameters, tests authentication, rejects a route collision with an
installed package, and reopens the local thread after restart.

[Direct handoff composition](https://standardagentspec.org/0.2.0/specification/agents/#6-required-parent-hooks):
an eligible agent referenced directly as a prompt tool contributes its required
hooks on the parent. A workerd fixture observes the target package's before
hook, the explicit prompt hook, and the target's default after hook in order,
with target-package provenance and the original parent thread. A disabled
explicit child does not add another copy. A target with a different human
side is not offered and does not contribute hooks. The same thread resumes
in the target package after handoff without the original requirements on the
target's subsequent prompt requests. This does not cover every tool result
hook during ownership change or queued handoff completion; see nested dispatch coverage below.

[Direct handoff initial input](https://standardagentspec.org/0.2.0/specification/prompts/#33-sub-prompt-tool-configuration)
uses the receiving model side's schema. Configured text and file paths use
only parsed values. Text, attachment-only input and ordered attachments
are delivered from the human perspective of the same thread, without a
new child or execution of the old owner's remaining model-call batch.
A SQLite transaction switches ownership and writes the input queue together;
a workerd fault injected after both writes but before commit rolls back both.
The workerd fixture checks A/B orientation, exact projected image bytes,
non-image placeholders, a same-thread reference after restart and rejection
of invalid schema or missing, other-thread, directory and URL attachments.
A handoff without mapped input still waits for the next turn.

Nested prompt calls now use the same compatible-agent check, packed alias
and input mapping as top-level direct handoff tools. Once
the owner changes, enclosing nested prompt loops stop dispatching tools and
do not submit another provider request. A workerd fixture transfers from two
nested levels through a cross-package alias that shares a short name with a
local tool. It observes one input with schema-trimmed text, ordered image/file
references in the original thread, no later source tools or model requests,
and a durable target owner and input after restart. A separate input naming
another thread's file leaves the original owner in place and the source
prompts finish normally with the validation error. This does not establish
complete trace settlement across a handoff, queued handoffs with mapped input, or all source/target hook timing.

A [queue recovery](https://standardagentspec.org/0.2.0/infrastructure/runtime/#9-queue-and-delivery-semantics)
fixture parks the source turn after the ownership-and-input transaction,
before the source tool result or any target dispatch. A client-started pump
used to spend its one fallback alarm waiting on the same live turn without
renewing the wake. A busy alarm now preserves a successor without launching
another pump or overwriting another pending alarm. Workerd restarts after
that renewal and recovers via the alarm with no new client turn. The target
receives the original input ID, same thread and same ordered file references;
the test verifies projected image bytes and no replay of the source call
batch. The source result was not stored at this cut and is not fabricated.
This does not prove atomicity with the outgoing result, recovery after target
dispatch, file immutability before delivery, or provider-native PDF input.

A second workerd recovery fixture starts the pump from a scheduled effect
rather than an inbound client turn. A Durable Object runs only one alarm
handler at a time: awaiting the whole pump there used to block its successor
watchdog. The alarm handler now returns after the recovery write is synced,
while the single pump remains registered with `waitUntil`. The deferred
fixture effect queues two inputs; the first parks after a durable handler
claim. The real successor alarm renews while that turn is still running.
After workerd restart, with no request that starts a turn, the live claim is
marked interrupted and the unclaimed input completes under its original ID.
The effect and first handler are not replayed; once idle, no watchdog remains.
The test uses a shorter fixture delay but the same storage and alarm paths.
This covers the specified interruption point, not failure inside an
uncheckpointed effect, deployed alarm availability, or external exactly-once
delivery.

### Managed account-environment authority

[Threads §2.3](https://standardagentspec.org/0.2.0/specification/threads/#23-environment-variable-resolution)
supports an optional trusted synchronous account resolver in the Worker host.
It receives the canonical managed tenant and stored thread owner, not the
HTTP caller or client variables. An undefined value falls through to the
instance resolver; an authority failure rejects without fallback or leaking
its exception. Account values are not copied into persisted thread settings.
The existing own thread, agent, tool and prompt values retain precedence,
including nested prompt configuration. The explicit instance-only accessor
continues to read exclusively from its instance authority. Known declared
account values are masked at the existing output boundaries even when the
declaration is text. The workerd fixture checks two accounts in the same
tenant, another tenant, admin reading the owner's thread, an anonymous
thread, empty and missing values, thread and definition shadows, authority
failure versus missing value, root and nested invocation, and restart.
This is a binding adapter, not a deployed identity or account directory;
user profiles, user endpoints, async authority access, and broader secret-output
coverage remain open. See explicit scoped grants below.

### Optional relationship flags and hook composition

[Subagents §1 and §5](https://standardagentspec.org/0.2.0/specification/subagents/)
and [Hooks §1.3](https://standardagentspec.org/0.2.0/specification/hooks/#13-hook-scoping)
use the thread environment precedence for optional relationship selection.
Immediate expansion, child hook composition, the model's lifecycle schema,
and direct/queued lifecycle dispatch now share the synchronous underlying
value resolver. Model-facing tools are assembled again after the context
hooks for each request; an obsolete model call still cannot create a child
if its flag was disabled after request assembly. Handler and settled scopes
do not retain an earlier prompt's defaults. Deferred scoped acceptance
rechecks the stored owner, thread overrides, agent and owning-side prompt
defaults and host authorities, including hooks that block the current
bounded acceptance path. Workerd verifies account enable and veto over
instance defaults, agent and prompt overrides, empty thread veto, hidden
but enabled child hook/code behavior, nested default isolation, a flag
change between model steps, rejected stale and queued calls, and restart.
A second fixture accepts an authorized deferred create after restart and
rejects both a newly disabled relationship and a newly enabled required
parent hook without creating either child. These cases do not establish all
concurrent flag changes or deferred hook execution.

### Explicit scoped environment grants

[Subagents §1/§3.2/§5.2](https://standardagentspec.org/0.2.0/specification/subagents/)
and [Threads §2.3](https://standardagentspec.org/0.2.0/specification/threads/#23-environment-variable-resolution)
allow explicitly named relationship environment values to be transferred
to a child. The transfer uses the active parent's ordinary resolution
precedence (at deferred acceptance, the persisted owner and owning-side
prompt). Only listed keys use those sources; an ungranted child-scoped
variable does not inherit the parent's thread value but may resolve from
its own account or instance. Empty strings are resolved values. Required
scoped prompt inputs use the same child-account fallback in the bootstrap
gate, so an already resolved input is not requested again. Runtime-only
explicit grants remain secret-classified even after a text classification
attempt and are included in known-secret masking.
The workerd fixture rotates a synthetic account authority across restarts:
an immediate and an ordinary explicitly granted child retain their copied
values, while an ungranted sibling resolves the current account value.
A deferred create requests only the missing input, rejects extra input and
a stale request when the previously resolved account value disappears,
and accepts the current account value alongside the supplied missing one.
Definition/thread/instance priority, an empty grant, encrypted SQLite
storage for the tested credentials, and redacted model text/reasoning
after an attempted type change are checked. The test does not establish
atomicity across arbitrary authority changes or general prevention of leaks
from arbitrary code. See scoped definition graph coverage below.

### Reachable scoped declarations and propagation

[Tools §3](https://standardagentspec.org/0.2.0/specification/tools/#3-variable-declarations)
and [Threads §2.3](https://standardagentspec.org/0.2.0/specification/threads/#23-environment-variable-resolution)
fence inherited thread values at scoped declarations, while values
provided to the declaring thread can flow to its own unscoped descendants.
The same graph walk is used for child creation and later propagation.
It follows both owning-side prompt roots, model callable references,
nested prompt tools, declared function uses, and compatible same-thread
handoffs in the target agent's namespace; it tracks visited qualified
definitions per owner so declared cycles terminate. It does not scan
unreachable package internals, follow text includes as callable graphs,
or conflate composed child threads with the current thread. Explicit
relationship grants retain their runtime-only copy fence. New child
records distinguish declarations from grants; older records' persisted
runtime-only flags are preserved conservatively, without a migration.
Propagation also updates the exact value and classification in a
materialized child after saving the durable record, rather than leaving
its cached thread environment stale.
Workerd tests nested prompt and function-use scoped declarations,
a declared dependency cycle, a qualified foreign handoff target, an
unreachable declaration, actual nested prompt and named function
execution, sibling inheritance, initial/late descendant creation and
propagation from the declaring child, and restart. Handler/hook code
without declared dependencies, broader graph/cross-package cases,
legacy scope migration and required bootstrap discovery beyond direct
side prompts remain open. No unused optional tool is made a required
input by the inheritance fence.

### Scheduled effect claim and recovery

[Effects §2–3](https://standardagentspec.org/0.2.0/specification/effects/#3-execution-semantics)
require asynchronous scheduling and preservation of scheduled arguments.
The alarm pump now atomically removes a due effect by its exact ID and
records a private claim, then waits for durable storage before dispatch.
The bounded last-64 terminal receipts record ID, qualified name and
timestamps with completed, failed or interrupted outcomes, without
copying scheduled arguments or exception text. An invocation whose
claim remains after eviction is classified as interrupted; it is not
replayed. Later pending effects and independently queued input retain
their own IDs and arguments. Completed means the handler returned, not
that an external service delivered a result. Cancellation removes only
an unclaimed pending item; it is not rollback of an invoked handler.

Workerd tests the claim/queue transaction rollback after both writes
and a retry with the exact pending arguments, an interrupted handler
with an already-recorded synthetic side effect, pending successor and
throwing effects, cancellation before claim, queued input and restart
again after settlement. Tests read SQLite receipts and independent
fixture observations; no external effect service is called. The normal
idle decision effect and alarm watchdog recovery remain covered.
The live effect owns the thread from claim through final storage sync.
Conversation starts on that thread are deferred until the effect releases
ownership; its execution context remains null for independent decisions.
During that ownership, direct injection commits the persisted message and
its matching durable queue wake atomically, through the ordinary message
hooks. Draining recognizes the already persisted ID, so no message or hook
is repeated. A fixture injects a silent user message, queues another, and
parks while an independent client queues a third. The handler cannot run
until release or restart; both paths deliver the original IDs in order,
with one invocation of each lifecycle hook for the injected message.
[Messages §4](https://standardagentspec.org/0.2.0/specification/threads/messages/#4-queueing-messages)
maps roles to the side that acts on them. The queue drain materializes
message entries in order but acknowledges only the active prompt/human
side's wake; handler messages continue to be acknowledged at their own
durable claim. Previously the earlier human wake could consume the
opposite prompt's pending wake and park without any model invocation.
In workerd, the two orientations (A prompt/B human and A human/B prompt)
both preserve the injected human-facing record, two prompt-facing
messages including a silent one, and their correct provider perspective.
The second case evicts the worker with all three original wakes pending;
both cases perform one model invocation and clear the queue without
re-creating messages. A later restart preserves the result.
Explicit thread termination ([Runtime §10](https://standardagentspec.org/0.2.0/infrastructure/runtime/#10-termination-semantics))
also aborts the active effect's separate cancellation controller, without
manufacturing a conversation execution. Its durable claim settles as
interrupted even if the native handler ignores cancellation; the pump
does not dispatch the retained queue or pending effects on the terminated
thread. Effect-originated QuickJS handles use that signal, and independent
decisions combine it with the caller's signal. A retained effect state
interface carries its original lifetime even when a different request
invokes a callback holding it. Late work and guarded ThreadState mutations
are rejected, including the tested KV, file, message, tool, scheduling,
event and code operations. Independently accepted turns on another thread
do not inherit the effect's scope.
Workerd tests an explicitly terminated non-cooperative native handler,
a yielded QuickJS guest (including late bridge completion), and a
cooperative synthetic decision provider. All settle the exact interrupted
claim before release; late callbacks cannot write via the retained state,
the previously accepted message and pending successor remain inert, and
restart preserves the same terminated history and receipt. New input and
effect scheduling are rejected; authorized non-work inspection remains
available. No arbitrary native JavaScript is forcibly preempted, no
already committed writes are undone, and external work already started
by the handler may continue.

[Thread Client API §10](https://standardagentspec.org/0.2.0/specification/threads/client-api/#10-deleting-a-thread)
also cancels effects in the selected recursive deletion set after the
durable fence is committed. Deletion waits for the selected runtime effect
ownership to settle (including its storage barrier), not for a detached
native callback. Workerd exercises deletion of a root and two descendants
with a parked native effect, deletion of only a child subtree with a yielded
QuickJS guest, and a synthetic decision provider with a deletion fault after
the fence. In each case an independent thread on the same managed DO
finishes its already accepted handler input before native release. A
callback invoked through that surviving thread cannot write through the
deleted effect's retained state or its retained parent view; the surviving
parent's registry is pruned only for the deleted child. The original
synthetic file and queued input, pending effect, messages and values are
removed from all four SQLite content tables, without late resurrection.
After an injected post-fence failure the selected IDs, original effect
claim and queue remain fenced, with the descendant effect canceled. Restart
and an authorized retry remove exactly that set; the peer history survives.
The existing deletion tests continue to cover the stream close code and
active conversational descendant.

The public [ThreadState termination operation](https://standardagentspec.org/0.2.0/specification/threads/#8-lifecycle)
now validates the originating effect scope before performing soft shutdown.
The selected persisted subtree's terminated timestamps, idle/terminated
statuses and parent-registry entries commit in one SQLite transaction,
before any corresponding live cancellation or status publication. The
original termination timestamp is retained on repeat; the surviving
parent is not itself terminated. The runtime projects committed records
into live thread instances before canceling, and an aborted turn's
settlement cannot replace the terminated status or parent entry with
ordinary idle. Later child admission below a terminated thread is denied.
A real workerd SQLite trigger faults the descendant write after the
initial selected row has been written; the entire transaction rolls back
without changing the original records. Removing the fault allows the
live scheduled effect to terminate its own subtree (including a grandchild)
through the standard state method; its claim settles interrupted, yet the
admitted soft shutdown completes. The originally accepted input and
successor remain inert and repeated termination and restart preserve
timestamps, records and receipt. Late attempts to terminate using the
effect's state or retained parent handle are rejected, including when
invoked from an independently authorized endpoint after deletion. The
surviving parent continues to receive normal turns. The existing active
blocking-child test also verifies the terminated status/registry after
its waiting parent resumes with an error.
Other in-flight native tool/provider paths and asynchronous capability
boundaries remain outside these tests.
Remaining: broader claim/settlement storage faults, interruption before
handler entry and after handler return, other termination/cancellation boundaries,
broader mixed-side queued tools and handoff/abort boundaries, injection/hook races crossing effect boundaries
and arbitrary concurrent direct work, visibility of effect outcomes in
the client contract, and end-to-end idempotency with external services. This fail-closed recovery deliberately
does not guarantee delivery or exactly-once external side effects.

### Private Agent Skills library

[Threads §7.4](https://standardagentspec.org/0.2.0/specification/threads/#74-agent-skills)
requires a server-side principal library. `state.skills` now supports
list, get, readFile, install, setEnabled and remove for the private
library. A dedicated named SQLite Durable Object is derived from the
canonical managed tenant and persisted owner, independent of thread or
package; the private RPC verifies that exact shard name. No public
route accepts a library principal. At-rest endpoints must have thread
access and the exact authenticated owner, including when a tenant admin
can read a thread. Runtime execution uses its persisted thread identity.
Mutations are disabled unless the trusted host explicitly authorizes
the owner/thread/agent and operation. User-less threads see an empty
library and cannot mutate it. The fixture policy is not production auth.

Installs parse bounded YAML frontmatter with the pinned YAML parser and
derive identity from the required root SKILL.md, not request fields.
Duplicate keys, aliases, invalid name/description, path traversal,
duplicate paths and file/directory collisions are rejected. The private
library caps each skill at 64 text files and 256 KiB (including paths),
64 skills per owner, and relative paths at 512 characters. Replacements
are atomic and preserve the enabled flag; list reads metadata only and
defaults to enabled skills, while get/readFile load explicit content.
Workerd tests cross-package visibility for the same owner, same-tenant
other owner and same user ID in another tenant isolation, admin endpoint
denial, denied mutations, user-less scope, actual handler access, YAML
validation, disable/replace/enable/remove, thread deletion independent
of library lifetime, and restart. No shared library is configured in
this profile. No arbitrary untrusted native package isolation is
claimed by this adapter.

For progressive disclosure the shared root/nested context assembly
reads a fresh enabled metadata snapshot before each system-message
hook. It appends only the owner-provided name and description as a
labelled JSON data block, using the existing known-secret redactor
on each value. It never fetches SKILL.md or bundled files for ambient
context and never silently adds model-facing tools. A declared
skill-reading tool may explicitly load an applicable skill using
`state.skills`. Empty libraries, user-less runs and other principals'
at-rest calls add nothing. Workerd traces verify the same metadata
in both root and nested requests and their system hooks; bodies and
scripts appear in the nested provider only after the declared tool
returns them. Disabled metadata is absent, re-enabled replacement
metadata is fresh after storage restart, and same-tenant other owner,
same user ID in another tenant, anonymous and admin at-rest paths
do not reveal it. The snapshot is per request, not a promise to
revoke data already assembled or sent. Optional reviewed shared
scope/precedence if configured, real owner authorization, broader
mutation/concurrency faults and arbitrary package-authored disclosure
remain open.

### Thread owner identity projection

The pinned SDK's `ThreadState.user()` now resolves the persisted owner
through an optional trusted asynchronous directory callback
(`StandardEndpointIngress.userProfileLookup`). The canonical managed
tenant comes from the Durable Object's named shard and pinned package,
checked against its stored tenant, never from a caller, thread arguments
or account variables. An unauthenticated/user-less thread returns null
without consulting the authority. Without a configured directory this
profile retains the original ID-only result rather than inventing a
username or role. With a configured directory it validates the SDK
identity fields and exact owner ID, returns only the allowlisted
identity, and copies role/permission arrays. Unrecognized fields are
discarded, malformed known fields and wrong IDs reject, missing profiles
and authority failure are distinguishable, and raw authority errors
are not exposed. The authority must not supply credentials in identity
fields. A directory result is a fresh per-call snapshot; roles remain
opaque application data, not a runtime access grant or a cached decision.

At-rest packed endpoints require both thread access and exact owner
identity to read a private owner profile. An administrator's ability
to read another owner's thread is not permission to read the directory
record. Active trusted execution resolves its persisted owner, including
an admin-queued turn and child threads. Workerd checks the root and
child, independent owners, identical user IDs across tenants, admin
and visitor endpoint denial, user-less access, credential omission,
mutation of a returned role list without changing the directory snapshot,
a changed directory after restart, and rejection of missing, malformed
and wrong-ID directory records and sanitized authority errors. This is
identity projection only: the [Users draft](https://standardagentspec.org/0.2.0/specification/users/)
has not frozen its wider UserHandle operations. Production identity
authority, broader async revocation/deletion races and user-scope
capabilities remain unverified.

## Bounded leased Standard execution

`wrangler.leased-standard.jsonc` is a dry-run-only synthetic configuration.
The actual local Cloudflare Queue sends only an opaque job ID to a named DO
(`instanceId`, `recipientId`, `jobId`). Its serialized private delivery method
claims from the separately authenticated mock authority, validates/decrypts
the ML-KEM/AES-GCM envelope, and invokes an installed Standard package through
CloudRuntime and its normal SQLite message lifecycle. No clear credential,
envelope or input crosses the Queue or the DO binding. The package's provider
factory is replaced by the host's invocation-scoped provider closure; there is
no lease in the thread environment, package state, or model messages.
The pinned engine factory receives a non-secret host connection sentinel.
Decrypted credential bytes are cleared on exit; JS strings and upstream calls
are not claimed to be securely erased or reversed.

The initial profile deliberately supports exactly one trusted, single-prompt
agent, one pinned model, a single non-streaming call (one system and one text
user message), no tools, hooks, effects, handlers, child agents, fallbacks,
account variables, native provider options, redirects or package-selected
routing. The adapter maps these messages directly to the pinned OpenRouter
JSON-object request, rather than wrapping the serialized conversation in
another user message. The mock supplies usage counts; a strict application
result validator runs before a response can enter the conversation store and
again before authority completion. Literal printable header credentials in
decoded input JSON or response text/decoded JSON are rejected. This is not
protection against arbitrary transformed secrets in untrusted code or output.
Only trusted build-time packages are eligible.

An explicit second, operator-registered profile permits exactly two sequential
non-streaming model calls and one reviewed read-only local tool between them.
The profile binds the tool name into the durable attempt identity; no claim
input can select a larger budget or override the registered package. The
first request forces the one declared function; the second retains its exact
tool schema and paired call/result, disables further tool use, and requests
a final JSON object. These are the documented
[OpenRouter Chat Completions tool fields](https://openrouter.ai/docs/guides/features/tool-calling);
actual provider/model support has not been exercised. The response is checked
for a single authorized tool call, bounded duplicate-free arguments, and
application-specific argument binding before Standard runtime dispatch. The
next model input must match the original system/user messages, tool schema,
call ID/name/arguments and the durably successful local tool result. The
fixture's QuickJS function multiplies integer minor units by quantity; the
result validator checks the final proposed total against that calculation
before persistence and completion. No arbitrary tool, provider-side tool,
hook, effect, attachment, or external business write is enabled. Trusted
native package review is still required: a declaration of locality does not
prove that arbitrary tool code is read-only.

The default runner permits one call. The opt-in profile permits at most two,
no overlap, at most 24,000 projected request UTF-8 bytes per call and 32,000
aggregate, plus at most 32,000 normalized response bytes per call and 48,000
aggregate. The HTTP adapter also limits each request to 24,000 body bytes
and each raw response to 32,000 bytes, caps each completion at 800 tokens,
never redirects, and shares the existing 20-second/lease deadline.
An error or exceeded budget cannot be swallowed into a successful completion.
These are transport bounds, not a quoted cost or provider-specific token
guarantee. Plaintext credential checks also cover tool calls and final
results; they are literal checks, not arbitrary secret transformation detection.

Workerd exercises actual Queue delivery, paired SQLite history, invalid or
missing tools, multiple calls in a response, mismatched and duplicate
arguments, credential echoes, wrong final totals and second-call failure.
A large input fits the first request but is refused before a second call
would exceed the aggregate budget. Eviction while the second provider call
is parked leaves the first tool result and started attempt, with no replay in
the same generation. An authorized newer generation reruns the read-only
calculation; a committed result instead survives completion rejection and
restart without either model call. No live credentials or provider requests.

Before dispatch, a SQLite checkpoint binds the authenticated tenant, operation,
package revision, model, job and generation to the exact dispatch context and
input digest. A successful result commits to the same attempt before the
authority receives completion; a same-generation retry with the exact claim
returns only that committed result without issuing another model request.
Same-generation changes, an interrupted generation without a result, an older
generation or a different tenant are rejected. Only the authority can authorize
a newer generation, accept completion, or attest durable terminal/deferred
state. It is still responsible for handling a provider call with an ambiguous
outcome and issuing a new generation if appropriate. Replacing an attempt
removes its prior local conversation rows; this is not the authoritative
application ledger or exactly-once provider execution across generations.

Workerd uses real Queue delivery, named DO RPC, and SQLite with independent
synthetic ML-KEM encapsulation/sealing and fake HTTPS authority/provider.
Tests cover exact job ID, pinned role/body/auth/usage, successful completion,
a rejected completion acknowledgement (HTTP 503) and same-generation retry after restart,
mismatched and stale claims, invalid schema, literal credential echo and
escaped echo, rejection of credential-bearing input, interrupted/failed
provider calls (including actual eviction while the provider waits), concurrent delivery, lease expiry after invocation, and an
authorized new generation. The durable synthetic history, attempt receipt
and empty thread environment are inspected. No real documents, tokens,
OpenRouter calls, Flatly ledger, Cloudflare account or deployment are involved.
Two additional fault cuts use real SQLite AFTER INSERT triggers on the
attempt receipt in workerd. A failed generation-replacement checkpoint
rolls back the previous conversation and receipt together, performs no
inference or completion, and permits the exact new generation to retry
after restart. A failed final receipt write leaves the started generation
and its completed diagnostic conversation (including the QuickJS tool);
that conversation is not a completion receipt. The same generation never
replays inference, even after restart and removal of the fault. Only a
newer authoritative generation can attempt the computation again.
Removing the outer checkpoint transaction makes the first test fail.

A separate synthetic authority owns its own SQLite ledger and commits
the proposed record before returning HTTP 503. It persists across workerd
restart, accepts only the exact duplicate completion for that ledger key,
and retains its original receipt and record without another business write.
The runner reuses its committed result, performs zero new model calls and
does not alter conversation history. This verifies the composed recovery
contract in the fixture, not the actual Flatly ledger, guaranteed delivery
or exactly-once external effects across different generations.

Production lease transport/authorization and key rotation, plaintext document
retention/encryption policy beyond the current per-thread env encryption,
actual packaged Flatly agent and broader tool/multicall/attachment execution beyond the bounded one-tool profile
within an authorized lease budget remain open.

## Published OpenAI Responses adapter and provider extension configuration

The isolated external test project installs `@standardagents/openai@0.45.10`
with its matching SDK peer and a locked OpenAI transport dependency; no
provider source is copied or modified. A local synthetic packed agent
declares `defineProvider` with its own API-key environment source, constant
base URL, numeric default timeout and nested default headers. Previously the
runtime read only the base provider's slots and failed before any request.
It now evaluates the extension's declared config, omits undefined optional
map leaves, uses base defaults only for slots not overridden, and rejects a
missing required setting or empty explicitly configured API key. Extension
connections are resolved anew per invocation so a changed resolved config
does not reuse a stale provider instance or continuation fingerprint.

Workerd exercises actual Responses API encoding of a one-pixel PNG uploaded
through the client, streamed function-call argument fragments, exact
integer minor-unit multiplication in QuickJS, stateless request mode,
reasoning effort and header projection, and a final answer. Two actual
WebSocket connections receive ordered final text chunks; only the
reasoning-opted-in connection receives reasoning chunks, and both receive
the same completed reasoning details as HTTP history. The provider's
opaque reasoning details remain in their documented persisted message
field; the next compatible model request receives eligible details, while
completed past tool-only turns are excluded. Reopening SQLite retains
history and file bytes without new inference. A same-isolate change of the
synthetic credential routes the next request under that key and prevents
replay of incompatible opaque reasoning. An empty override fails before
network dispatch despite a synthetic base key being available. The mocked
HTTP service rejects other origins, paths, methods, keys and headers.
No real provider, customer attachment, external API key or deployment was
used. This test is not a claim of full OpenAI feature conformance or live
routing, nor a Node-runtime parity test of extension configuration.

## Provider terminal boundaries for published Responses adapter

The published adapter transports upstream requests over HTTP/SSE; the
WebSockets in the external fixture are downstream runtime/client streams.
The mocked upstream writes separate byte chunks crossing an SSE field and
a multibyte Latvian character. The complete control still executes one
QuickJS tool and records one durable test-only invocation count and the
exact final text. The adapter source and pinned version are unchanged.

A finalized function-call item followed by EOF does not produce a usable
terminal result. However, the pinned adapter intentionally maps a response
with output and a token-limit or content-filter termination to Standard
`length` or `content_filter`; before this change the runtime could dispatch
the finished-looking call and continue as if the attempt succeeded. As a
conservative local-action policy, the shared model-call boundary now rejects
`length`/`content_filter` responses containing runtime tool calls, and error
finish reasons, before history or tool dispatch, without a fallback retry
of such an outcome. This applies to stream collection and generate; plain
length-limited text without a tool call remains a distinct allowed provider
outcome, not a financial/business validation result. The Standard response
format defines these finish reasons but does not prescribe a universal
business commit policy. A provider-executed action could have already
occurred upstream, so this is not external-effect rollback or exactly-once.

Six workerd cases exercise complete arguments followed by EOF, explicit
incomplete (token limit), filtered or failed stream terminal events, and
non-streaming incomplete and filtered Responses. The interrupted stream
produces a failed rather than completed assistant record; authorized client
frames and persisted history agree. Each has one synthetic request, zero
runtime tool receipts or test invocation count, and zero replay on reopening
SQLite. The existing complete control verifies one committed calculation
with the same adapter and schema. This does not cover every provider-native
terminal shape, upstream Responses WebSocket mode, or live backend behavior.

## Provider connection secrets on the error boundary

A provider extension can resolve secret environment sources that are not
prompt variables, including its API key and a nested header. A provider
error may echo those values. With the unchanged published OpenAI adapter,
synthetic HTTP 401 and SSE `response.failed` diagnostics previously leaked
literal instance credentials into runtime log/error events; a nested
model-selected prompt failure also propagated a credential into its
persisted tool result and the following provider request.

The runtime now caches a provider and its classified resolved connection
values together under the existing thread/model cache key. Extension
configuration still resolves on each invocation; the attempt retains its
own captured values rather than using a later rotation or a different
thread's configuration. The error-boundary redactor recognizes the actual
API key even if its input is marked text, declared secret slots and nested
secret/default-classified env sources, and conventional credential header
names. It does not enumerate instance bindings. Provider construction
exceptions are masked using the captured connection values, and generation
and stream consumption exceptions are converted to safe errors before
logging or returning to callers. Exact literals are matched longest-first across both provider and already
known thread secrets; existing thread-secret labels are retained. Foreign
causes, response fields and original stacks are not propagated.
Local typed provider error code/status/retry data and safe attribution are
preserved, and retryability of provider-call errors is decided independently
of masking. Ordinary streaming is not disabled just because the transport
uses an API key.

The synthetic workerd provider checks the exact secret header in addition
to the key; three regression cases cover HTTP auth failure, late failed
SSE and nested prompt failure including the returned error tool result,
following provider request and authorized downstream WebSocket frame. A
test-only event observer inspects the actual root log/error events. Direct
non-streaming nested invocation also fails with a rotated key explicitly
classified text, without exposing that key or the instance header in its
error, stack or cause. The public diagnostic marker survives; persisted
history stays free of these exact literals after restart. The external
provider package is still unchanged; all credentials and model responses
in this test are synthetic. This checkpoint does not cover encoded or
transformed credentials, provider success payload/delta leakage, arbitrary
native package logging, independent decision providers, or every provider
error type/attribution mechanism. The test observer is not a production
logging endpoint.

### Request-scoped provider transport (SDK compatibility)

[Providers 1.2](https://standardagentspec.org/0.2.0/specification/providers/#12-provider-factory)
allows runtime injection of a fetch-compatible transport that HTTP providers
must honor. The pinned SDK 0.45.14 and the external fixture's 0.45.10
also declare the synchronous `ProviderDefinition.createFetch` hook. The
Worker runtime now invokes that hook with the selected provider name, resolved
connection configuration and executing thread state, and supplies its
returned function as `config.fetch` before constructing the provider. A
transport extension is not cached, even if it supplies no custom connection
config. Each subsequent model request (including the bounded required-tool
retry within one step) resolves a fresh connection. Factory rejection or a
nonfunction transport fails at construction rather than silently using
default fetch; captured connection-secret literals are masked by the
existing provider-error boundary. As the dynamic route may depend on thread
state, its opaque provider continuation is not assigned a stable provenance.

The unchanged published OpenAI adapter in workerd uses a local test extension
whose base slots supply synthetic connection settings. The mock rejects
missing/repeated transport markers, wrong origin or credentials. The initial
tool request and follow-up are routed by separate closures and return the
verified integer result. A changed route and rotated credential are used
for the next turn and direct nonstreaming nested call; an independently
created managed peer in the same package shard uses its own thread identity,
initial route and original credential. Throwing and invalid transport
factories make no outbound request; the public error marker survives
without the literal rotated key. After reopening storage, history is intact
and the dynamic route is freshly constructed with the persisted settings;
opaque reasoning from the previous transport is not submitted. An independent
required-tool fixture sends a completed no-tool response first, then accepts
a tool call on a newly constructed transport with the same model input and
exactly one recorded local calculation.

This is synthetic model-request transport coverage, not a live proxy or a
guarantee that a trusted provider's own transport or HTTP retry logic is
safe or exactly once. Catalog/inspection/metadata hooks, provider-specific
URL policies and connection config/override variants remain separate.

### Asynchronous provider metadata: private operational log

[Providers §9](https://standardagentspec.org/0.2.0/specification/providers/#9-response-metadata-async)
describes the optional metadata hook and nonblocking collection. When a
selected conversational provider implements it, each accepted response
starts a lookup without holding up tool execution or the next model step.
The owner is the actual execution, not a thread ID or a shared provider.
Settlement and terminal parent delivery join pending lookups. A standalone
named prompt joins its own pending work before returning. The hook receives
a copy of the model, finish reason, coarse token counters and optional
generation ID only. A finish chunk's responseId extension is retained
internally; for the OpenRouter nonstreaming convention, metadata.requestId
is recognized only on metadata explicitly labeled openrouter. The ID
conventions were checked against @standardagents/openrouter 0.45.10 source;
that package was not installed or run in the test. No ID is fabricated.

A bounded private SQLite log (provider_log_v1, newest 64 calls per thread)
records a separate random correlation ID per accepted call. A result updates
only its corresponding pending record. Only valid nonnegative generation
cost, native prompt/completion counts, generation latency and a bounded
provider label are projected. Known literal credentials are excluded from
label/ID projection. No arbitrary hook result, thrown error, request content
or attachment is copied into that log or added to message metadata.
Stop and the five-second per-lookup deadline abort the callback signal and
release the join even if the callback ignores cancellation. Null, failure,
timeout and cancellation are distinct; metadata failures never trigger
model retries. A missing, terminated or deletion-fenced thread cannot be
recreated by completion. A crash can leave a pending diagnostic; it is not
a billing receipt or an instruction to replay a request.

Ten workerd cases use a synthetic SDK override on the pinned published
OpenAI adapter with mocked network responses. One parked lookup spans the
QuickJS calculation and the second inference, which settles its metadata
first (including a zero cost). Tests cover explicit release, Stop, late
resolution, elapsed timeout, recursive deletion, null and throwing lookups,
a direct named prompt, generation ID shapes, unauthorized result-field
exclusion, and reopening storage without model replay. These are not live
provider billing results or proof of arbitrary vendor metadata transport
isolation. Trusted provider packages must be reviewed separately, including
whether metadata uses the configured transport. More provider shapes,
mixed fallback/nested flows, wider interruption scenarios and resource
limits remain open.

### Metadata settlement after thread termination

Previously a pending metadata lookup could survive soft termination in
the log and later be mislabeled as an interrupted execution. After the
subtree shutdown commits and cancellation is signaled, the runtime retires
pending log entries of each selected thread as `terminated`. This labels
the owner state, not the upstream request. A failed telemetry rewrite
does not roll back shutdown. Late results cannot change the terminated
thread's log. A subsequent cold start uses the persisted termination
marker to repair a missed rewrite without rerunning inference.

Two workerd cases terminate an executing thread with the first lookup
parked and a second already complete. They verify an aborted signal,
late callback release, unchanged message history, preservation of the
second result including zero cost, and no new provider traffic after
restart. One case injects a SQLite error after inserting the replacement
log, checks atomic rollback, and removes the fault before restart.

### Interrupted metadata on StandardTree restart

On construction of a fresh StandardTree, pending private lookup rows left by
the previous instance become interrupted unless the thread was durably
terminated, in which case they become terminated. This is a local recovery policy,
not evidence of an upstream charge or a reason to run the model again.
A SQLite partial index selects compact pending log candidates and chunk
sentinels. Only logs with an existing thread outside deletion fences are
considered. Recovery decodes each candidate and changes only pending rows
in one atomic rewrite per thread. Ordinary reads and watchdog pumps do not
perform this transition: an in-memory lookup may still own the row.
A failed rewrite leaves the candidate for a later cold start without
preventing another thread from recovering. This is not a guarantee of
immediate repair on persistent storage failure.

The restart case destroys workerd while the first lookup is parked after
a completed local calculation and a second model response. Reopening the
same storage preserves history, IDs, summaries and the second lookup's
explicit zero cost. The first lookup becomes interrupted with no invented
cost, and the independent execution watchdog still reports execution_lost.
No model or metadata call is replayed across two restarts; a fresh user
turn adds one new lookup without changing the prior two. A separate
SQLite fault fixture rejects a log write after insertion, checks rollback
and recovery of a peer, leaves orphan and deletion-fenced rows untouched,
then verifies successful retry after the trigger is removed. Large-shard
cold-start budgets and live deployment behavior remain unverified.

### Published OpenRouter adapter: accounting and routing observations

Two additional workerd tests exercise the unmodified
`@standardagents/openrouter@0.45.10` package (registry integrity and entry
digest checked) and its locked SDK 0.3.16, installed with lifecycle scripts
disabled only in the isolated external test project. The local packed
agent supplies a synthetic key and a .invalid base URL. A separate Miniflare
outbound service handles all requests, with no network fallback. The adapter
uses the Chat Completions and Responses APIs in separate tests. Each runs
one streamed inference, then three nonstreaming inferences after a synthetic
thread key rotation, including the actual SDK's Responses validation path.

* The mock checks the exact endpoint, method, model, input marker, stream
  mode and authorization for each inference and generation lookup. It
  records no header values. The first generation GET returns 404 once;
  only that lookup is retried. The response ID includes reserved URL
  characters, and the query must encode it exactly. Removing the finish
  responseId transfer makes both tests fail on the absent lookups.
* The observed generation log retains four independent IDs, coarse usage
  and separately reported native counts, provider and latency. It keeps
  a positive cost, an explicit zero and an absent cost distinct. A 503
  on the fourth lookup produces an unavailable diagnostic, not another
  inference or failed turn. History and private records survive reopening
  storage without another request. All prices and counts are synthetic.
* Catalog unit prices in message usage are not settled costs. In the
  nonstreaming Responses path the SDK removes the non-schema provider
  field and the adapter falls back to the model prefix. This is not
  evidence of the serving provider. The separately looked-up provider
  stays in the private log, not the conversation.
* The adapter also requests the global OpenRouter models URL, even with
  the custom base URL. The mock explicitly permits exactly one
  unauthenticated catalog GET per isolated test. Source inspection of
  this version shows global fetch for chat, pricing and generation lookup.
  Do not assume the runtime's config.fetch override or base URL alone
  enforces outbound policy for this package. The mock covers no live
  routing, provider retention, billing reconciliation or deployment.
  Generation-response ID integrity beyond what the adapter exposes is
  not verified. These tests are separate from the leased runner.

### Structured error attribution across provider SDK copies

[Providers §§6–7](https://standardagentspec.org/0.2.0/specification/providers/#7-error-handling)
defines structured failure codes and attribution independent of diagnostic
prose. A typed generation or stream error now produces a private
`provider_failure` event at the actual invocation boundary. The optional
trusted synchronous host observer `observeProviderFailure` receives the
thread ID, invocation mode and nesting, validated code and retry class,
optional HTTP status and retry delay, origin and optional upstream label.
The observer is not a Thread Client API event. It receives neither body,
message, stack nor cause. A synchronous observer failure does not replace
the provider failure. No operator endpoint or persistent error log is added.

The runtime and external fixture use distinct SDK copies. Foreign Error
objects named ProviderError with their own code field are normalized for
diagnostics and safe return. Only own data fields are used for attribution;
the runtime never consults a foreign retry getter for classification.
Stream error chunks retain the structured code. Unknown codes become
unknown; invalid numbers, unsupported label formats and labels containing
known literal credentials are omitted. Missing origin uses the selected
provider's safe name or an unknown boundary, not a guess about a backend.
The retry class describes the code, not replay permission. StandardTree
continues to use zero automatic retries per model; the existing fallback,
required-tool, cancellation and published-draft guards remain separate.

Workerd tests exercise the published OpenAI adapter's 401, response.failed
after streamed output, nested failure and direct generate after rotation.
A separate SDK fixture checks explicit provider and platform-router origins,
upstream distinction, misleading message prose, a throwing retry getter,
invalid or secret-bearing fields, a throwing observer and an ordinary
untyped error. These checks do not infer missing provider-specific codes
from response prose or guarantee arbitrary third-party error fields,
encoded credentials, constructor errors or independent decision calls.

### Client reads across a package version conflict

[Thread Client API §§7–8, 11, 14](https://standardagentspec.org/0.2.0/specification/threads/client-api/):
authorized history pages and file downloads read the thread store directly
after access, existence and deletion-fence checks. They do not instantiate
the agent or require a compatible execution bundle. This availability
policy does not authorize running a replacement package.

The workerd fixture creates a managed handler thread, stores a message and
HTML attachment, then simulates a retired package version in SQLite.
After restart, the owner sees identical history, pagination and bytes,
with nosniff and forced download; a visitor cannot read either resource.
Message submission and deletion still return 409 and leave the pin intact.
Another restart with an absent agent name verifies the null read descriptor,
fallback listing title and preserved history and file. This exercises an
installed package with a different version, not removal of the entire shard
from the routing catalog, schema migration or live upgrade coordination.

### Optional managed archive directory (rollout policy, not a new spec clause)

The trusted host can list retired package IDs in
`StandardEndpointIngress.archivedManagedPackages`. Keep the same managed
tenant, storage namespace and encryption configuration. This extends only
the discovery list, never the executable catalog. Invalid, local or still
installed IDs are rejected; duplicates are collapsed. The owner and
authorized administrators can list and read thread metadata, history and
files. Other operations, including streams, packed endpoints, edits and
deletion, are denied by this archive policy (403; sending to a terminated
thread still returns 423). An ambiguous direct lookup fails closed (503).
Use a separate authorized retention process for disposal. Do not treat
this policy as termination, or a 404 after dropping a scope as erasure.

A workerd restart sequence holds the SQLite state fixed, changes the
secondary package version (reads available, execution conflict), removes
the original package registration (no managed discovery or direct read
without a locator), enables its archive entry (snapshot available, absent
agent descriptor, no create or dispatch), then restores the original
catalog. Tests include a deleted control, same owner in another tenant,
visitor and admin, duplicate-location and terminated-row fixtures, exact
history/file and retained thread documents. The fixture varies registration
rather than removing code from the bundle. This is not a production
directory, live migration, replay guarantee or upgrade of active jobs.
Quiesce work before retiring packages; discovery probes each configured
scope and has not been load tested for large inventories.

### File reads after partial storage loss

[Thread Client API §§3.2 and 14](https://standardagentspec.org/0.2.0/specification/threads/client-api/):
a missing file is a 404, but an existing file with incomplete SQLite data
is a storage failure, not a successful download padded with zero bytes.
Buffered reads and agent streams check the declared size, exact contiguous
part indices, BLOB types and byte lengths before returning data. The layout
query reads at most the expected part count plus one, without materializing
all bytes in JS. Streams recheck the size of each fetched part after yields.

Workerd tests use a real managed upload with three parts and an empty
sibling. Short tail, missing middle across restart, displaced final index,
same-length text and extra rows (including on the empty file) fail both
download and agent stream with 500. Unauthorized access remains denied;
history and an independent file survive. Restoring the parts recovers
the original bytes and chunk boundaries, including one empty stream chunk
for a valid zero-byte file. This is structural validation, not a checksum,
a consistent snapshot across concurrent same-size overwrites, automatic
repair or evidence about remote file backends.

### Large client messages: acceptance faults and persisted history

[Thread Client API §§3.2, 11–12, 16](https://standardagentspec.org/0.2.0/specification/threads/client-api/):
a workerd test injects SQLite AFTER INSERT failures on the second file
and the second queue part of a large message with two thumbnails.
Both return 500 without the internal error text. Thread documents, file
metadata and both sets of parts match the prior rows, no message frame
appears before the heartbeat response, and history survives restart.
An explicit retry after removing the faults returns 202, then one input
with that ID, the two original files and one handler reply are observed.

Deleting a middle history part inside a long ASCII string previously
returned 200 with shortened, still parseable JSON. The shared store now
checks contiguous part numbers, BLOB types, full interior parts and a
nonempty bounded final part before returning decoded chunked documents.
Missing and short interior parts fail the authorized history read with
500; visitor access remains denied and independent file reads still work.
Restoration recovers the exact page. A two-byte UTF-8 character split
across a storage boundary survives decoding. The persisted format has
not changed. This does not detect arbitrary valid same-size substitutions,
prove crash recovery at every commit boundary, or deduplicate a retry
after an ambiguous response to a successful write.

### Stop recovery after a rolled-back terminal status

[Thread Client API §§15–16](https://standardagentspec.org/0.2.0/specification/threads/client-api/):
a cooperative streamed provider stops after publishing a partial response.
A SQLite AFTER INSERT trigger rejects the terminal thread status after
the failed message has committed. The status setter now saves the candidate
before replacing the cached status or publishing a frame. The old running
timestamp therefore still matches the durable Stop marker on the next
pump. A queued successor cannot clear that marker through automatic
restart while an aborted run still has a running status.

Workerd exercises recovery in the same isolate after lifting the fault:
an endpoint wakes the empty-queue case; the watchdog alone recovers the
queued case. Both publish idle with reason aborted_by_user, not execution_lost.
The original partial response remains failed under the same ID; the queued
successor, if present, follows with one reply. A repeated idle Stop emits
no update, and another restart preserves exact history, final status and
one invocation of the interrupted stream. These checks cover a transient
terminal write fault, not persistent outages, all parent/child settlement
paths or cancellation of arbitrary native side effects.

### Guest-local structuredClone

[Code Execution §6.1](https://standardagentspec.org/0.2.0/specification/threads/code-execution/#61-no-host-capabilities-on-globalthis):
the QuickJS bootstrap installs a copy-only structuredClone in each guest.
It uses guest constructors and creates no bridge, RPC or host capability.
It is separate from the boundary codec: local values need not cross to
the host to be copied. Function proxies are not cloned.

Workerd tests exercise JavaScript entry and TypeScript dependency calls,
cycles and aliases across records, sparse arrays, Map and Set, a self-keyed
Map, own __proto__ data, signed zero, BigInt, undefined, Date, RegExp,
cyclic TypeError cause, shared ArrayBuffer with overlapping Uint8Array
and DataView, and independent source mutations. Getter exceptions retain
identity. Tested functions (including a bridged import), symbols, promises
and WeakMap produce a guest error named DataCloneError. Nonempty transfer
lists are rejected without detachment. This is not a full web-platform
serializer: no DOMException, transfer support, general proxy detection,
boxed primitive parity or all exotic objects are claimed.

### QuickJS runtime error locations

[Code Execution §4.2](https://standardagentspec.org/0.2.0/specification/threads/code-execution/#42-codeexecutionerror):
each run records the entry and loaded relative source labels separately
from injected binding modules. Runtime diagnostics now map each recognized
QuickJS frame to its own prefix length, not the entry prefix for every
file. The first recognized guest frame supplies the error filename. Both
the structured position and stack use original 1-based coordinates for
unchanged source, including TypeScript whose erasure was a no-op. For
transformed units the label remains but generated positions are omitted.
A runtime error does not receive a link-failure specifier.

Workerd covers entry evaluation, static and dynamic dependencies, a
re-exported function throwing inside a nested module with an entry caller,
changed and unchanged TypeScript, and an imported host function throwing
with a private stack marker. This does not implement source maps or promise
positions for unrecognized frame formats. Guest-authored diagnostics are
not trusted provenance.

### TypeScript namespaces in guest modules

[Code Execution §7](https://standardagentspec.org/0.2.0/specification/threads/code-execution/#7-typescript):
Sucrase silently erased a relative module's exported value namespace,
leaving the entry unable to import it. For TypeScript containing a possible
namespace or legacy module keyword, inspect the syntax tree. Only units with
a top-level module declaration use the pinned TypeScript compiler to lower
the entire unit to ESNext with verbatim module syntax, without type checking,
tsconfig lookup or host module resolution. The browser compiler is bundled
statically and initialized on demand with its Node system disabled. Only
QuickJS evaluates the result. Plain JavaScript bypasses both transforms.

Workerd covers merged declarations, private members, exported nested
namespaces, enum reverse mapping, a generic function, type-only imports,
assertions, satisfies, an intentional semantic type mismatch, a syntax
failure with original coordinates, and a keyword in a string that must not
change runtime coordinates. This is not a full TypeScript conformance suite.
Host parsing and lowering are outside QuickJS's heap and interrupt limits;
measure real isolate startup, CPU and peak memory before deployment.

### Worker artifact budget

All three Standard dry-run configurations enable Wrangler minification.
The same emitted modules go to workerd, not a separate unminified test
build. This matters for exported Durable Object names, provider error
handling and the lazy compiler. The local measurements below include the
entry JavaScript and every static Wasm module, in bytes:

| Fixture | Before minification | Minified |
| --- | ---: | ---: |
| Standard | 13,352,546 | 5,811,017 |
| Leased Standard | 12,902,579 | 5,530,396 |
| Published external packages | 16,871,275 | 7,724,807 |

`test/standard-size.test.mjs` enforces an **8 MiB project regression
budget per fixture** on the uncompressed artifacts and requires review
of unexpected assets. Only the local Wrangler README and entry source
map are excluded. This is not a Standard requirement or the Cloudflare
account limit. See [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
for the uncompressed platform metric; gzip is informational. Adding a
different package graph requires measuring that bundle separately. File
size does not establish startup time, memory usage or deployment success.

### Interrupted streaming inside a queued foreign prompt

Two workerd cases enqueue two named prompts from a different package.
After both content and reasoning deltas arrive at depth one, the isolate
is discarded with the provider still active. In one case HTTP Stop has
already been acknowledged but the synthetic provider ignores cancellation.
The tests also interrupt recovery: an SQLite AFTER INSERT trigger rejects
clearing the root tool claim after recovery has committed the failed nested
record. The root result rolls back, the original claim remains, and the
untouched successor stays queued.

After removing the fault, the ordinary interruption retries in the same
isolate and the recorded Stop retries after another restart. Both preserve
the published message ID, creation time and parent, discard uncommitted
deltas, and assign matching interrupted or aborted outcomes to the failed
nested record and its own root result. The successor completes under a
different claim. After a further restart HTTP history contains only one
record for the failed ID and the durable provider trace shows one call per
input in order. These tests exercise existing recovery logic, not exactly-once
external effects, deeper nested tool execution or secret-bearing streams.

### Queued stream delivery and deletion between deltas

A gated foreign prompt runs at depth one from a queued tool call. Three
concurrent workerd WebSockets observe the same run: root-only, nested,
and nested with reasoning enabled. In the control, both nested sockets
receive the two content chunks in sequence; only the opted-in socket
gets both reasoning chunks. The final nested record keeps the pending
ID, timestamp and parent. The root tool receives the joined content,
not the reasoning. The root-only socket never sees the nested ID.

Two more cases remove the calling record or the pending model ID while
the synthetic provider waits between chunks. Unauthorized DELETE fails,
owner DELETE succeeds and repeating it returns 404. After release,
neither nested socket receives further chunks or settlement for the
removed ID. Removing the caller also suppresses its result; removing
only the pending response leaves an error result for the surviving call.
The next queued prompt succeeds in all three cases. HTTP history survives
restart unchanged and each input appears once in the provider trace.
These tests do not retract already delivered data, prove cancellation of
external work, or cover secret-bearing or arbitrarily deep streams.

### Automatic tool batch acceptance

For the [provider response and stream shapes](https://standardagentspec.org/0.2.0/specification/providers/),
the Worker validates the entire local tool call envelope before dispatch.
Previously a valid first call could write state before a malformed second
call was rejected in auto mode. Every call now needs a nonblank string
ID and name, a unique ID within the batch, and a non-null, non-array
argument object. A streamed argument delta must refer to an open call;
the completed arguments, not a reconstruction of deltas, remain authoritative.
Malformed batches are terminal, not grounds for fallback to another model.
This is a local acceptance policy, not a global ID uniqueness requirement.

Workerd exercises a primary streaming turn and a direct named prompt
using generate. Both accept the two-call control and reject a malformed
second envelope (array arguments, empty or repeated ID). The stream also
rejects orphan and post-completion deltas. The fixture checks one provider
attempt, no fallback and no tool write on rejected batches. This does not
make per-tool application validation transactional, retract published text,
or undo an action already performed by an upstream provider.

### Tool-only stream interruption and model fallback

The [provider stream](https://standardagentspec.org/0.2.0/specification/providers/)
may report a native tool result without emitting text. Previously a provider
tool completion followed by EOF could select a fallback model because no
text had been published. The collector now marks tool activity independently
of message publication, beginning at a local call start, a provider tool
completion or a web search completion. A failed attempt after that point
does not enter the runtime retry or fallback chain. This is a conservative
Worker policy, not evidence that a local call already ran. Unknown finish
reasons are rejected before dispatch on both generate and stream paths.

Workerd covers native completion followed by EOF, search completion followed
by an error chunk, a thrown iterator after call start, completed local call
envelopes without a finish, and an unrecognized finish with calls. Each
case leaves the local marker untouched, with one observed primary attempt
and no fallback or committed assistant/tool messages. The existing pre-stream
transport control still exercises the fallback. No guarantee is made about
adapter-internal retries or provider activity that was never reported.

### Immediate rejection of forbidden streamed tools

[Prompt tool choice §4.2](https://standardagentspec.org/0.2.0/specification/prompts/#42-tool-choice-behavior):
the stream collector receives the effective choice, not just a required
flag. Under `none`, a local tool start, provider tool completion or
web-search completion immediately stops consumption. Previously a standalone
search report could disappear from the assembled response, and the other
two cases could publish more text before terminal validation.

Workerd exercises each boundary as the first event and after one visible
content delta. The first case creates no assistant record. The second keeps
only the already visible prefix under the original ID, now failed.
Neither subsequent content nor reasoning reaches the subscribed socket or
history. Each run records one request with unchanged definitions, no local
write and no fallback. This cannot undo upstream actions or recall earlier
deltas. The separate terminal check remains for generated responses and
tool requests signaled only by the finish reason.

### Snapshot streamed payloads at delivery

The collector copies retained tool arguments and extra content, native
tool results, completed images and the consumed finish fields before asking
the provider iterator for another event or closing it. Otherwise a provider
reusing a nested buffer can silently change all earlier arguments, and an
iterator cleanup can turn a truncated finish into an accepted tool batch.
An uncloneable retained value fails the attempt without dispatch or fallback.

In workerd a provider yields the same mutable object for two completed
calls and rewrites it again on close. The executed amounts and persisted
arguments remain 10 and 20, not the cleanup value 999, including after a
restart. A second case rewrites a length finish during cleanup and still
dispatches nothing. The automatic batch test also rejects a noncloneable
second argument without running the valid first call. These are stream
boundary checks, not full JSON schema enforcement or protection from
arbitrary installed provider code.

### Snapshot direct provider responses before validation

For non-streaming generate(), the runtime copies the SDK response fields
and optional responseId together on receipt. This keeps validation and
dispatch on the same nested arguments without copying adapter-private
top-level helpers. In the workerd named prompt test, reading the second
call schedules a mutation of its amount. Dispatch writes 20, not the
later 999. An uncloneable second argument blocks both calls and fallback.
The boundary starts at receipt, not before the provider promise settles;
this does not isolate native provider code or validate all metadata types.

### Ambiguous tool IDs after history filtering

The provider projection no longer emits a single result twice or silently
assigns it to the last of two outstanding requests with the same ID.
On collision that ID is omitted for the remainder of this projection,
including later results. Unrelated answered siblings and visible assistant
text survive. A completed exchange frees its ID for sequential reuse.

Three workerd cases exercise a filter that repeats a call within one row,
inserts a second request before the first result, or reuses the ID after
settlement. The original stored request and two results remain separate
from the filtered view. This does not authenticate filter-generated content
or infer missing results from the unfiltered history.

### Durable KV: capacity and rollback

Workerd tests write exactly 1 MiB of serialized KV through ThreadState,
including 64 KiB JSON strings. A one-byte increase fails without changing
the four SQLite parts. An injected abort on inserting the second part
of a smaller replacement also preserves all original bytes. After restart
the old values remain readable and the smaller replacement succeeds.

Missing KV rows still mean empty stores. Persisted null, array, string,
number and boolean containers now fail both reads and writes instead of
being coerced into dictionaries and overwritten. This does not detect
valid-looking substituted objects or provide recovery from storage loss.

### Durable KV: reentrant serialization and key limits

ThreadState.setValue snapshots the incoming JSON value before loading the
dictionary and rechecks the effect scope after conversion. A getter can
synchronously call setValue itself. Previously that successful write was
lost when the outer call saved a stale dictionary.

In workerd both writes survive with room available. With 1,023 existing
keys the inner write occupies the last slot and the outer write fails.
Reopening SQLite shows the original keys plus the new 512-byte UTF-8 key.
A 513-byte key fails even with space available. These are separate writes,
not a transaction spanning application code or a general compare-and-swap.

### Thread Client API §16: consistent text fragments

The stream collector reads each content or reasoning delta once. The same
string goes into the draft and the outgoing event. An unreadable or
non-string delta is terminal: no coercion, fallback or subsequent dispatch.
Empty strings are still ignored.

Workerd exercises a provider whose accessors return a different string
on each read. Both channels on a reasoning-enabled socket match their
respective final HTTP fields and message ID. A number before publication
leaves no assistant row; an array after a visible prefix closes only that
prefix as failed. Neither invalid stream runs the following tool batch.
This does not validate all provider extensions or all event types.

### Thread Client API §16: queued depth-two stream and ancestor deletion

A foreign package now queues a bridge prompt that calls another prompt
and pauses its stream after one text and one reasoning fragment. The
depth-two subscriber sees both channels with the pending ID and the
correct caller; the depth-one subscriber sees no fragment or record
from that message. The normal case completes both tool exchanges.

Deleting the queue claim or its depth-one caller while paused suppresses
late fragments, completion and the inner tool result. Only a surviving
claim gets an error result. In all three workerd cases the independent
successor completes, HTTP history survives restart unchanged and the
recorded initial inputs show no repeated bridge, inner or successor call.
This verifies the existing runtime path with synthetic providers, not
arbitrary depth, secret-bearing streams or exactly-once external actions.

### Direct named prompt observation outside a conversation turn

A workerd fixture invokes a named prompt via ThreadState.invokeTool from
an authenticated endpoint on an idle thread. A visitor is denied. For the
owner, a throwing function and a successful sibling produce ordered prompt
hooks and matching WebSocket start/done events with the original call IDs.
The next model request and returned summary see masked results; mutating
the completion observer's copy does not change the result.

Without a calling message this implementation does not invent a parent
or a chat turn. The test verifies no before-store hook, message frames or
history rows, and checks the fixture's separate KV observations after
restart. This is a runtime choice for direct observation, not a normative
claim that the specification forbids separate audit traces. It does not
cover concurrent invocation during a turn or streaming hook timing.

### At-rest invokeTool during an active turn

The [endpoint state](https://standardagentspec.org/0.2.0/specification/threads/endpoints/)
has no execution, even when a model is currently responding on the same
thread. Direct invocation now uses the registered execution only when the
caller's execution state matches it. Otherwise a lifecycle call could
succeed depending on the timing of an unrelated turn.

Workerd holds a root model between deltas. A direct subagents call now
reports the same execution-required error before, during and after that
turn. An ordinary named prompt still runs two tools during the pause,
without adding synthetic chat rows. The original turn finishes with its
original message ID and answer. This does not serialize arbitrary endpoint
side effects or establish cancellation semantics for detached callbacks.

### Managed deletion during direct prompt invocation

Packed endpoint calls register a cancellation controller by thread until
the handler settles. After committing a deletion fence, the host aborts
those controllers for the selected IDs. Direct prompts without an active
execution pass the endpoint signal to the model. The adapter may return a
tool batch on abort; the normal post-provider signal check rejects it.
Aborted handlers cannot return a successful response.

Workerd parks two direct requests in the same Durable Object. Deleting
one settles its request with a generic endpoint failure before the
provider timer, leaves no thread documents and does not cancel the peer.
The peer completes its tools and retains its marker after restart.
This does not drain arbitrary noncooperative endpoint code, cancel an
already returned response body, or undo external side effects.

### Managed deletion during endpoint decisions and QuickJS execution

Direct endpoint calls to ThreadState.decide now combine the handler's
cancellation signal with the supplied caller signal. ThreadState.runCode
uses the handler signal for QuickJS termination. Neither operation needs
a conversation execution. An existing effect keeps its own signal.

Two workerd tests park these operations and observe them through a
surviving peer. Before the fix both remained waiting after deletion.
The decision adapter now observes abort even with a caller-provided
signal. The suspended guest reports termination before the host wait is
released. Neither handler returns success. This is not a guarantee of
cancellation of native host work or of already-dispatched remote actions.

### Endpoint origin after relationship traversal

[Thread Endpoints](https://standardagentspec.org/0.2.0/specification/threads/endpoints/)
requires a null execution on the endpoint state. A child lookup followed
by a parent lookup can return the canonical origin. Map that origin back
to the request's at-rest view rather than wrapping its live execution.

A workerd regression creates a child, then holds a parent model stream
after the first visible WebSocket chunk. Before the fix a round trip
exposed the active execution and let the endpoint invoke `subagents`.
Now both the null execution and the lifecycle refusal match the idle
probe, and releasing the stream still completes the original response.
This covers returning to the origin, not projection of every distinct
related thread during its own concurrent turn.

### Endpoint state retained across child deletion

The packed endpoint view checks both its origin and the related thread
on access and at method invocation. The active origin uses its deletion
signal; after handler settlement the durable deletion fence is checked.
Parent and child lookups propagate the view without replacing the
underlying at-rest and private KV receivers.

Two workerd tests retain a child KV setter and a parent file writer.
Another request invokes both after deleting only the child. Both calls
fail whether the original handler had returned or was still waiting.
SQLite shows no late file and the surviving parent is readable. This
covers access through the public methods, not revocation of previously
copied data, arbitrary native code or already-running external work.

## Full release: open requirements

| Area | Work remaining before claiming full compatibility |
| --- | --- |
| [Packaging](https://standardagentspec.org/0.2.0/distribution/packaging/) | Packed-to-packed visibility, declared tool dependencies, and required parent-hook presence are covered. Build-time npm/local packed discovery and package.json agreement are covered for the documented profile. Build-time unpacked/global discovery is verified for the documented Builder-style file layout. A scoped npm tarball is executed unchanged under Node and workerd with equivalent trace and KV after reopening storage; npm-origin signatures and entry visibility are checked in workerd. Pinned, independently published motion-agent and diagram-agent npm artifacts run unchanged under Node and workerd, with matching mocked Anthropic request/history and real generated SVG bytes after reopening storage; the diagram agent exercises a separate static compiled Rust Wasm dependency selected by its workerd conditional import and editable XML validation. Remaining: broader package layouts, further external artifacts and provider/real integration coverage. |
| [Runtime lifecycle](https://standardagentspec.org/0.2.0/infrastructure/runtime/) | A failed first queue-message write and a throwing handler are covered in workerd. An interrupted in-flight handler is marked without replay after restart. Restart between message persistence and its first handler claim is tested. Queued tool claims, pre-result and post-result restart, and cooperative Stop are covered. Busy fallback renewal and restart are covered for both a client-started handoff before delivery and an alarm-started handler with pending work. Scheduled-effect claim rollback, interrupted receipt/no replay, later effect settlement and unclaimed cancellation are verified. Same-thread effect ownership defers handler starts and persists direct-injection wakes through release or restart. Mixed human/prompt wakes in both orientations retain the intended prompt turn, including restart. Explicit effect termination settles the claim before releasing a parked native handler, cancels yielded sandbox work and cooperative decisions, and fences tested late state operations including a retained state callback invoked from another request. Recursive deletion cancels active selected native/sandbox/decision effects and releases their runtime ownership; same-tree peer progress, retained parent denial, and post-fence restart/retry verified. Public soft termination of a selected subtree now commits its state and registry atomically before cancellation; descendant-write rollback, effect self-termination, stale effect termination denial, terminated child settlement, idempotent retry and restart verified. Remaining: other queue boundaries and storage failures, mixed-side queued tools and handoff/abort races, additional effect termination/deletion and after-return boundaries, external-effect delivery/idempotency and broader eviction/redeploy. An ambiguous interrupted execution currently fails rather than replaying provider or tool effects. The in-order test is not a crash-proof handler guarantee. |
| Context and subagents | Parent/child attachment transfers pass through the tested lifecycle paths. The documented prompt snapshot and context-hook ordering cases, named queued function dependency checks and origin recovery are verified. Named lifecycle create/message/list calls from prompt tools and handlers now honor hidden versus model-visible relationships and pre-claim restart. Two-sided request projection, current tool pairing, past-tool filtering, the focused prompt cutoff and interleaved silent input are verified. Named prompt tools pass selected local attachments into the initial nested request; see scope above. Root and nested prompt required-variable gating before context/provider dispatch, nested prompt default isolation, and root/nested function calls with named/queued dispatch and per-call default isolation are verified in the tested cases. Known secret text/output masking is verified for the documented root, nested and tool-declared sources, not arbitrary access or provider payloads. Managed account environment lookup and explicit scoped grants are covered with a synthetic trusted authority; the optional owner profile callback, owner-scoped endpoint/handler lookup and validated identity projection are verified with a synthetic directory. Remaining: real account directory integration, broader asynchronous profile freshness/deletion races, broader conditional flag reevaluation and hook coverage, provider-specific projection, other history boundaries, broader tool error paths, all stop conditions, deferred scoped creation with hooks or blocking, broader attachment mapping, and broader scoped graph/bootstrap discovery (direct GET/POST and bounded transitive inheritance covered), broader immediate and hidden child edge cases, and broader recovery during creation hooks, blocking create-or-continue and inline-file materialization, and recovery before terminal-return commit. Named queued handoff between model steps, its committed-before-result restart with/without an untouched successor, and result-committed/claim-cleared restart before run-status settlement (including recorded Stop), and a pre-commit ownership/receipt transaction rollback with/without an untouched successor are verified. Named queued prompt recovery at the nested provider boundary, schema rejection, and originating package scope are verified. Test remaining queued handoff recovery boundaries, broader nested effect recovery, lifecycle tools, and other tool paths. |
| [Providers](https://standardagentspec.org/0.2.0/specification/providers/) | Mutable stream buffers, forbidden search/tool deltas, tool-only stream interruption and automatic tool batch envelope checks pass for the documented stream and generate cases. Connection config from a declared provider extension now resolves explicit env/constant/nested map sources before base-slot defaults; missing required values fail rather than falling back to an unrelated API key. A local packed fixture uses the unchanged pinned public OpenAI Responses adapter and mocked HTTPS transport in workerd: synthetic PNG, streamed function arguments, exact QuickJS result, persisted reasoning and same-config replay across restart, changed credential/config drops incompatible opaque history, empty override is refused. Provider terminal tests cover finalized tool arguments followed by EOF/failed/incomplete/filtered responses, and split SSE bytes. Resolved provider API-key/secret header literals are masked at the model-error boundary, including the tested nested result and following request. Request-scoped SDK createFetch transport is verified with the actual published OpenAI adapter: no-config extension, thread context and isolation, rotation, nonstreaming invocation, invalid/throwing factories and bounded required-tool retry. Asynchronous metadata collection, private per-call log and flow settlement verified for the documented synthetic extension. Published OpenRouter Chat and Responses adapters exercised with mocked pricing and generation lookups, including rotation, retry and unavailable cost. Soft termination and cold-start interruption of pending private metadata logs, preservation of settled siblings and per-thread rollback/retry verified. Structured operator diagnostics for cross-SDK errors and stream codes verified on the documented paths. Anthropic package tests remain separate. Overlapping call IDs are excluded from filtered provider history; sequential reuse tested. Direct generate and stream argument snapshots verified with synthetic provider reuse. Remaining: broader provider extensions/override hooks, catalog/inspection/metadata transport, provider-specific tools/metadata, configuration/error bounds and live provider validation. |
| [Thread Endpoints](https://standardagentspec.org/0.2.0/specification/threads/endpoints/) | Packed routes verified in workerd via a synthetic trusted ingress. Discovered local and packed routes share a namespace and reject collisions in workerd; nested local API files use the same matcher and access checks. Remaining: real identity and thread-directory binding are deployment integration. |
| [Thread Client API](https://standardagentspec.org/0.2.0/specification/threads/client-api/) | Optional to omit under the base requirement (SHOULD), but needed for full client compatibility. The test-only messages/files HTTP slice is verified. Streaming milestone: ticket issuance and atomic redemption, WebSocket status, message and event frames, heartbeat, and incremental assistant content and reasoning on the SDK stream. HTTP Stop is verified for a streaming provider and a cooperative handler. Packed catalog listing and client thread create/list/read/update/delete are verified with synthetic identities. Recursive deletion covers active conversation and active native/sandbox/decision effects, exact descendant and child-only selections, and a post-fence restart/retry with an independent same-tree peer. Text and reasoning delta snapshot and malformed fragment tests pass. Remaining: production directory and identity, broader deletion fault injection and remaining active message deletion boundaries (published pending model and input IDs, creation-hook races, depth-one queued stream deletion and stale unclaimed handler iteration verified), other Stop recovery boundaries and broader cancellation, provider-specific stream parity, broader direct invocation cancellation (managed deletion during direct generation, decisions, QuickJS and retained parent method calls verified), nested streaming beyond the tested depth-two queued bridge and secret-safe streams, and end-to-end conformance. Do not mount the partial client API outside the fixture. |
| [Durable KV](https://standardagentspec.org/0.2.0/infrastructure/runtime/#141-runtime-semantics) | Same-key values on parent and two children remain separate after direct and transitive relationship traversal. Workerd verifies rejection of foreign reads/writes from endpoints and a handler and live effect, return-to-origin access, JSON structure and special keys, absent/deleted values, and reopening SQLite. Existing caps are documented above. Exact aggregate capacity, overflow, interrupted replacement and non-object KV rows tested. Reentrant serialization, key count and UTF-8 key limits verified. Remaining: broader storage faults and context coverage; trusted native package internals and deliberate information transfer are not a sandbox boundary. |
| [Agent Skills](https://standardagentspec.org/0.2.0/specification/threads/#74-agent-skills) | Private library methods, durable owner/tenant isolation across packages, validated YAML/paths, opt-in mutation authorization, disabled filtering, actual handler access and restart verified. Root/nested ambient name-description projection and explicit tool disclosure are verified, without implicit body reads. Remaining: real owner authorization, scope/freshness races and broader resource limits, optional reviewed shared library if exposed. Ordinary tenant code must never mutate shared skills. |
| Sandbox | All three minified fixtures have an 8 MiB artifact check. TypeScript namespace execution passes for the entry and relative module cases above. Configured exports, core clone/bridge cases, relative/bare module linkage, opt-in reports, bridged timing and yield cancellation pass in workerd. The documented entry/relative parse diagnostics and guest heap budget cases pass. Fresh guest state, module-only bindings and option rejection are verified for the documented paths. The documented guest execution, host-to-guest input and final export encoding and parked async and synchronous bridge-return, bridge argument and console encoding heap cases pass, including reentrant callbacks during codec and async resolution, post-fault effect fencing and checkpoint classification. Remaining: broader isolation coverage, diagnostics, other clone types and graph semantics across distinct transfers (standalone ArrayBuffer, representative typed arrays, DataView and shared binary backing within one graph, special record keys, sparse array shape, cycles and aliases within individual cloned value graphs and separate slots of a single call, malformed argument/array/graph/binary-view wire, signed zero, invalid dates and host-to-guest native Promise values verified), and heap failure paths during other bridge calls/results and remaining setup operations. Verify behavior within Cloudflare's account CPU and memory limits. |
| Flatly wiring | Local workerd Queue → authenticated synthetic claim/decrypt in a job-scoped DO → one-call trusted Standard JSON proposal, or two calls with one reviewed QuickJS calculation → fenced synthetic completion is verified, including attempt reuse after rejected completion acknowledgement and no replay after interrupted generation. Real SQLite receipt-write failure, generation-replacement rollback, final-result fencing and exact replay after a separately durable synthetic authority commit followed by HTTP 503 are verified across restart. Remaining: real Flatly transport/permissions/current-generation checks and delegated result token, key rotation, real agent/package and broader multicall/tool/attachment support, document retention policy, and a separately authorized dev Worker end-to-end run. No production deployment. |

The UserState and related user endpoints are currently described as a draft
rather than a frozen spec surface. Optional runtime streams are not exposed.
Neither is silently claimed. Standards pages and runtime implementation
details should be checked when updating the pinned versions.
