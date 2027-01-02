import { env as fixtureBindings } from "cloudflare:workers";
import { discoveredLocal } from "./.generated-local";
import { discoveredPacks } from "./.generated-packs";
import { packValidationFixture } from "./pack-validation-fixture";
import { standardHost } from "./host";
import { fixturePack } from "./fixture-pack";

import { secondaryFixture } from "./secondary-fixture";

let failedFirstWrite = false;
let failedMessageDeletion = false;
let failedDraftDeletion = false;
let failedScopedQueue = false;
let failedEffectClaim = false;
const directoryProfiles = new Map<string, unknown>();

// Vary registration between fresh workerd isolates, never via a request.
const rollout = (fixtureBindings as { FIXTURE_ROLLOUT?: string }).FIXTURE_ROLLOUT;
const installed = new Map([
  ...discoveredPacks, [fixturePack.__meta.packageId, fixturePack] as const,
  [secondaryFixture.__meta.packageId, secondaryFixture] as const,
]);
if (rollout === "retired" || rollout === "absent") installed.delete(fixturePack.__meta.packageId);
if (rollout === "secondary-update") installed.set(secondaryFixture.__meta.packageId, {
  ...secondaryFixture, __meta: { ...secondaryFixture.__meta, version: "2.0.0" },
});
const host = standardHost(installed,
  (_env, key) => key === "FIXTURE_CARRY_INSTANCE" ? "fixture-instance-carry" : key === "FIXTURE_FLAG_VETO" ? "yes" : key.startsWith("FIXTURE_FLAG_") ? "false" : key === "OPENAI_API_KEY" ? "synthetic-no-network" : key === "FIXTURE_ACCOUNT_ENV" ? "synthetic-instance-3561" : key === "FIXTURE_ACCOUNT_UNAVAILABLE" ? "synthetic-fallback-3581" : undefined,
  // Synthetic routing and identities ONLY. Never expose this fixture or
  // use the test location header as an authorization decision in an app.
  {
    testClientApi: true,
    archivedManagedPackages: rollout === "retired" ? [fixturePack.__meta.packageId] : [],
    pauseFixtureHandlerClaim(message, env) {
      if ((env as { FIXTURE_PAUSE_HANDLER_CLAIM?: string }).FIXTURE_PAUSE_HANDLER_CLAIM === "yes" &&
          message.content === "handler-pre-claim-fixture") return new Promise<void>(() => {});
    },
    beforeFixtureMessageWrite(messages) {
      const deletionRoot = messages.find(message => message.depth === 0 && message.tool_calls?.includes("delete trace one"));
      if (!failedMessageDeletion && deletionRoot &&
          messages.filter(message => message.depth === 0 && message.content === "fixture done").length === 2 &&
          !messages.some(message => message.parent_id === deletionRoot.id && message.tool_calls)) {
        failedMessageDeletion = true;
        throw Error("Injected nested message deletion failure");
      }
      if (!failedFirstWrite && messages.at(-1)?.content === "queue-message-write-failure-fixture") {
        failedFirstWrite = true;
        throw Error("Injected message write failure");
      }
    },
    afterFixtureModelDraftWrite(draft, messages) {
      // Throw after writing the marker but before the surrounding SQLite
      // transaction commits. The synthetic user message selects this cut.
      const source = messages.filter(m => m.role === "user" &&
        m.depth === draft.depth && m.parent_id === draft.parent_id).at(-1);
      if (draft.prompt === "tool_choice_none" && source?.content === "marker write failure")
        throw Error("Injected first model marker transaction failure");
    },
    afterFixtureProviderOriginWrite(message) {
      if (message.content === "fixture origin rollback assistant")
        throw Error("Injected provider origin transaction failure");
    },
    beforeFixtureModelSettlement(message) {
      if (message.content === "visible rollback answer") throw Error("Injected model settlement transaction failure");
    },
    beforeFixtureDraftDeletionCommit(draft, messages) {
      if (!failedDraftDeletion && messages.some(m => m.role === "user" && m.content === "stream-delete-fixture-rollback")) {
        failedDraftDeletion = true;
        throw Error("Injected draft deletion transaction failure");
      }
    },
    beforeFixtureEffectClaimCommit(effect) {
      if (!failedEffectClaim && (effect.args as { label?: string })?.label === "rollback") {
        failedEffectClaim = true;
        throw Error("Injected scheduled effect claim rollback");
      }
    },
    beforeFixtureHandoffCommit(content) {
      if (content === "Handoff: rollback" || content === "queued handoff rollback") throw Error("Injected handoff transaction failure");
    },
    beforeFixtureQueueCommit(content) {
      if (!failedScopedQueue && content === "scoped-task-rollback-fixture") {
        failedScopedQueue = true;
        throw Error("Injected scoped bootstrap queue write failure");
      }
      if (content === "transfer-queue-rollback" || content === "transfer-init-queue-rollback") throw Error("Injected cross-thread queue write failure");
      if (content.endsWith("\n\nfixture return rollback")) throw Error("Injected return queue write failure");
    },
    pauseFixtureQueuedHandoffAfterResult(name, env) {
      if ((env as { FIXTURE_PAUSE_QUEUED_HANDOFF_RESULT?: string }).FIXTURE_PAUSE_QUEUED_HANDOFF_RESULT === "yes" &&
          name === "@fixtures/secondary/probe") return new Promise<void>(() => {});
    },
    pauseFixtureHandoffAfterCommit(content, env) {
      if ((env as { FIXTURE_PAUSE_HANDOFF?: string }).FIXTURE_PAUSE_HANDOFF === "yes" &&
          (content === "Handoff: accepted" || content === "")) return new Promise<void>(() => {});
    },
    pauseFixtureChildMessageAfterCommit(content, env) {
      if ((env as { FIXTURE_SHORT_WATCHDOG?: string }).FIXTURE_SHORT_WATCHDOG === "yes" &&
          (content === "transfer-parked" || content === "transfer-init-parked")) return new Promise<void>(() => {});
    },
    pauseFixtureChildResultAfterCommit(content, env) {
      if ((env as { FIXTURE_SHORT_WATCHDOG?: string }).FIXTURE_SHORT_WATCHDOG === "yes" &&
          content.endsWith("\n\nfixture return parked")) return new Promise<void>(() => {});
    },
    deferFixtureScopedKick(env) {
      return (env as { FIXTURE_DEFER_SCOPED_KICK?: string }).FIXTURE_DEFER_SCOPED_KICK === "yes";
    },
    fixtureRecoveryAlarmMs(env) {
      if ((env as { FIXTURE_SHORT_WATCHDOG?: string }).FIXTURE_SHORT_WATCHDOG === "yes") return 3000;
    },
    failFixtureDeletionAfterFence: req => req.headers.get("x-fixture-delete-failure") === "after-fence",
    managedTenant: caller => caller.id === "other-tenant" || caller.role === "fixture-other-owner" ? "tenant-2" : "tenant-1",
    managedAdmin: caller => caller.id === "admin",
    skillMutationAllowed: (_env, scope) => scope.tenant === "tenant-1" && scope.userId === "owner",
    async userProfileLookup(env, { tenant, userId }) {
      const version = (env as { FIXTURE_ACCOUNT_SCOPE_VERSION?: string }).FIXTURE_ACCOUNT_SCOPE_VERSION ?? "off";
      if (version === "identity-missing") return null;
      if (version === "identity-failure") throw Error("synthetic private authority details");
      const key = JSON.stringify([tenant, userId, version]);
      if (directoryProfiles.has(key)) return directoryProfiles.get(key);
      const record = {
        id: version === "identity-wrong-id" ? "another-user" : userId,
        username: tenant + "-" + userId,
        role: "fixture-directory-role",
        display_name: tenant + ":" + version,
        email: null,
        avatar_url: "https://example.invalid/avatar",
        roles: version === "identity-invalid" ? [{ credential: "synthetic nested secret" }] : ["billing:read", "CaseSensitive:*"],
        permissions: ["fixture:permission"],
        credential: "synthetic credential must never reach profile",
      };
      directoryProfiles.set(key, record);
      return record;
    },
    userEnvLookup(_env, { tenant, userId }, name) {
      const version = (_env as { FIXTURE_ACCOUNT_SCOPE_VERSION?: string }).FIXTURE_ACCOUNT_SCOPE_VERSION;
      if (version && version !== "off" && tenant === "tenant-1" && userId === "owner") {
        if (name === "IMMEDIATE_OBJECT_VALUE") return "fixture-account-immediate-" + version;
        if (name === "FIXTURE_SCOPED_A") return "fixture-account-a-" + version;
        if (name === "FIXTURE_SCOPED_Z" && version === "full") return "fixture-account-z-full";
        if (name === "FIXTURE_CARRY_EMPTY") return "";
        if (["FIXTURE_CARRY_AGENT", "FIXTURE_CARRY_PROMPT", "FIXTURE_CARRY_THREAD"].includes(name)) return "fixture-account-lower-priority";
      }
      if (name === "FIXTURE_FLAG_ACCOUNT") return tenant === "tenant-1" && userId === "owner" ? "YeS" : "false";
      if (["FIXTURE_FLAG_VETO", "FIXTURE_FLAG_AGENT", "FIXTURE_FLAG_PROMPT"].includes(name)) return "false";
      if (name === "FIXTURE_ACCOUNT_UNAVAILABLE") throw Error("synthetic authority unavailable with private details");
      if (["FIXTURE_PROMPT_COMMON", "FIXTURE_AGENT_NESTED_SECRET", "FIXTURE_ACCOUNT_CONFIG"].includes(name)) return "synthetic-lower-account";
      if (name === "FIXTURE_ACCOUNT_EMPTY" && tenant === "tenant-1" && userId === "owner") return "";
      if (name !== "FIXTURE_ACCOUNT_ENV") return undefined;
      if (tenant === "tenant-1" && userId === "owner") return "synthetic-account-owner-4271";
      if (tenant === "tenant-1" && userId === "visitor") return "synthetic-account-visitor-5318";
      if (tenant === "tenant-2" && userId === "other-tenant") return "synthetic-account-other-6213";
    },
    async locate(req) {
      const tree = req.headers.get("x-fixture-tree");
      return tree ? { tenant: req.headers.get("x-fixture-tenant") ?? "tenant-1", tree } : null;
    },
    async authenticate(req) {
      const token = req.headers.get("authorization");
      if (token === "Bearer fixture-owner-other") return { id: "owner", username: "owner", role: "fixture-other-owner" };
      const identities = new Map([
        ["Bearer fixture-owner", "owner"], ["Bearer fixture-visitor", "visitor"],
        ["Bearer fixture-admin", "admin"], ["Bearer fixture-other", "other-tenant"],
      ]);
      const subject = identities.get(token ?? "");
      if (!subject) return null;
      // Test that endpointCaller copies identity fields, not external secrets.
      const user = { id: subject, username: subject,
        role: "fixture", credential: "must-not-reach-endpoints" };
      return user;
    },
    canAccess: (caller, location) => caller.id === "owner" && location.tenant === "tenant-1",
  }, discoveredLocal);
export const StandardTree = host.StandardTree;
export default {
  fetch(req: Request, env: Parameters<typeof host.worker.fetch>[1]) {
    const prefix = "/__fixture/validate-pack/";
    const path = new URL(req.url).pathname;
    if (req.method === "GET" && path.startsWith(prefix))
      return packValidationFixture(path.slice(prefix.length));
    return host.worker.fetch(req, env);
  },
};
