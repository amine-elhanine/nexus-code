// Migration importer IPC routes (Phase 5): scan other agents' configs and
// import the selected items into Nexus. The renderer sends only a source name
// + item ids (never filesystem paths or key values).

import { ipcMain } from "electron";
import { assertPayload, MigrationApplySchema } from "./schemas.js";
import { applyMigration, scanMigration } from "../migration-service.js";
import type { MainIpcContext } from "./context.js";

export function registerMigrationRoutes(ctx: MainIpcContext): void {
  ipcMain.handle("migration:scan", async () => {
    return scanMigration({ projectRoot: ctx.active().projectRoot || "" });
  });
  ipcMain.handle("migration:apply", async (_event, input: { source: "claude" | "cursor" | "codex" | "openclaw"; itemIds?: string[]; importKeys?: boolean }) => {
    assertPayload(MigrationApplySchema, input, "migration:apply");
    const result = await applyMigration({
      projectRoot: ctx.active().projectRoot || "",
      source: input.source,
      itemIds: input.itemIds,
      importKeys: input.importKeys === true,
    });
    if (result.imported.length > 0) ctx.window()?.webContents.send("skills:changed");
    return result;
  });
}
