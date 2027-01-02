// Synthetic portability fixture only. No account, external provider, or deployment.
import { discoveredPacks } from "./external-project/.generated-packs";
import { observeFixtureRuntimeEvent } from "./external-project/openai-fixture/index.mjs";
import { standardHost } from "../src/standard/host";

const host = standardHost(discoveredPacks,
  (_env, name) => name === "FIXTURE_RESPONSES_KEY" ? "synthetic-responses-key" :
    name === "FIXTURE_ACCOUNT_SECRET" ? "synthetic-account-header-secret" :
    name === "OPENAI_API_KEY" ? "synthetic-base-must-not-be-used" :
    ["DESIGNER_MODEL_API_KEY", "ANTHROPIC_API_KEY"].includes(name) ? "synthetic-external-agent-key" : undefined,
  {
    testClientApi: true,
    fixtureRecoveryAlarmMs: env => (env as {FIXTURE_FAST_ALARM?:string}).FIXTURE_FAST_ALARM === "yes" ? 800 : undefined,
    managedTenant: () => "tenant-1",
    observeFixtureRuntimeEvent,
    observeProviderFailure(event) {
      observeFixtureRuntimeEvent(event);
      if (event.origin === "platform-router") throw Error("Synthetic diagnostics sink failure");
    },
    async locate(req) {
      const tree = req.headers.get("x-fixture-tree");
      return tree === "external-motion" || tree === "external-diagram" || tree === "external-responses" ? { tenant: "tenant-1", tree } : null;
    },
    async authenticate(req) {
      const token = req.headers.get("authorization");
      if (token === "Bearer fixture-owner") return { id: "owner", username: "owner", role: "fixture" };
      if (token === "Bearer fixture-visitor") return { id: "visitor", username: "visitor", role: "fixture" };
      return null;
    },
    canAccess: (caller, location) => caller.id === "owner" && location.tenant === "tenant-1" && (location.tree === "external-motion" || location.tree === "external-diagram" || location.tree === "external-responses"),
  });
export const StandardTree = host.StandardTree;
export default host.worker;
