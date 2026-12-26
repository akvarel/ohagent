import { standardHost } from "./host";
import { discoveredLocal } from "./.generated-local";
import { fixturePack } from "./fixture-pack";
import { secondaryFixture } from "./secondary-fixture";
import { registerCatalog, verifyPackedManifest } from "./registry";
import type { PackedModule } from "./registry";

// Synthetic install checks exercised inside Workers, never selected by a
// production caller. Each case constructs the same manifest the host loads.
export async function packValidationFixture(scenario: string) {
  const localId = fixturePack.__meta.packageId;
  const remoteId = secondaryFixture.__meta.packageId;
  let local = fixturePack;
  let remote = secondaryFixture;
  if (scenario === "local-endpoint-collision") {
    try {
      const colliding = { ...local, threadEndpoints: { "local-scope.get": async () => null } };
      standardHost(new Map([[localId, colliding]]), undefined, undefined, discoveredLocal);
      return Response.json({ accepted: true });
    } catch (error) {
      return Response.json({ accepted: false, error: String(error) }, { status: 422 });
    }
  } else if (scenario === "manifest-mismatch") {
    try {
      verifyPackedManifest(local, { name: localId, version: local.__meta.version,
        source: "local", entryAgents: ["other_agent"] });
      return Response.json({ accepted: true });
    } catch (error) {
      return Response.json({ accepted: false, error: String(error) }, { status: 422 });
    }
  } else if (scenario === "missing-parent-hook") {
    // Remove only the two required parent hooks. Keep the prompt's own
    // lifecycle hooks installed so this fixture reaches parent validation.
    const hooks = { ...secondaryFixture.hooks };
    delete hooks.foreign_before_system;
    delete hooks.foreign_system;
    remote = { ...secondaryFixture, hooks };
  } else if (["invalid-parent-hook-type", "invalid-parent-hook-body", "user-parent-hook"].includes(scenario)) {
    const hook = scenario === "user-parent-hook" ? "user_value_changed" :
      scenario === "invalid-parent-hook-type" ? "not_a_hook_type" : "after_system_message";
    remote = { ...secondaryFixture, hooks: { ...secondaryFixture.hooks, foreign_system: async () => ({
      id: "foreign_system", hook,
      execute: scenario === "invalid-parent-hook-body" ? null : async () => undefined,
    }) } };
  } else {
    const uses = new Map<string, unknown>([
      ["valid", ["record", localId + "/probe_prompt", remoteId + "/probe", "subagent_message"]],
      ["missing-tool", ["not_installed"]],
      ["foreign-tool", [remoteId + "/record"]],
      ["foreign-prompt", [remoteId + "/probe_prompt"]],
      ["foreign-private-agent", [remoteId + "/private_probe"]],
      ["invalid-uses", "record"],
      ["invalid-use-name", ["record", null]],
    ]);
    if (!uses.has(scenario)) return new Response(null, { status: 404 });
    local = { ...fixturePack, tools: { ...fixturePack.tools,
      check_dependency: async () => ({ description: "Synthetic declared dependencies",
        uses: uses.get(scenario), async execute() { return { status: "success" }; } }),
    } } satisfies PackedModule;
  }
  try {
    await registerCatalog(new Map(scenario === "missing-parent-hook" ? [[remoteId, remote]] :
      [[localId, local], [remoteId, remote]]),
      (_id, hook) => ({ ...hook, execute: (...args: Parameters<typeof hook.execute>) => hook.execute(...args) }));
    return Response.json({ accepted: true });
  } catch (error) {
    return Response.json({ accepted: false, error: String(error) }, { status: 422 });
  }
}
