import type { PackedExports } from "@standardagents/spec";
export declare const __meta: PackedExports["__meta"];
export declare const agents: PackedExports["agents"];
export declare const prompts: PackedExports["prompts"];
export declare const tools: PackedExports["tools"];
export declare const models: PackedExports["models"];
export declare const threadEndpoints: NonNullable<PackedExports["threadEndpoints"]>;

export declare function observeFixtureRuntimeEvent(event: {type:string;threadId:string}): void;
