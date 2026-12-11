import { defineThreadEndpoint } from "@standardagents/spec";

export default defineThreadEndpoint(async (_req, state) =>
  Response.json({ own: (await state.invokeTool("record", {})).result,
    foreign: (await state.invokeTool("@fixtures/secondary/record", {})).status }));
