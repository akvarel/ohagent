// Providers §9: model-step telemetry joins the owning flow, not each step.
export function providerMetadataPatch(part, source, replace) {
  if (part !== "runtime") return source;
  source = 'import { startProviderMetadata, joinProviderMetadata } from "../provider-metadata.ts";\n' + source;
  source = replace(source, "async callModel(thread, prompt, request, draft, nested = false)",
    "async callModel(thread, prompt, request, draft, nested = false, owner)");
  source = replace(source, "                }, draft, true);", "                }, draft, true, context);");
  source = replace(source, "this.runtime.callModel(this.thread, prompt, request, draft);",
    "this.runtime.callModel(this.thread, prompt, request, draft, false, this);");
  source = replace(source, "                    responseOrigins.set(response, { model, provider, fingerprint });",
    `                    responseOrigins.set(response, { model, provider, fingerprint });
                    startProviderMetadata(owner, thread, provider, effective.model, response, attemptSecrets, effective.signal);`);
  source = replace(source, "            await this.settle();\n        }\n    }\n    async loop()",
    "            await joinProviderMetadata(this);\n            await this.settle();\n        }\n    }\n    async loop()");
  source = replace(source, "        if (this.sessionEnded)\n            await this.deliverToParent();",
    "        if (this.sessionEnded) {\n            await joinProviderMetadata(this);\n            await this.deliverToParent();\n        }");
  // A direct prompt without a running Execution still owns a whole flow.
  source = replace(source, "        const context = execution ?? new Execution(this, thread, side);",
    "        const context = execution ?? new Execution(this, thread, side);\n        try {");
  source = replace(source, " || 'The sub-prompt returned no content.' };",
    " || 'The sub-prompt returned no content.' };\n        } finally { if (!execution) await joinProviderMetadata(context); }");
  return source;
}
