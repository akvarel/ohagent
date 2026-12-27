// Unmodified published Node runtime, loading the very same npm-built entry.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runtime } from "@t-works/standardagents-runtime";
import { loadSource, hasErrors, formatIssues } from "@t-works/standardagents-runtime/loader";
import { ThreadStore } from "@t-works/standardagents-runtime/store";
import { triggerSideFor } from "@t-works/standardagents-runtime/thread";
const source = await loadSource("@ohagent/standardagent-portability-fixture");
if (hasErrors(source.issues)) throw Error(formatIssues(source.issues));
const dir = await mkdtemp(join(tmpdir(), "ohagent-native-portable-"));
try {
  const newRuntime = () => new Runtime({
    store: new ThreadStore(dir, { keyFile: join(dir, "test.key") }),
    registry: source.registry,
    instanceEnv: key => key === "OPENAI_API_KEY" ? "synthetic-no-network" : undefined,
    onEvent: event => { if (event.type === "log") console.error(event); },
  });
  let run = newRuntime();
  let thread = await run.createThread({ agentId: "portable_probe" });
  for (const content of ["17 3", "24 2"]) {
    await thread.queueMessage({ role: "user", content }, { trigger: false });
    await run.start(thread, triggerSideFor("user"));
    await run.settle();
    if (thread.data.status.state !== "idle") throw Error("Native turn did not settle");
    // Open a fresh runtime and store handle for the second input.
    if (content === "17 3") {
      const id = thread.threadId;
      run = newRuntime();
      thread = run.threadFor(run.store.load(id));
    }
  }
  console.log(JSON.stringify({ packageId: source.id, messages: thread.messages, status: thread.data.status }));
} finally {
  await rm(dir, { recursive: true, force: true });
}
