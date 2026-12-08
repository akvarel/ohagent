// Test-only worker; its configuration disables all exposure and is never deployed.
import { canonicalAad, importRecipientKey, openCredential } from "../src/leased/envelope";
import { createQueueRunner } from "../src/leased/runner";
import { createHttpsAuthority } from "../src/leased/https";
import { createOpenRouterProvider } from "../src/leased/openrouter";
import { readJson } from "../src/contracts";

type Fixture = {
  pkcs8: string;
  input: unknown;
  domain: string;
  enqueue?: string;
  backend?: string;
};
const decode = (value: string) => Uint8Array.from(atob(value), x => x.charCodeAt(0)).buffer;
const encode = (value: Uint8Array) => btoa(String.fromCharCode(...value));
const ops = new Map([
  ["demo.read", { async run(input: unknown, model: (text: string, signal: AbortSignal) => Promise<string>, signal: AbortSignal) {
    return { proposal: await model(JSON.stringify(input), signal) };
  } }],
]);

function makeAuthority() {
  return createHttpsAuthority({
    origin: "https://authority.example",
    claimPath: "/claim", completePath: "/complete", token: "mock-worker-service-key",
  });
}

function settings(domain: string, key: CryptoKey) {
  return {
    instanceId: "instance-A", recipientId: "runner-A",
    aadDomain: domain, keys: new Map([["active", key]]), operations: ops,
    provider: createOpenRouterProvider("mock/model"),
  };
}

export default {
  async queue(batch: MessageBatch<unknown>, env: { KEY: string; AAD_DOMAIN: string }) {
    const key = await importRecipientKey(decode(env.KEY));
    await createQueueRunner({ ...settings(env.AAD_DOMAIN, key), authority: makeAuthority() })(batch);
  },
  async fetch(request: Request) {
    try {
      if (new URL(request.url).pathname === "/strict") return Response.json(await readJson(request, 3000, true));
      const fixture = await request.json<Fixture>();
      const data = fixture.input as {
        context: Parameters<typeof openCredential>[1];
        envelope: Parameters<typeof openCredential>[2];
      };
      if (new URL(request.url).pathname === "/aad")
        return Response.json({ aad: encode(canonicalAad(fixture.domain, data.context)) });
      const key = await importRecipientKey(decode(fixture.pkcs8));
      if (new URL(request.url).pathname === "/decode") {
        const bytes = await openCredential(fixture.domain, data.context, data.envelope, key);
        return Response.json({ bytes: encode(bytes) });
      }
      // Test the core with message spies for exact ack/retry observation.
      const events: unknown[] = [];
      const run = createQueueRunner({
        ...settings(fixture.domain, key),
        authority: fixture.backend === "https" ? makeAuthority() : {
          async claim(id) {
            events.push(["claim", id]);
            return data;
          },
          async complete(fence, idempotencyKey, result) {
            events.push(["complete", fence, idempotencyKey, result]);
            return fixture.backend === "stale" ? "retry" : "accepted";
          },
        },
      });
      await run({ messages: [{
        body: fixture.enqueue ?? data.context?.jobId,
        ack() { events.push("ack"); }, retry() { events.push("retry"); },
      }] } as unknown as MessageBatch<unknown>);
      return Response.json(events);
    } catch { return Response.json({ code: "rejected" }, { status: 400 }); }
  },
};
