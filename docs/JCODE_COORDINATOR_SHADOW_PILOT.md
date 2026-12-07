# Jcode coordinator shadow pilot

Paused on December 7, 2026 after local validation. No ohAgent runtime,
configuration, model routing, CI hooks, or Jcode submodule pin changed.

The dispatcher belongs in Jcode. See the [pilot documentation](https://github.com/akvarel/jcode/blob/feat/coordinator-shadow-dispatch/docs/coordinator-shadow-dispatch.md),
branch `feat/coordinator-shadow-dispatch`, wrapper commit `f533bf011`.
The Flatly Maven pilot emitted `wait` and `summary` with zero model calls in
29.92 seconds, and both focused tests passed. A separate test verified failed
checks preserve their exit status and return `review`. The optional free
summary was tested with a stub only. Token savings have not been measured.

When resuming, attach one dev gate in shadow mode and compare decisions with
actual coordinator calls and token usage. Keep existing release gates and Sol
for diagnosis and acceptance. If ohAgent later persists events, scope them
by `tenant_id` and retain decisions and usage counts rather than raw logs.
