// Broadcast helper for app-resource changes (opened/active/edited/removed) so
// the renderer's sidebar panels refresh and auto-open when the agent opens a
// document. Plain-node safe: missing Electron simply becomes a no-op.
import { createRequire } from "node:module";

const electronRequire = createRequire(import.meta.url);

export type AppResourcesChangedPayload = {
  sessionId?: string;
  appId?: string;
  resourceId?: string;
  /** Mode (home/code/notebook) the resource/panel belongs to. */
  mode?: string;
  /** True when the sidebar panel should open/focus for this app. */
  openPanel?: boolean;
  reason?: "open" | "close" | "active" | "update";
};

export function notifyAppResourcesChanged(payload: AppResourcesChangedPayload): void {
  try {
    const mod = electronRequire("electron") as {
      BrowserWindow?: {
        getAllWindows?: () => Array<{ webContents?: { send?: (channel: string, payload: unknown) => void } }>;
      };
    };
    const windows = mod?.BrowserWindow?.getAllWindows?.() || [];
    for (const win of windows) {
      try {
        win.webContents?.send?.("app-resources:changed", payload);
      } catch { /* window closing */ }
    }
  } catch {
    /* plain node (unit tests) */
  }
}
