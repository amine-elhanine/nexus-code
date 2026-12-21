// Scheduled (cron) task IPC routes. Thin trust-boundary wrappers around
// ScheduledJobsService + cron validation; all business logic lives in the
// pure-Node service so the headless daemon shares it.

import { ipcMain } from "electron";
import { getAppSettings, saveAppSettings } from "../store.js";
import { describeCron, nextCronOccurrence, validateCron } from "../cron.js";
import type { ScheduledJobsService } from "../scheduled-jobs-service.js";
import type { MainIpcContext } from "./context.js";
import {
  assertPayload,
  BackgroundModeSchema,
  CronDescribeSchema,
  ScheduledJobCreateSchema,
  ScheduledJobIdSchema,
  ScheduledJobUpdateSchema,
} from "./schemas.js";

export function registerSchedulerRoutes(
  _ctx: MainIpcContext,
  service: ScheduledJobsService,
  options: { onBackgroundModeChanged?: (enabled: boolean) => void } = {},
): void {
  ipcMain.handle("scheduler:list", async () => {
    await service.ready();
    return service.list();
  });

  ipcMain.handle("scheduler:create", async (_event, payload) => {
    assertPayload(ScheduledJobCreateSchema, payload, "scheduler:create");
    return service.create(payload);
  });

  ipcMain.handle("scheduler:update", async (_event, id: string, patch) => {
    assertPayload(ScheduledJobUpdateSchema, [id, patch], "scheduler:update");
    return service.update(id, patch);
  });

  ipcMain.handle("scheduler:delete", async (_event, id: string) => {
    assertPayload(ScheduledJobIdSchema, [id], "scheduler:delete");
    return service.remove(id);
  });

  ipcMain.handle("scheduler:run-now", async (_event, id: string) => {
    assertPayload(ScheduledJobIdSchema, [id], "scheduler:run-now");
    await service.ready();
    return service.runNow(id);
  });

  ipcMain.handle("scheduler:cancel", async (_event, id: string) => {
    assertPayload(ScheduledJobIdSchema, [id], "scheduler:cancel");
    await service.ready();
    return service.cancelJob(id);
  });

  ipcMain.handle("scheduler:describe-cron", (_event, cron: string) => {
    assertPayload(CronDescribeSchema, [cron], "scheduler:describe-cron");
    const result = validateCron(cron);
    if (!result.valid) return { valid: false, error: result.error };
    const next = nextCronOccurrence(result.schedule, new Date());
    return { valid: true, description: describeCron(cron), nextRunAt: next ? next.toISOString() : null };
  });

  ipcMain.handle("scheduler:background:get", async () => {
    const settings = await getAppSettings();
    return settings.runInBackground === true;
  });

  ipcMain.handle("scheduler:background:set", async (_event, enabled: boolean) => {
    assertPayload(BackgroundModeSchema, enabled, "scheduler:background:set");
    await saveAppSettings({ runInBackground: Boolean(enabled) });
    options.onBackgroundModeChanged?.(Boolean(enabled));
    return Boolean(enabled);
  });
}
