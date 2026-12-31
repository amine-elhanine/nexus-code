// Window control & sandboxed visual registration IPC routes.

import { ipcMain } from "electron";
import type { MainIpcContext } from "./context.js";
import { registerVisualDocument, registerVisualPreview, unregisterVisualDocument } from "../visual-sandbox.js";
import { resolveEffectiveRoot } from "./workspace-routes.js";
import { ensureHomeDir } from "../home-service.js";
import { assertPayload, VisualPreviewRegisterSchema, VisualRegisterSchema, VisualUnregisterSchema } from "./schemas.js";

export function registerWindowRoutes(ctx: MainIpcContext): void {
  ipcMain.handle("window:minimize", () => { ctx.window()?.minimize(); });
  ipcMain.handle("window:maximize", () => {
    const win = ctx.window();
    if (win?.isMaximized()) {
      win.unmaximize();
      return false;
    } else {
      win?.maximize();
      return true;
    }
  });
  ipcMain.handle("window:close", () => { ctx.window()?.close(); });
  ipcMain.handle("window:isMaximized", () => ctx.window()?.isMaximized() ?? false);
  ipcMain.handle("visual:register", (_event, html: string) => {
    assertPayload(VisualRegisterSchema, html, "visual:register");
    return registerVisualDocument(html);
  });
  ipcMain.handle("visual:registerPreview", async (_event, payload: { scope: "code" | "home"; filePath: string; html?: string }) => {
    assertPayload(VisualPreviewRegisterSchema, payload, "visual:registerPreview");
    const rootDir = payload.scope === "code" ? await resolveEffectiveRoot(ctx) : await ensureHomeDir();
    return registerVisualPreview({ rootDir, entryRelPath: payload.filePath, html: payload.html });
  });
  ipcMain.handle("visual:unregister", (_event, id: string) => {
    assertPayload(VisualUnregisterSchema, id, "visual:unregister");
    return unregisterVisualDocument(id);
  });
}
