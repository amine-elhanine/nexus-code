// Public plugin SDK (v1) — the ONLY module third-party plugins may import.
//
// A plugin's entry file receives a frozen `nexus` object with exactly these
// methods. Plugins MUST NOT import agent-service, store, or any other internal
// file: those paths are unstable and privileged. Everything a plugin can do goes
// through this contract + the manifest.
//
// ```js
// // my-plugin/dist/index.js
// nexus.registerTool({
//   name: "greet",
//   description: "Greet someone by name",
//   parameters: {
//     type: "object",
//     properties: { name: { type: "string", description: "Person to greet" } },
//     required: ["name"],
//   },
//   requiresApproval: false,
//   handler: (args) => `Hello, ${args.name}!`,
// });
// nexus.registerCommand({ name: "hello", description: "Say hello", promptTemplate: "Say hi to {{input}}" });
// nexus.on("run:start", () => nexus.log("run started"));
// ```
//
// Version policy: additive changes only within v1. Breaking changes ship a
// new apiVersion ("2") with migration notes; v1 entries keep loading.

import type { PluginMode, PluginPermission } from "./plugin-manifest.js";

export const PLUGIN_SDK_VERSION = "1";

export type SdkToolDefinition = {
  name: string;
  description: string;
  /** JSON Schema (type: "object") describing the tool arguments for the model. */
  parameters?: Record<string, unknown>;
  modes?: PluginMode[];
  /** Must be a subset of the manifest's approved permissions. */
  permissions?: PluginPermission[];
  /** Default true: sensitive tools ask the user on every call. */
  requiresApproval?: boolean;
  timeoutMs?: number;
  handler?: (args: Record<string, unknown>, context: { mode: string }) => unknown | Promise<unknown>;
};

export type SdkCommandDefinition = {
  name: string;
  description: string;
  /** Template used when invoked as `/<name> [input]`. Supports `{{input}}`. */
  promptTemplate?: string;
  modes?: PluginMode[];
};

export type SdkContextProviderDefinition = {
  name: string;
  description?: string;
  modes?: PluginMode[];
};

export type SdkEventName =
  | "run:start"
  | "run:end"
  | "tool:before"
  | "tool:after"
  | "task:completed"
  | "task:failed";

export type PluginFetchInit = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
};

export type PluginFetchResponse = {
  ok: boolean;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  text: string;
};

export type ExtensionAPI = {
  registerTool(def: SdkToolDefinition): void;
  registerCommand(def: SdkCommandDefinition): void;
  registerContextProvider(
    def: SdkContextProviderDefinition,
    handler?: (context: { mode: string; projectRoot?: string }) => Promise<string> | string
  ): void;
  on(event: SdkEventName, handler: (...args: unknown[]) => unknown): void;
  log(message: string): void;
  storage: {
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<void>;
    delete(key: string): Promise<boolean>;
    list(): Promise<string[]>;
  };
  fetch(url: string, init?: PluginFetchInit): Promise<PluginFetchResponse>;
  workspace: {
    readFile(relPath: string): Promise<string>;
    listFiles(relDir?: string): Promise<string[]>;
  };
  config: {
    get(key: string): Promise<string | undefined>;
  };
};

/**
 * Type helper for plugin authors (and for bundled sample plugins):
 * `export default definePlugin((nexus) => { ... })`.
 */
export function definePlugin(setup: (api: ExtensionAPI) => void): (api: ExtensionAPI) => void {
  return setup;
}

export type { PluginMode, PluginPermission };
