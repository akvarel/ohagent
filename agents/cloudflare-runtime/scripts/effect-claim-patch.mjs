/** Claim an effect before invocation and settle without replay on restart. */
export function effectClaimPatch(part, source, replace) {
  if (part !== "runtime") return source;
  return replace(source, `    async runEffect(threadId, effectId) {
        const record = this.store.load(threadId);
        if (!record || record.terminated)
            return;
        const effects = this.store.loadEffects(threadId).filter((effect) => effect.id !== effectId);
        const scheduled = this.store.loadEffects(threadId).find((effect) => effect.id === effectId);
        if (!scheduled)
            return;
        this.store.saveEffects(threadId, effects);
        this.timers.delete(\`\${threadId}:\${effectId}\`);
        const definition = this.registry.effects.get(scheduled.name);
        if (!definition) {
            this.log('warn', \`Effect '\${scheduled.name}' is not defined\`, threadId);
            return;
        }
        const [description, argsSchema, handler] = definition;
        const validated = validateArgs(argsSchema, scheduled.args);
        if (!validated.ok) {
            this.log('warn', \`Effect '\${scheduled.name}' arguments invalid: \${validated.error}\`, threadId);
            return;
        }
        this.notify({ type: 'effect', threadId, id: scheduled.id, name: scheduled.name });
        try {
            await handler(this.threadFor(record), validated.value);
        }
        catch (error) {
            this.log('error', \`Effect '\${scheduled.name}' (\${description}) failed: \${errorMessage(error)}\`, threadId);
        }
    }`, `    async runEffect(threadId, effectId) {
        // A live turn owns the thread. The pump will revisit this pending
        // effect after that turn settles; do not remove it prematurely.
        if (this.isBusy(threadId)) return;
        const scheduled = this.store.claimEffect(threadId, effectId, nowUs());
        if (!scheduled) return;
        // A storage failure before sync leaves an ambiguous durable claim,
        // never an unrecorded external invocation.
        await this.store.storage.sync();
        let outcome = 'failed';
        try {
            const record = this.store.load(threadId);
            if (!record || record.terminated || this.store.deletionRoot(threadId)) {
                outcome = 'interrupted';
                return;
            }
            const definition = this.registry.effects.get(scheduled.name);
            if (!definition) {
                this.log('warn', "Scheduled effect definition unavailable", threadId);
                return;
            }
            const [, argsSchema, handler] = definition;
            const validated = validateArgs(argsSchema, scheduled.args);
            if (!validated.ok) {
                this.log('warn', "Scheduled effect arguments invalid", threadId);
                return;
            }
            this.notify({ type: 'effect', threadId, id: scheduled.id, name: scheduled.name });
            await handler(this.threadFor(record), validated.value);
            outcome = 'completed';
        }
        catch {
            // Neither arbitrary arguments nor handler exception text belongs
            // in a public log or the private outcome receipt.
            this.log('error', "Scheduled effect handler failed", threadId);
        }
        finally {
            this.store.finishEffect(threadId, effectId, outcome, nowUs());
            await this.store.storage.sync();
        }
    }`);
}
