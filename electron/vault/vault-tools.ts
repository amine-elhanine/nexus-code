// Agent-facing vault tools. These are the ONLY way the model interacts with
// the vault, and their inputs/outputs are deliberately secret-free:
//
// - vault_list_entries: metadata only (id/type/name/origins/field names).
// - vault_fill: entry id/intent/optional field names only — never values,
//   selectors, URLs, or script. Main resolves the current page origin, matches
//   an exact-origin entry, asks for confirmation per policy, sends a
//   deterministic site-rule plan to the hidden webview (which re-checks the
//   origin), and reports field labels/status only.
// - browser_handoff: explicit human takeover request for 2FA/CAPTCHA/
//   Cloudflare/email-phone verification; re-checks the page before returning.
import { z } from "zod";
import { tool } from "../agentcore/tools.js";
import type { AgentMiddleware } from "../agentcore/middleware.js";
import { isRunUnattended } from "../approval-service.js";
import { agentBrowserService } from "../browser-service.js";
import type { BrowserCallMeta } from "../browser-tool.js";
import { assertPublicHttpUrl, safePublicFetch } from "../net-guard.js";
import { isSecretFieldName } from "./secret-fields.js";
import { vaultService, normalizeHttpsOrigin, type VaultService } from "./vault-service.js";
import { buildAutofillPlan, resolveAutofillTargets } from "./vault-autofill.js";
import { requestVaultFillConfirmation } from "./vault-confirmation.js";
import { requestHandoff } from "./handoff-service.js";
import type { VaultFillPlan, VaultFillResult, VaultItemType } from "./vault-types.js";

function redactValue(value: unknown, service: VaultService): unknown {
  if (typeof value === "string") return service.redactSecrets(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, service));
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    let changed = false;
    const next: Record<string, unknown> = { ...obj };
    if (typeof obj.content === "string" || Array.isArray(obj.content)) {
      next.content = redactValue(obj.content, service);
      changed = true;
    }
    if (typeof obj.text === "string") {
      next.text = service.redactSecrets(obj.text);
      changed = true;
    }
    return changed ? next : value;
  }
  return value;
}

/** Global tool-result redaction middleware so no tool output can leak unlocked vault credentials. */
export function createVaultRedactionMiddleware(service: VaultService = vaultService): AgentMiddleware {
  return {
    name: "vault-redaction",
    async wrapToolCall(request, next) {
      const result = await next(request);
      return redactValue(result, service) as typeof result;
    },
  };
}

export type VaultBrowserBridge = {
  currentPage: (meta?: BrowserCallMeta) => Promise<{ url: string; origin: string; secure: boolean; title?: string; reachable?: boolean }>;
  vaultFill: (plan: VaultFillPlan, meta?: BrowserCallMeta) => Promise<VaultFillResult>;
  handleChallenge: (scope: "home" | "code", meta?: BrowserCallMeta) => Promise<string | null>;
};

export type VaultToolsOptions = {
  sessionId?: string;
  scope: "home" | "code";
  service?: VaultService;
  browser?: VaultBrowserBridge;
  isUnattended?: () => boolean;
  /** Optional test hook overriding global fetch for vault_http_request. */
  fetchImpl?: typeof fetch;
  /** Optional test hook overriding assertPublicHttpUrl for vault_http_request. */
  assertUrl?: (url: string) => Promise<void>;
};

const FORBIDDEN_AUTH_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "cookie",
  "upgrade",
  "te",
  "proxy-authorization",
]);

const SENSITIVE_RESPONSE_HEADERS = new Set([
  "set-cookie",
  "authorization",
  "www-authenticate",
  "proxy-authenticate",
]);

const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;

function pickHttpAuthFields(
  entry: { type: VaultItemType; fields: Record<string, string> },
  authScheme: "bearer" | "header" | "basic",
  explicitField?: string
): { ok: true; fieldNames: string[]; secretField: string; userField?: string } | { ok: false; message: string } {
  const keys = Object.keys(entry.fields).filter((k) => typeof entry.fields[k] === "string" && entry.fields[k].length > 0);
  if (!keys.length) return { ok: false, message: "This vault entry has no non-empty fields to inject." };

  if (authScheme === "basic") {
    const secretField = explicitField
      ? (keys.includes(explicitField) ? explicitField : "")
      : (keys.find((k) => /pass/i.test(k)) || keys.find((k) => isSecretFieldName(k)) || "");
    if (!secretField) {
      return { ok: false, message: "Basic auth requires a password/secret field on this vault entry (or specify field)." };
    }
    const userField = keys.find((k) => k !== secretField && /^(user(name)?|email|login|identifier|account|id)$/i.test(k.replace(/[^a-z0-9]/gi, "")))
      || keys.find((k) => k !== secretField && /user|email|login/i.test(k));
    const fieldNames = userField ? [userField, secretField] : [secretField];
    return { ok: true, fieldNames, secretField, userField };
  }

  if (explicitField) {
    if (!keys.includes(explicitField)) {
      return { ok: false, message: `Field "${explicitField}" does not exist on this entry (or is empty).` };
    }
    return { ok: true, fieldNames: [explicitField], secretField: explicitField };
  }

  const preferred = keys.find((k) => /^(api[_-]?key|token|access[_-]?token|bearer[_-]?token|auth[_-]?token|secret|client[_-]?secret|key)$/i.test(k))
    || keys.find((k) => isSecretFieldName(k));
  if (!preferred) {
    return { ok: false, message: "No API key or secret field found on this vault entry. Specify field explicitly." };
  }
  return { ok: true, fieldNames: [preferred], secretField: preferred };
}

