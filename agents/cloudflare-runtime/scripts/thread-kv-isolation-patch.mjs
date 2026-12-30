/** Runtime §14.1: relationship handles do not grant another thread's KV. */
export function threadKvIsolationPatch(part, source, replace) {
  if (part === "thread") {
    // Internal lifecycle calls must still operate on the canonical Thread,
    // including starts, status settlement and parent/child delivery.
    source = replace(source, "    async getChildThread(referenceId) {",
      "    async relatedChildThread(referenceId) {");
    source = replace(source, "    async getParentThread() {",
      "    async relatedParentThread() {");
    source = source.replaceAll("await this.getParentThread()", "await this.relatedParentThread()");
    source = replace(source, "    // ── environment ─────────────────────────────────────────────────────────",
      `    async getChildThread(referenceId) {
        const child = await this.relatedChildThread(referenceId);
        return child ? child.kvRelationshipView(this.threadId) : null;
    }
    async getParentThread() {
        const parent = await this.relatedParentThread();
        return parent ? parent.kvRelationshipView(this.threadId) : null;
    }
    // A public related-thread view preserves the originating thread even
    // through parent -> sibling or child -> parent -> another child.
    // Other documented relationship operations still use the real target.
    kvRelationshipView(origin) {
        if (this.threadId === origin) return this;
        const denied = async () => { throw Error("Thread KV is private to the originating thread"); };
        return new Proxy(this, {
            get(target, key) {
                if (key === "getValue" || key === "setValue") return denied;
                if (key === "getChildThread") return async referenceId => {
                    const child = await target.relatedChildThread(referenceId);
                    return child ? child.kvRelationshipView(origin) : null;
                };
                if (key === "getParentThread") return async () => {
                    const parent = await target.relatedParentThread();
                    return parent ? parent.kvRelationshipView(origin) : null;
                };
                const value = Reflect.get(target, key, target);
                return typeof value === "function" ? value.bind(target) : value;
            }
        });
    }
    // ── environment ─────────────────────────────────────────────────────────`);
  }
  if (part === "runtime") {
    source = source.replaceAll("this.thread.getChildThread(", "this.thread.relatedChildThread(")
      .replaceAll("this.thread.getParentThread(", "this.thread.relatedParentThread(");
  }
  return source;
}
