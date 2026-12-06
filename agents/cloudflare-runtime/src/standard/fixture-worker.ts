import { standardHost } from "./host";
import { fixturePack } from "./fixture-pack";

const host = standardHost(new Map([[fixturePack.__meta.packageId, fixturePack]]),
  (_env, key) => key === "OPENAI_API_KEY" ? "synthetic-no-network" : undefined);
export const StandardTree = host.StandardTree;
export default host.worker;