function scrubInjectedSecrets(text: string, injected: string[], service: VaultService): string {
  let out = text;
  for (const s of [...new Set(injected.filter((v) => v && v.length >= 4))].sort((a, b) => b.length - a.length)) {
    out = out.split(s).join("[REDACTED]");
  }
  return service.redactSecrets(out);
}

const ITEM_TYPES: VaultItemType[] = ["login", "card", "api_key", "identity"];
const HANDOFF_LABELS: Record<string, string> = {
  two_factor: "Two-factor verification",
  captcha: "CAPTCHA / human check",
  cloudflare: "Cloudflare security check",
  email_phone_verification: "Email or phone verification",
  manual: "Human verification",
};

const MATCH_REASON_MESSAGES: Record<string, string> = {
  origin_mismatch: "That vault entry is not bound to this exact origin. Ask the user to add this origin in Settings → Vault if it is intended.",
  entry_not_found: "No vault entry with that id exists.",
  origin_not_allowed: "This origin is not in the vault's global allowlist.",
  no_entry_for_origin: "No vault entry is bound to this exact HTTPS origin. Ask the user to save one in Settings → Vault.",
  ambiguous_entry: "Multiple vault entries match this origin. Retry with the specific entry_id from vault_list_entries.",
};

function safeError(service: VaultService, error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  try {
    return service.redactSecrets(raw).slice(0, 300);
  } catch {
    return raw.slice(0, 300);
  }
}

function metaForModel(meta: {
  id: string;
  type: VaultItemType;
  name: string;
  origins: string[];
  fieldNames: string[];
  favorite: boolean;
  tags: string[];
  hasNotes: boolean;
  updatedAt: string;
  lastUsedAt?: string;
}) {
  return {
    id: meta.id,
    type: meta.type,
    name: meta.name,
    origins: meta.origins,
    fieldNames: meta.fieldNames,
    favorite: meta.favorite,
    tags: meta.tags,
    hasNotes: meta.hasNotes,
    updatedAt: meta.updatedAt,
    ...(meta.lastUsedAt ? { lastUsedAt: meta.lastUsedAt } : {}),
  };
}

