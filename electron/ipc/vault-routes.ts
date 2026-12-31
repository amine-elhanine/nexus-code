// Vault + human-handoff IPC routes.
//
// Main-process-only secret isolation: the renderer can manage the vault in
// Settings → Vault (explicit user actions) and answer unlock/fill-confirmation
// prompts, but agent tool calls never cross these routes. Events carry only
// metadata (entry name/type/origin/field names), never secret values.
import { ipcMain, dialog, type IpcMainInvokeEvent } from "electron";
import type { MainIpcContext } from "./context.js";
import {
  assertPayload,
  VaultInitializeSchema,
  VaultUnlockSchema,
  VaultSetPassphraseSchema,
  VaultListEntriesSchema,
  VaultEntryIdSchema,
  VaultEntryInputSchema,
  VaultUpdateEntrySchema,
  VaultSettingsPatchSchema,
  VaultAuditQuerySchema,
  VaultResolveFillSchema,
  VaultCancelUnlockSchema,
  HandoffResolveSchema,
} from "./schemas.js";
import { vaultService } from "../vault/vault-service.js";
import {
  setVaultConfirmNotifier,
  setVaultConfirmResolvedNotifier,
  listPendingVaultConfirmations,
  resolveVaultFillConfirmation,
} from "../vault/vault-confirmation.js";
import {
  setHandoffNotifier,
  listPendingHandoffs,
  resolveHandoff,
} from "../vault/handoff-service.js";
import type { VaultItemInput, VaultItemType } from "../vault/vault-types.js";

function send(ctx: MainIpcContext, channel: string, payload: unknown): void {
  try {
    const win = ctx.window();
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  } catch {
    /* window is best-effort (reload/close) */
  }
}

// Defense-in-depth for secret-bearing routes: only the main window's top frame
// may invoke them (never a subframe or another webContents).
function assertMainWindowSender(ctx: MainIpcContext, event: IpcMainInvokeEvent | undefined, channel: string): void {
  const wc = ctx.window()?.webContents;
  if (!wc || !event?.sender || event.sender.id !== wc.id) {
    throw new Error(`Unauthorized sender for ${channel}.`);
  }
  if (event.senderFrame && event.senderFrame.parent) {
    throw new Error(`Unauthorized sender for ${channel}.`);
  }
}

