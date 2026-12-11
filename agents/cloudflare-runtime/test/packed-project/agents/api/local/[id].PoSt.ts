import { defineThreadEndpoint } from "@standardagents/spec";

export default defineThreadEndpoint(async (req, state, params) =>
  Response.json({ id: params.id, input: await req.json(), value: (await state.invokeTool("record", {})).result }));
