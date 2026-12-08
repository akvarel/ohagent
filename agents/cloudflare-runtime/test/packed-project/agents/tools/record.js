import { defineTool } from "@standardagents/spec";

export default defineTool({ description: "Local tool colliding with packed tools",
  async execute() { return { status: "success", result: "local-record" }; },
});
