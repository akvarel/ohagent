import { standardHost } from "./host";
import { fixturePack } from "./fixture-pack";

import { secondaryFixture } from "./secondary-fixture";

const host = standardHost(new Map([
  [fixturePack.__meta.packageId, fixturePack], [secondaryFixture.__meta.packageId, secondaryFixture],
]),
  (_env, key) => key === "OPENAI_API_KEY" ? "synthetic-no-network" : undefined,
  // Synthetic routing and identities ONLY. Never expose this fixture or
  // use the test location header as an authorization decision in an app.
  {
    testClientMessages: true,
    async locate(req) {
      const tree = req.headers.get("x-fixture-tree");
      return tree ? { tenant: req.headers.get("x-fixture-tenant") ?? "tenant-1", tree } : null;
    },
    async authenticate(req) {
      const token = req.headers.get("authorization");
      if (token !== "Bearer fixture-owner" && token !== "Bearer fixture-visitor") return null;
      const owner = token === "Bearer fixture-owner";
      // Test that endpointCaller copies identity fields, not external secrets.
      const user = { id: owner ? "owner" : "visitor", username: owner ? "owner" : "visitor",
        role: "fixture", credential: "must-not-reach-endpoints" };
      return user;
    },
    canAccess: (caller, location) => caller.id === "owner" && location.tenant === "tenant-1",
  });
export const StandardTree = host.StandardTree;
export default host.worker;
