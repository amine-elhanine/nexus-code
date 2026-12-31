// Deterministic autofill plan + page script.
//
// The plan is built ONLY in main from the vault entry + hard-coded site rules.
// The page script (shared with the renderer host) re-validates protocol/origin
// before touching any field and returns field names/status only — never the
// filled values.
import type { AutofillStep, VaultFillPlan, VaultFillResult } from "./vault-types.js";
import { isSecretFieldName, normalizeHttpsOrigin } from "./vault-service.js";
import { fieldRoleFor, selectorsForRole, type FieldRole } from "./site-rules.js";
import { buildFillScript } from "./vault-autofill-script.js";

export type AutofillTarget = { field: string; selectors: string[]; secret: boolean };

/**
 * Resolve which field names/selectors would be filled WITHOUT reading values.
 * Used for confirmation prompts and metadata-only validation so plaintext
 * values are not materialized while waiting for user approval.
 */
export function resolveAutofillTargets(
  entry: { type: "login" | "card" | "api_key" | "identity"; origins: string[]; fields: Record<string, string> },
  origin: string,
  fields?: string[] | null
): { origin: string; steps: AutofillTarget[] } {
  const exactOrigin = normalizeHttpsOrigin(origin);
  const bound = entry.origins.map((value) => normalizeHttpsOrigin(value));
  if (!bound.includes(exactOrigin)) throw new Error("Vault entry is not bound to this exact origin.");
  const wanted = Array.isArray(fields) && fields.length ? new Set(fields) : null;
  const steps: AutofillTarget[] = [];
  const usedRoles = new Set<FieldRole>();
  for (const [field, value] of Object.entries(entry.fields)) {
    if (!value) continue;
    if (wanted && !wanted.has(field)) continue;
    const role = fieldRoleFor(entry.type, field);
    if (!role || usedRoles.has(role)) continue;
    usedRoles.add(role);
    const selectors = selectorsForRole(exactOrigin, role);
    if (!selectors.length) continue;
    steps.push({ field, selectors, secret: isSecretFieldName(field) });
  }
  return { origin: exactOrigin, steps };
}

export function buildAutofillPlan(
  entry: { type: "login" | "card" | "api_key" | "identity"; origins: string[]; fields: Record<string, string> },
  origin: string,
  fields?: string[] | null
): VaultFillPlan {
  const targets = resolveAutofillTargets(entry, origin, fields);
  const steps: AutofillStep[] = targets.steps.map((step) => ({
    ...step,
    value: entry.fields[step.field] ?? "",
  }));
  return { origin: targets.origin, steps };
}

/** Build the isolated page script that performs the deterministic fill. */
export function buildVaultFillScript(plan: VaultFillPlan): string {
  return buildFillScript(plan);
}

/** Validate/normalize the renderer reply before main uses it. */
export function parseVaultFillReply(raw: unknown): VaultFillResult {
  if (!raw || typeof raw !== "object") {
    return { ok: false, code: "script_error", filled: [], error: "Autofill returned no result." };
  }
  const value = raw as Record<string, unknown>;
  const filled: VaultFillResult["filled"] = [];
  if (Array.isArray(value.filled)) {
    for (const entry of value.filled.slice(0, 100)) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Record<string, unknown>;
      const field = String(item.field || "").slice(0, 64);
      if (!field) continue;
      filled.push({
        field,
        filled: item.filled === true,
        ...(typeof item.reason === "string" ? { reason: item.reason.slice(0, 80) } : {}),
      });
    }
  }
  const code = value.code === "origin_mismatch" || value.code === "insecure_origin" || value.code === "no_page" || value.code === "script_error"
    ? value.code
    : undefined;
  return {
    ok: value.ok === true,
    ...(code ? { code } : {}),
    ...(typeof value.origin === "string" ? { origin: value.origin } : {}),
    ...(typeof value.url === "string" ? { url: value.url } : {}),
    filled,
    ...(typeof value.error === "string" ? { error: value.error.slice(0, 200) } : {}),
  };
}
