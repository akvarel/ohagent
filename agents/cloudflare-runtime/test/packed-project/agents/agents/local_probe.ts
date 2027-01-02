import { defineAgent } from "@standardagents/spec";

export default defineAgent({ name: "local_probe", description: "Synthetic unpacked agent", primary: false,
  sideA: { handler: "echo" }, sideB: { human: true } });