export function createVaultTools(opts: VaultToolsOptions) {
  const service = opts.service || vaultService;
  const browser: VaultBrowserBridge = opts.browser || {
    currentPage: (meta) => agentBrowserService.currentPage(meta),
    vaultFill: (plan, meta) => agentBrowserService.vaultFill(plan, meta),
    handleChallenge: (scope, meta) => agentBrowserService.handleChallenge(scope, meta),
  };
  const scope = opts.scope;
  const meta = (): BrowserCallMeta => ({ sessionId: opts.sessionId, scope });
  const unattendedNow = () => {
    if (opts.isUnattended) {
      try {
        return opts.isUnattended();
      } catch {
        /* fall through to approval-service state */
      }
    }
    return Boolean(opts.sessionId && isRunUnattended(opts.sessionId));
  };

  async function ensureVaultAccess(reason: string): Promise<
    | { ok: true; settings: Awaited<ReturnType<VaultService["getStatus"]>>["settings"]; unattended: boolean }
    | { ok: false; output: string }
  > {
    const unattended = unattendedNow();
    const status = await service.getStatus();
    if (status.locked) {
      if (!status.initialized) {
        return {
          ok: false,
          output: JSON.stringify({
            status: "not_initialized",
            message: "No vault is set up yet. Ask the user to create it in Settings → Vault and save the credential there.",
          }),
        };
      }
      if (unattended) {
        return {
          ok: false,
          output: JSON.stringify({
            status: "needs_human",
            reason: "vault_locked",
            message: "This run is unattended and the vault is locked. A human must unlock the vault and rerun, or approve unattended use in Settings → Vault.",
          }),
        };
      }
      const unlocked = await service.ensureUnlocked({
        sessionId: opts.sessionId,
        interactive: true,
        reason,
        timeoutMs: 120_000,
      });
      if (!unlocked.ok) {
        return {
          ok: false,
          output: JSON.stringify({
            status: unlocked.reason === "cancelled" ? "unlock_cancelled" : "locked",
            message:
              unlocked.reason === "not_initialized"
                ? "No vault is set up yet. Ask the user to create it in Settings → Vault."
                : "The vault is locked. The user must unlock it (or set a master passphrase in Settings → Vault) before the agent can continue.",
          }),
        };
      }
    }
    const latest = await service.getStatus();
    if (unattended && !latest.settings.allowUnattended) {
      return {
        ok: false,
        output: JSON.stringify({
          status: "needs_human",
          reason: "unattended_disabled",
          message: "Unattended runs are not allowed to use the vault unless the user explicitly enables 'Allow unattended vault fills' in Settings → Vault.",
        }),
      };
    }
    return { ok: true, settings: latest.settings, unattended };
  }

  const listTool = tool(
    async ({ type }: { type?: VaultItemType }) => {
      try {
        const access = await ensureVaultAccess("The agent wants to list saved vault entries (metadata only).");
        if (!access.ok) return access.output;
        const entries = service.listEntries(type);
        return JSON.stringify({
          status: "ok",
          locked: false,
          note: "Metadata only — secret values stay in the local vault and are never shown here. Use vault_fill on the matching page to fill one.",
          entries: entries.map(metaForModel),
        });
      } catch (error) {
        return JSON.stringify({ status: "error", message: safeError(service, error) });
      }
    },
    {
      name: "vault_list_entries",
      description:
        "List saved Vault entries as METADATA ONLY (id, type, name, allowed exact HTTPS origins, field names). Secret values are never returned to the model. Use this to find the entry for a site, then call vault_fill on that site's page. The user may need to unlock the vault first.",
      schema: z.strictObject({
        type: z.enum(["login", "card", "api_key", "identity"]).optional().describe("Optional filter by entry type."),
      }),
    }
  );

  const fillTool = tool(
    async (args: { entry_id?: string; intent?: string; fields?: string[] }) => {
      const callMeta = meta();
      let originForAudit = "";
      let entryForAudit: { id: string; name: string } | undefined;
      try {
        const access = await ensureVaultAccess(
          "The agent needs the vault to fill a saved credential into the current browser page."
        );
        if (!access.ok) return access.output;

        const page = await browser.currentPage(callMeta);
        if (!page || page.reachable === false || !page.url) {
          return JSON.stringify({
            status: "no_page",
            message: "No HTTPS page is open in the agent browser. Navigate to the site's login/form page first, then call vault_fill.",
          });
        }
        let origin = "";
        try {
          origin = normalizeHttpsOrigin(page.origin);
          if (!page.secure) throw new Error("insecure");
        } catch {
          void service
            .recordAuditEvent({
              action: "fill_denied",
              outcome: "denied",
              origin: page.origin ? page.origin.slice(0, 200) : undefined,
              sessionId: opts.sessionId,
              detail: "insecure_origin",
            })
            .catch(() => {});
          return JSON.stringify({
            status: "insecure_origin",
            origin: page.origin || "",
            message: "Vault autofill is allowed only on exact HTTPS origins (no http, no exceptions).",
          });
        }
        originForAudit = origin;

        const match = service.matchFillEntry({
          origin,
          entryId: args.entry_id,
          intent: args.intent,
        });
        if (match.status !== "ok") {
          void service
            .recordAuditEvent({
              action: "fill_denied",
              outcome: "denied",
              origin,
              sessionId: opts.sessionId,
              detail: match.reason,
            })
            .catch(() => {});
          return JSON.stringify({
            status: "not_found",
            reason: match.reason,
            origin,
            message: MATCH_REASON_MESSAGES[match.reason] || "No matching vault entry for this exact origin.",
            candidates: match.candidates.map(metaForModel),
          });
        }

        let entry = match.entry;
        entryForAudit = { id: entry.id, name: entry.name };
        const requested = Array.isArray(args.fields) && args.fields.length ? args.fields.slice() : null;
        if (requested) {
          const available = new Set(Object.keys(entry.fields));
          const unknown = requested.filter((name) => !available.has(name));
          if (unknown.length) {
            return JSON.stringify({
              status: "invalid_fields",
              origin,
              entry: { id: entry.id, name: entry.name, type: entry.type },
              message: "Some requested fields do not exist on this entry.",
              availableFields: Object.keys(entry.fields),
            });
          }
        }
        // Resolve field names/selectors WITHOUT materializing values while we
        // wait for the user's confirmation decision.
        let targets: ReturnType<typeof resolveAutofillTargets>;
        try {
          targets = resolveAutofillTargets(entry, origin, requested);
        } catch (error) {
          return JSON.stringify({ status: "not_found", origin, message: safeError(service, error) });
        }
        const selectedTargets = targets.steps;
        if (!selectedTargets.length) {
          return JSON.stringify({
            status: "no_fillable_fields",
            origin,
            entry: { id: entry.id, name: entry.name, type: entry.type },
            message: "This entry has no fields that the deterministic site rules can fill on this page. Do not enter secrets manually; ask the user to fill the form or update the entry.",
            availableFields: Object.keys(entry.fields),
          });
        }
        const confirmationFields = selectedTargets.map((step) => step.field);

        const decision = await requestVaultFillConfirmation({
          sessionId: opts.sessionId,
          entryId: entry.id,
          entryName: entry.name,
          entryType: entry.type,
          origin,
          fields: confirmationFields,
          requireMode: access.settings.requireConfirmation,
          unattended: access.unattended,
          allowUnattended: access.settings.allowUnattended,
        });

        if (decision === "needs_human") {
          void service
            .recordAuditEvent({
              action: "fill_denied",
              outcome: "denied",
              entryId: entry.id,
              entryName: entry.name,
              origin,
              sessionId: opts.sessionId,
              detail: "unattended_confirmation_required",
            })
            .catch(() => {});
          return JSON.stringify({
            status: "needs_human",
            reason: "unattended_confirmation_required",
            origin,
            entry: { id: entry.id, name: entry.name, type: entry.type },
            message:
              "This unattended run needs a human to confirm the vault fill. Stop and report that human confirmation is required (or the user can enable unattended vault fills in Settings → Vault).",
          });
        }
        if (decision === "deny") {
          void service
            .recordAuditEvent({
              action: "fill_denied",
              outcome: "denied",
              entryId: entry.id,
              entryName: entry.name,
              origin,
              sessionId: opts.sessionId,
              detail: "confirmation_denied",
            })
            .catch(() => {});
          return JSON.stringify({
            status: "denied",
            origin,
            entry: { id: entry.id, name: entry.name, type: entry.type },
            message: "The user denied the vault fill. Do not retry automatically; ask the user how to proceed.",
          });
        }

        // TOCTOU guard: the vault may have locked, or the entry may have been
        // edited/deleted/rebound while the confirmation prompt was open. Re-check
        // and rebuild the value-bearing plan immediately before the fill.
        const lockedDuringConfirmation = () =>
          JSON.stringify({
            status: "locked",
            reason: "vault_locked",
            origin,
            entry: { id: entry.id, name: entry.name, type: entry.type },
            message: "The vault was locked before the fill could run. Nothing was filled.",
          });
        let scopedPlan: VaultFillPlan;
        try {
          const latestStatus = await service.getStatus();
          if (latestStatus.locked) {
            void service
              .recordAuditEvent({
                action: "fill_denied",
                outcome: "denied",
                entryId: entry.id,
                entryName: entry.name,
                origin,
                sessionId: opts.sessionId,
                detail: "vault_locked_during_confirmation",
              })
              .catch(() => {});
            return lockedDuringConfirmation();
          }
          const freshMatch = service.matchFillEntry({ origin, entryId: entry.id });
          if (freshMatch.status !== "ok") {
            void service
              .recordAuditEvent({
                action: "fill_denied",
                outcome: "denied",
                entryId: entry.id,
                entryName: entry.name,
                origin,
                sessionId: opts.sessionId,
                detail: freshMatch.reason,
              })
              .catch(() => {});
            return JSON.stringify({
              status: "not_found",
              reason: freshMatch.reason,
              origin,
              entry: { id: entry.id, name: entry.name, type: entry.type },
              message:
                MATCH_REASON_MESSAGES[freshMatch.reason] ||
                "The vault entry changed or is no longer available for this origin. Nothing was filled.",
              candidates: freshMatch.candidates.map(metaForModel),
            });
          }
          entry = freshMatch.entry;
          entryForAudit = { id: entry.id, name: entry.name };
          const freshAvailable = new Set(Object.keys(entry.fields));
          let freshFields: string[] | null = null;
          if (requested) {
            freshFields = requested.filter((name) => freshAvailable.has(name));
            if (!freshFields.length) {
              return JSON.stringify({
                status: "no_fillable_fields",
                origin,
                entry: { id: entry.id, name: entry.name, type: entry.type },
                message: "The requested fields no longer exist on this entry. Nothing was filled.",
                availableFields: Object.keys(entry.fields),
              });
            }
          }
          scopedPlan = buildAutofillPlan(entry, origin, freshFields);
          if (!scopedPlan.steps.length) {
            return JSON.stringify({
              status: "no_fillable_fields",
              origin,
              entry: { id: entry.id, name: entry.name, type: entry.type },
              message: "This entry has no fields that the deterministic site rules can fill on this page. Do not enter secrets manually; ask the user to fill the form or update the entry.",
              availableFields: Object.keys(entry.fields),
            });
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/locked/i.test(message)) {
            void service
              .recordAuditEvent({
                action: "fill_denied",
                outcome: "denied",
                entryId: entry.id,
                entryName: entry.name,
                origin,
                sessionId: opts.sessionId,
                detail: "vault_locked_during_confirmation",
              })
              .catch(() => {});
            return lockedDuringConfirmation();
          }
          return JSON.stringify({
            status: "not_found",
            origin,
            entry: { id: entry.id, name: entry.name, type: entry.type },
            message: safeError(service, error),
          });
        }

        const result = await browser.vaultFill(scopedPlan, callMeta);
        if (!result.ok) {
          const blocked = result.code === "origin_mismatch" || result.code === "insecure_origin";
          void service
            .recordAuditEvent({
              action: "fill_denied",
              outcome: "denied",
              entryId: entry.id,
              entryName: entry.name,
              origin,
              sessionId: opts.sessionId,
              detail: result.code || "fill_failed",
            })
            .catch(() => {});
          return JSON.stringify({
            status: blocked ? "blocked" : "fill_failed",
            code: result.code || "fill_failed",
            origin,
            entry: { id: entry.id, name: entry.name, type: entry.type },
            filled: result.filled,
            message: blocked
              ? "Autofill was blocked because the page origin changed or is not HTTPS. Nothing was filled."
              : "Autofill did not complete. Check the current page and try again; never type secrets manually.",
          });
        }

        await service
          .recordFillUsed(entry.id, {
            action: "fill",
            outcome: "ok",
            entryId: entry.id,
            entryName: entry.name,
            origin,
            sessionId: opts.sessionId,
            detail: `fields: ${result.filled.filter((f) => f.filled).map((f) => f.field).join(", ") || "none"}`,
          })
          .catch(() => {});

        let verification: string | null = null;
        try {
          verification = await browser.handleChallenge(scope, callMeta);
        } catch {
          verification = null;
        }

        return JSON.stringify({
          status: "filled",
          origin,
          entry: { id: entry.id, name: entry.name, type: entry.type },
          filled: result.filled,
          submitted: false,
          message:
            "Vault filled the matching fields without exposing values to the model. The form was NOT submitted — review and click/submit yourself if appropriate.",
          ...(verification
            ? {
                verification,
                needs_human: verification.startsWith("needs_human"),
              }
            : {}),
        });
      } catch (error) {
        if (originForAudit) {
          void service
            .recordAuditEvent({
              action: "fill_denied",
              outcome: "failed",
              entryId: entryForAudit?.id,
              entryName: entryForAudit?.name,
              origin: originForAudit,
              sessionId: opts.sessionId,
              detail: "exception",
            })
            .catch(() => {});
        }
        return JSON.stringify({ status: "error", message: safeError(service, error) });
      }
    },
    {
      name: "vault_fill",
      description:
        "Fill saved credentials/card/identity fields into the CURRENT HTTPS browser page from the secure Vault. Inputs are strictly entry_id/intent/optional fields (field names) — never values, selectors, URLs or scripts. The vault matches an exact-origin entry, asks the user to confirm per policy, fills deterministically inside the hidden browser, and returns only field labels/status (never secret values). It does NOT submit. If a 2FA/CAPTCHA/Cloudflare/email-phone check appears, the user is asked to take over; unattended runs return status needs_human.",
      schema: z.strictObject({
        entry_id: z.string().min(1).max(200).optional().describe("Entry id from vault_list_entries. Omit to match by exact origin/intent."),
        intent: z.string().min(1).max(200).optional().describe("Short hint (e.g. 'github work login') to choose among multiple entries for the current origin."),
        fields: z
          .array(z.string().min(1).max(64))
          .max(50)
          .optional()
          .describe("Optional subset of field NAMES to fill (e.g. ['password']). Values are never accepted."),
      }),
    }
  );

  const handoffTool = tool(
    async (args: { reason?: "two_factor" | "captcha" | "cloudflare" | "email_phone_verification" | "manual"; detail?: string }) => {
      try {
        const unattended = unattendedNow();
        const callMeta = meta();
        // First probe the actual page with the deterministic detector (and
        // perform the standard re-check/handoff lifecycle when it matches).
        if (!args.reason || args.reason !== "manual") {
          const gate = await browser.handleChallenge(scope, callMeta);
          if (gate) {
            const status = gate.startsWith("needs_human")
              ? "needs_human"
              : /cancelled/i.test(gate)
                ? "cancelled"
                : /still appears/i.test(gate)
                  ? "still_blocked"
                  : "completed";
            return JSON.stringify({ status, message: gate });
          }
        }
        const kind = args.reason || "manual";
        const page = await browser.currentPage(callMeta).catch(() => null);
        let origin: string | undefined;
        try {
          origin = page?.origin && /^https:\/\//i.test(page.origin) ? page.origin : undefined;
        } catch { /* ignore */ }
        void service
          .recordAuditEvent({
            action: "handoff",
            outcome: unattended ? "denied" : "info",
            origin,
            sessionId: opts.sessionId,
            detail: `${kind}${unattended ? " (unattended)" : ""}`,
          })
          .catch(() => {});
        const result = await requestHandoff({
          sessionId: opts.sessionId,
          scope,
          kind,
          label: HANDOFF_LABELS[kind] || HANDOFF_LABELS.manual,
          detail: args.detail || (kind === "manual" ? "The agent requested human takeover for verification." : undefined),
          origin,
          url: page?.url,
          unattended,
        });
        return JSON.stringify({
          status: result.status,
          kind,
          origin,
          message: result.message,
        });
      } catch (error) {
        return JSON.stringify({ status: "error", message: safeError(service, error) });
      }
    },
    {
      name: "browser_handoff",
      description:
        "Hand control of the agent browser to the user for a verification challenge (2FA/OTP, CAPTCHA, Cloudflare, email/phone verification, or a manual check), then wait and continue after the human clicks Done. Probes the page automatically and re-checks the challenge when Done is clicked. In unattended runs it returns status needs_human immediately instead of waiting.",
      schema: z.strictObject({
        reason: z
          .enum(["two_factor", "captcha", "cloudflare", "email_phone_verification", "manual"])
          .optional()
          .describe("Optional reason hint; the page is still probed with deterministic detectors."),
        detail: z.string().max(300).optional().describe("Short human-readable instruction for the user."),
      }),
    }
  );

  const httpRequestTool = tool(
    async (args: {
      entry_id?: string;
      intent?: string;
      url: string;
      method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";
      auth_scheme?: "bearer" | "header" | "basic";
      field?: string;
      header_name?: string;
      headers?: Record<string, string>;
      body?: string;
    }) => {
      const method = args.method || "GET";
      const authScheme = args.auth_scheme || "bearer";
      let originForAudit = "";
      let entryForAudit: { id: string; name: string } | undefined;
      try {
        // 1. Validate URL: strict HTTPS, no userinfo, exact normalized origin, SSRF guard.
        let parsed: URL;
        try {
          parsed = new URL(args.url);
        } catch {
          return JSON.stringify({ status: "invalid_url", message: "Invalid URL." });
        }
        if (parsed.protocol !== "https:") {
          return JSON.stringify({ status: "insecure_origin", message: "vault_http_request allows HTTPS URLs only." });
        }
        if (parsed.username || parsed.password) {
          return JSON.stringify({ status: "invalid_url", message: "URL must not contain embedded credentials." });
        }
        let origin: string;
        try {
          origin = normalizeHttpsOrigin(parsed.origin);
        } catch (error) {
          return JSON.stringify({ status: "insecure_origin", message: safeError(service, error) });
        }
        originForAudit = origin;

        // Validate header_name and extra headers BEFORE unlocking or hitting the vault.
        let targetHeaderName = "authorization";
        if (authScheme === "header") {
          const hn = String(args.header_name || "").trim();
          if (!hn || !HEADER_NAME_RE.test(hn)) {
            return JSON.stringify({
              status: "invalid_header",
              message: "auth_scheme 'header' requires a valid header_name (letters, digits, hyphens, max 64 chars).",
            });
          }
          if (FORBIDDEN_AUTH_HEADERS.has(hn.toLowerCase())) {
            return JSON.stringify({
              status: "invalid_header",
              message: `Header "${hn}" is forbidden for vault credential injection.`,
            });
          }
          targetHeaderName = hn;
        }
        const safeExtraHeaders: Record<string, string> = {};
        if (args.headers) {
          for (const [k, v] of Object.entries(args.headers)) {
            const lk = k.trim().toLowerCase();
            if (!lk || !HEADER_NAME_RE.test(k.trim())) {
              return JSON.stringify({ status: "invalid_header", message: `Invalid header name "${k}".` });
            }
            if (lk === "authorization" || FORBIDDEN_AUTH_HEADERS.has(lk) || lk === targetHeaderName.toLowerCase()) {
              return JSON.stringify({
                status: "invalid_header",
                message: `Do not supply "${k}" in headers — auth/restricted headers are managed or forbidden by the Vault.`,
              });
            }
            safeExtraHeaders[k.trim()] = String(v);
          }
        }

        const assertUrl = opts.assertUrl || assertPublicHttpUrl;
        try {
          await assertUrl(parsed.toString());
        } catch (error) {
          return JSON.stringify({ status: "blocked_url", origin, message: safeError(service, error) });
        }

        // 2. Ensure vault access.
        const access = await ensureVaultAccess(
          `The agent wants to send an authenticated ${method} request to ${origin} using a saved Vault credential.`
        );
        if (!access.ok) return access.output;

        // 3. Exact-origin entry match.
        const match = service.matchFillEntry({
          origin,
          entryId: args.entry_id,
          intent: args.intent,
        });
        if (match.status !== "ok") {
          void service
            .recordAuditEvent({
              action: "fill_denied",
              outcome: "denied",
              origin,
              sessionId: opts.sessionId,
              detail: `http_${match.reason}`,
            })
            .catch(() => {});
          const extraMsg =
            match.reason === "origin_mismatch" || match.reason === "no_entry_for_origin"
              ? " Bind this exact HTTPS API origin on the entry in Settings → Vault first."
              : "";
          return JSON.stringify({
            status: "not_found",
            reason: match.reason,
            origin,
            message: `${MATCH_REASON_MESSAGES[match.reason] || "No matching vault entry for this exact origin."}${extraMsg}`,
            candidates: match.candidates.map(metaForModel),
          });
        }

        let entry = match.entry;
        entryForAudit = { id: entry.id, name: entry.name };

        // 4. Resolve auth field names (metadata-only) and request confirmation.
        const picked = pickHttpAuthFields(entry, authScheme, args.field);
        if (!picked.ok) {
          return JSON.stringify({
            status: "no_auth_field",
            origin,
            entry: { id: entry.id, name: entry.name, type: entry.type },
            availableFields: Object.keys(entry.fields),
            message: picked.message,
          });
        }

        const decision = await requestVaultFillConfirmation({
          sessionId: opts.sessionId,
          entryId: entry.id,
          entryName: entry.name,
          entryType: entry.type,
          origin,
          fields: picked.fieldNames,
          requireMode: access.settings.requireConfirmation,
          unattended: access.unattended,
          allowUnattended: access.settings.allowUnattended,
        });

        if (decision === "needs_human") {
          void service
            .recordAuditEvent({
              action: "fill_denied",
              outcome: "denied",
              entryId: entry.id,
              entryName: entry.name,
              origin,
              sessionId: opts.sessionId,
              detail: "http_unattended_confirmation_required",
            })
            .catch(() => {});
          return JSON.stringify({
            status: "needs_human",
            reason: "unattended_confirmation_required",
            origin,
            entry: { id: entry.id, name: entry.name, type: entry.type },
            message: "This unattended run needs human confirmation before sending a vault-authenticated HTTP request.",
          });
        }
        if (decision === "deny") {
          void service
            .recordAuditEvent({
              action: "fill_denied",
              outcome: "denied",
              entryId: entry.id,
              entryName: entry.name,
              origin,
              sessionId: opts.sessionId,
              detail: "http_confirmation_denied",
            })
            .catch(() => {});
          return JSON.stringify({
            status: "denied",
            origin,
            entry: { id: entry.id, name: entry.name, type: entry.type },
            message: "The user denied the vault-authenticated HTTP request. Do not retry automatically.",
          });
        }

        // 5. TOCTOU guard: re-verify vault unlocked & entry still bound to exact origin.
        const latestStatus = await service.getStatus();
        if (latestStatus.locked) {
          return JSON.stringify({
            status: "locked",
            reason: "vault_locked",
            origin,
            entry: { id: entry.id, name: entry.name, type: entry.type },
            message: "The vault was locked before the request could be sent.",
          });
        }
        const freshMatch = service.matchFillEntry({ origin, entryId: entry.id });
        if (freshMatch.status !== "ok") {
          return JSON.stringify({
            status: "not_found",
            reason: freshMatch.reason,
            origin,
            entry: { id: entry.id, name: entry.name, type: entry.type },
            message: MATCH_REASON_MESSAGES[freshMatch.reason] || "The vault entry changed or is no longer bound to this origin.",
          });
        }
        entry = freshMatch.entry;
        entryForAudit = { id: entry.id, name: entry.name };
        const freshPicked = pickHttpAuthFields(entry, authScheme, args.field);
        if (!freshPicked.ok) {
          return JSON.stringify({
            status: "no_auth_field",
            origin,
            entry: { id: entry.id, name: entry.name, type: entry.type },
            message: freshPicked.message,
          });
        }

        // 6. Inject credentials in main process only.
        const reqHeaders = new Headers(safeExtraHeaders);
        const injectedSecrets: string[] = [];
        const secretVal = entry.fields[freshPicked.secretField] || "";
        injectedSecrets.push(secretVal);
        if (authScheme === "bearer") {
          const headerVal = `Bearer ${secretVal}`;
          reqHeaders.set("Authorization", headerVal);
          injectedSecrets.push(headerVal);
        } else if (authScheme === "header") {
          reqHeaders.set(targetHeaderName, secretVal);
        } else {
          const userVal = freshPicked.userField ? (entry.fields[freshPicked.userField] || "") : "";
          if (userVal) injectedSecrets.push(userVal);
          const encoded = Buffer.from(`${userVal}:${secretVal}`, "utf8").toString("base64");
          const headerVal = `Basic ${encoded}`;
          reqHeaders.set("Authorization", headerVal);
          injectedSecrets.push(encoded, headerVal);
        }

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 15_000);
        let response: Response;
        let rawBody = "";
        try {
          const reqBody = method !== "GET" && method !== "HEAD" ? args.body : undefined;
          response = opts.fetchImpl
            ? await opts.fetchImpl(parsed.toString(), {
                method,
                headers: reqHeaders,
                body: reqBody,
                redirect: "manual",
                signal: controller.signal,
              })
            : await safePublicFetch(parsed.toString(), {
                method,
                headers: Object.fromEntries(reqHeaders.entries()),
                body: reqBody,
                timeoutMs: 15_000,
                followRedirects: false,
                signal: controller.signal,
              });
          if (method !== "HEAD") {
            rawBody = (await response.text()).slice(0, 200_000);
          }
        } finally {
          clearTimeout(timeoutId);
        }

        // 7. Record audit event (metadata only).
        await service
          .recordFillUsed(entry.id, {
            action: "fill",
            outcome: "ok",
            entryId: entry.id,
            entryName: entry.name,
            origin,
            sessionId: opts.sessionId,
            detail: `http ${method} (${authScheme})`,
          })
          .catch(() => {});

        // 8. Strip sensitive response headers and scrub both injected secrets & all vault fields.
        const outHeaders: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          if (SENSITIVE_RESPONSE_HEADERS.has(key.toLowerCase())) return;
          outHeaders[key] = scrubInjectedSecrets(value, injectedSecrets, service);
        });
        const safeBody = scrubInjectedSecrets(rawBody.slice(0, 8000), injectedSecrets, service);
        const redirected = response.status >= 300 && response.status < 400;

        return JSON.stringify({
          status: "ok",
          httpStatus: response.status,
          statusText: response.statusText,
          origin,
          redirected,
          headers: outHeaders,
          body: safeBody,
        });
      } catch (error) {
        if (originForAudit) {
          void service
            .recordAuditEvent({
              action: "fill_denied",
              outcome: "failed",
              entryId: entryForAudit?.id,
              entryName: entryForAudit?.name,
              origin: originForAudit,
              sessionId: opts.sessionId,
              detail: "http_exception",
            })
            .catch(() => {});
        }
        return JSON.stringify({ status: "error", message: safeError(service, error) });
      }
    },
    {
      name: "vault_http_request",
      description:
        "Send an authenticated HTTPS API request injecting a Vault credential (Bearer token, custom header, or Basic auth) solely in the main process so secret values are never seen by the model. The entry must be bound to the exact HTTPS origin of the request URL. Requires user confirmation per policy, disables redirects, strips sensitive response headers, and redacts all Vault values from the response.",
      schema: z.strictObject({
        entry_id: z.string().min(1).max(200).optional().describe("Entry id from vault_list_entries. Omit to match by exact origin/intent."),
        intent: z.string().min(1).max(200).optional().describe("Short hint to choose among multiple entries bound to the origin."),
        url: z.string().min(8).max(2048).describe("Target HTTPS URL. Its exact origin must match the Vault entry's origins."),
        method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]).default("GET").describe("HTTP method."),
        auth_scheme: z.enum(["bearer", "header", "basic"]).default("bearer").describe("How to inject the credential: bearer, custom header, or basic."),
        field: z.string().min(1).max(64).optional().describe("Optional field NAME to inject (never a value)."),
        header_name: z.string().min(1).max(64).optional().describe("Required when auth_scheme is 'header' (e.g. 'X-API-Key')."),
        headers: z.record(z.string(), z.string()).optional().describe("Optional non-secret request headers (Authorization/Cookie rejected)."),
        body: z.string().max(65_536).optional().describe("Optional request body for POST/PUT/PATCH/DELETE."),
      }),
    }
  );

  return [listTool, fillTool, handoffTool, httpRequestTool];
}
