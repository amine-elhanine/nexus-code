// IPC routes for Multi-Profile isolation and Live Personas / SOUL.md (Phase 8).

import { ipcMain } from "electron";
import { activeProfileDir, appBaseUserData, resetStoreCache } from "../store.js";
import { createProfile, deleteProfile, listProfiles, switchProfile } from "../profiles-service.js";
import { getActivePersonaId, listPersonas, readSoulFile, saveSoulFile, setActivePersona } from "../persona-service.js";
import { assertPayload } from "./schemas.js";
import type { MainIpcContext } from "./context.js";
import { z } from "zod";

const ProfileCreateSchema = z.object({
  name: z.string().trim().min(1).max(64),
  id: z.string().trim().max(48).optional(),
  description: z.string().trim().max(200).optional(),
}).strict();

const ProfileIdSchema = z.string().trim().min(1).max(48);
const PersonaIdSchema = z.string().trim().min(1).max(48);
const SoulSaveSchema = z.string().max(24_000);

export function registerProfileRoutes(ctx?: MainIpcContext): void {
  ipcMain.handle("profiles:list", async () => {
    return listProfiles(appBaseUserData());
  });

  ipcMain.handle("profiles:create", async (_event, payload) => {
    assertPayload(ProfileCreateSchema, payload, "profiles:create");
    return createProfile(appBaseUserData(), payload);
  });

  ipcMain.handle("profiles:switch", async (_event, id: string) => {
    assertPayload(ProfileIdSchema, id, "profiles:switch");
    const reg = await switchProfile(appBaseUserData(), id);
    resetStoreCache();
    ctx?.setActive({ projectId: null, sessionId: null, projectRoot: null });
    return reg;
  });

  ipcMain.handle("profiles:delete", async (_event, id: string) => {
    assertPayload(ProfileIdSchema, id, "profiles:delete");
    return deleteProfile(appBaseUserData(), id);
  });

  ipcMain.handle("persona:get", async () => {
    const dir = activeProfileDir();
    const [activeId, personas, soul] = await Promise.all([
      getActivePersonaId(dir),
      listPersonas(dir),
      readSoulFile(dir),
    ]);
    return { activeId, personas, soul };
  });

  ipcMain.handle("persona:set", async (_event, id: string) => {
    assertPayload(PersonaIdSchema, id, "persona:set");
    return setActivePersona(activeProfileDir(), id);
  });

  ipcMain.handle("persona:save-soul", async (_event, content: string) => {
    assertPayload(SoulSaveSchema, content, "persona:save-soul");
    return saveSoulFile(activeProfileDir(), content);
  });
}
