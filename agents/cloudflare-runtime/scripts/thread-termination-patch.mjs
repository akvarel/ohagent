/** Use a single durable authority transition for the Worker soft shutdown. */
export function threadTerminationPatch(part, source, replace) {
  if (part === "thread") {
    source = replace(source, `    async terminate() {
        const stamp = nowUs();
        this.data.terminated = stamp;
        this.data.status = { state: 'idle', since: stamp, reason: 'terminated' };
        this.save();
        this.runtime.requestTerminate(this);
        for (const child of this.data.children) {
            const record = this.store.load(child.reference);
            if (!record)
                continue;
            await this.runtime.threadFor(record).terminate();
            child.status = 'terminated';
        }
        this.save();
        const parent = await this.getParentThread();
        if (parent) {
            const entry = parent.data.children.find((child) => child.reference === this.data.id);
            if (entry)
                entry.status = 'terminated';
            parent.save();
        }
    }`, `    async terminate() {
        return this.runtime.terminateThread(this);
    }`);
    // Parent notification is new work, and termination is the authoritative
    // registry status even if an old turn tries to settle afterward.
    source = replace(source, `    async notifyParent(content) {
        this.runtime.assertEffectScope();
        const parent = await this.getParentThread();
        if (!parent)`, `    async notifyParent(content) {
        this.runtime.assertEffectScope();
        if (this.data.terminated !== null) throw Error("Thread is terminated");
        const parent = await this.getParentThread();
        this.runtime.assertEffectScope();
        if (this.data.terminated !== null) throw Error("Thread is terminated");
        if (!parent)`);
    source = replace(source, `    async setStatus(status) {
        this.runtime.assertEffectScope();
        const parent = await this.getParentThread();
        if (!parent)
            return;
        this.runtime.assertEffectScope();`, `    async setStatus(status) {
        this.runtime.assertEffectScope();
        if (this.data.terminated !== null) return;
        const parent = await this.getParentThread();
        if (!parent)
            return;
        this.runtime.assertEffectScope();
        if (this.data.terminated !== null) return;`);
  }
  if (part === "runtime") {
    source = replace(source, `        this.thread.activeSide = null;
        if (!this.committedTerminalStatus) this.thread.setStatusRecord(status);`, `        this.thread.activeSide = null;
        // A canceled old turn cannot replace the durable soft shutdown or
        // change its entry in the parent registry to an ordinary idle run.
        if (this.thread.data.terminated !== null) return;
        if (!this.committedTerminalStatus) this.thread.setStatusRecord(status);`);
  }
  return source;
}
