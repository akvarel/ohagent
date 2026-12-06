import { standardHost } from "./host";
import { fixturePack } from "./fixture-pack";

import { secondaryFixture } from "./secondary-fixture";

const host = standardHost(new Map([
  [fixturePack.__meta.packageId, fixturePack], [secondaryFixture.__meta.packageId, secondaryFixture],
]),
  (_env, key) => key === "OPENAI_API_KEY" ? "synthetic-no-network" : undefined);
export const StandardTree = host.StandardTree;
export default host.worker;