export function registerVaultRoutes(ctx: MainIpcContext): void {
  // Status + interactive prompt events. Only metadata crosses IPC.
  vaultService.setNotifier((event) => {
    if (event.type === "status") send(ctx, "vault:status", event.status);
    else if (event.type === "unlock-request") send(ctx, "vault:unlock-request", event.request);
    else if (event.type === "unlock-resolved") {
      send(ctx, "vault:unlock-resolved", { id: event.id, sessionId: event.sessionId, unlocked: event.unlocked });
    }
  });
  setVaultConfirmNotifier((request) => send(ctx, "vault:fill-confirmation", request));
  setVaultConfirmResolvedNotifier((id) => send(ctx, "vault:fill-confirmation-resolved", { id }));
  setHandoffNotifier((event) => {
    if (event.type === "request") send(ctx, "handoff:request", event.request);
    else send(ctx, "handoff:resolved", { id: event.id, decision: event.decision });
  });

  ipcMain.handle("vault:status", (event) => {
    assertMainWindowSender(ctx, event, "vault:status");
    return vaultService.getStatus();
  });

  ipcMain.handle("vault:initialize", async (event, payload: { passphrase?: string }) => {
    assertMainWindowSender(ctx, event, "vault:initialize");
    assertPayload(VaultInitializeSchema, payload ?? {}, "vault:initialize");
    return vaultService.initialize(payload?.passphrase);
  });

  ipcMain.handle("vault:unlock", async (event, payload: { passphrase?: string }) => {
    assertMainWindowSender(ctx, event, "vault:unlock");
    assertPayload(VaultUnlockSchema, payload ?? {}, "vault:unlock");
    return vaultService.unlock(payload?.passphrase);
  });

  ipcMain.handle("vault:set-passphrase", async (event, payload: { passphrase: string }) => {
    assertMainWindowSender(ctx, event, "vault:set-passphrase");
    assertPayload(VaultSetPassphraseSchema, payload ?? {}, "vault:set-passphrase");
    return vaultService.setPassphrase(payload.passphrase);
  });

  ipcMain.handle("vault:lock", async (event) => {
    assertMainWindowSender(ctx, event, "vault:lock");
    return vaultService.lock("manual");
  });

  ipcMain.handle("vault:list-entries", (event, payload?: { type?: VaultItemType }) => {
    assertMainWindowSender(ctx, event, "vault:list-entries");
    assertPayload(VaultListEntriesSchema, payload ?? {}, "vault:list-entries");
    return vaultService.listEntries(payload?.type);
  });

  ipcMain.handle("vault:get-entry", (event, id: string) => {
    assertMainWindowSender(ctx, event, "vault:get-entry");
    assertPayload(VaultEntryIdSchema, [id], "vault:get-entry");
    return vaultService.getItem(id);
  });

  ipcMain.handle("vault:create-entry", async (event, input: VaultItemInput) => {
    assertMainWindowSender(ctx, event, "vault:create-entry");
    assertPayload(VaultEntryInputSchema, input, "vault:create-entry");
    return vaultService.createItem(input);
  });

  ipcMain.handle("vault:update-entry", async (event, payload: { id: string; entry: VaultItemInput }) => {
    assertMainWindowSender(ctx, event, "vault:update-entry");
    assertPayload(VaultUpdateEntrySchema, payload, "vault:update-entry");
    return vaultService.updateItem(payload.id, payload.entry);
  });

  ipcMain.handle("vault:delete-entry", async (event, id: string) => {
    assertMainWindowSender(ctx, event, "vault:delete-entry");
    assertPayload(VaultEntryIdSchema, [id], "vault:delete-entry");
    return vaultService.deleteItem(id);
  });

  ipcMain.handle("vault:set-settings", async (event, patch: Record<string, unknown>) => {
    assertMainWindowSender(ctx, event, "vault:set-settings");
    assertPayload(VaultSettingsPatchSchema, patch ?? {}, "vault:set-settings");
    return vaultService.setSettings(patch);
  });

  ipcMain.handle("vault:get-audit", (event, payload?: { limit?: number }) => {
    assertMainWindowSender(ctx, event, "vault:get-audit");
    assertPayload(VaultAuditQuerySchema, payload ?? {}, "vault:get-audit");
    return vaultService.getAudit(payload?.limit);
  });

  ipcMain.handle("vault:resolve-fill", (event, payload: { id: string; decision: "allow_once" | "allow_session" | "deny" }) => {
    assertMainWindowSender(ctx, event, "vault:resolve-fill");
    assertPayload(VaultResolveFillSchema, payload, "vault:resolve-fill");
    return resolveVaultFillConfirmation(payload.id, payload.decision);
  });

  ipcMain.handle("vault:cancel-unlock", (event, payload: { id: string }) => {
    assertMainWindowSender(ctx, event, "vault:cancel-unlock");
    assertPayload(VaultCancelUnlockSchema, payload, "vault:cancel-unlock");
    return vaultService.cancelUnlockRequest(payload.id);
  });

  // Pull-style replay after a renderer reload: prompts that were emitted while
  // the renderer was reloading are still pending in main.
  ipcMain.handle("vault:pending", (event) => {
    assertMainWindowSender(ctx, event, "vault:pending");
    return {
      unlocks: vaultService.listPendingUnlockRequests(),
      confirmations: listPendingVaultConfirmations(),
    };
  });

  // Backups are always encrypted vault files. Paths come from the OS dialog,
  // never from renderer-supplied strings, so a compromised renderer cannot
  // turn backup export into arbitrary file write/exfiltration.
  ipcMain.handle("vault:export-backup", async (event) => {
    assertMainWindowSender(ctx, event, "vault:export-backup");
    const win = ctx.window();
    const now = new Date().toISOString().slice(0, 10);
    const result = win
      ? await dialog.showSaveDialog(win, {
          title: "Export encrypted Vault backup",
          defaultPath: `nexus-vault-backup-${now}.vault.enc`,
          filters: [{ name: "Encrypted Vault Backup", extensions: ["enc"] }],
        })
      : await dialog.showSaveDialog({
          title: "Export encrypted Vault backup",
          defaultPath: `nexus-vault-backup-${now}.vault.enc`,
          filters: [{ name: "Encrypted Vault Backup", extensions: ["enc"] }],
        });
    if (result.canceled || !result.filePath) return { exported: false, cancelled: true };
    return vaultService.exportBackup(result.filePath);
  });

  ipcMain.handle("vault:import-backup", async (event) => {
    assertMainWindowSender(ctx, event, "vault:import-backup");
    const win = ctx.window();
    const options = {
      title: "Import encrypted Vault backup",
      properties: ["openFile" as const],
      filters: [{ name: "Encrypted Vault Backup", extensions: ["enc"] }],
    };
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths?.length) return { imported: false, cancelled: true };
    const status = await vaultService.importBackup(result.filePaths[0]);
    return { imported: true, status };
  });

  ipcMain.handle("handoff:pending", (event) => {
    assertMainWindowSender(ctx, event, "handoff:pending");
    return listPendingHandoffs();
  });

  ipcMain.handle("handoff:resolve", (event, payload: { id: string; decision: "done" | "cancel" }) => {
    assertMainWindowSender(ctx, event, "handoff:resolve");
    assertPayload(HandoffResolveSchema, payload, "handoff:resolve");
    return resolveHandoff(payload.id, payload.decision);
  });
}
