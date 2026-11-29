// Window control & sandboxed visual registration IPC routes.

import { ipcMain } from "electron";
import type { MainIpcContext } from "./context.js";
import { registerVisualDocument, unregisterVisualDocument } from "../visual-sandbox.js";
import { assertPayload, VisualRegisterSchema, VisualUnregisterSchema } from "./schemas.js";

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
  ipcMain.handle("visual:unregister", (_event, id: string) => {
    assertPayload(VisualUnregisterSchema, id, "visual:unregister");
    return unregisterVisualDocument(id);
  });
}
