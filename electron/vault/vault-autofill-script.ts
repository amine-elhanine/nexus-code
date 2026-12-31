// Pure, zero-Node-dependency autofill plan validation + page script.
//
// Shared by the main-process autofill builder (electron/vault/vault-autofill.ts)
// and the renderer webview host (src/components/browser/AgentBrowserHost.tsx)
// so both sides run the exact same origin check and deterministic fill logic.
// No model output defines its logic: the main process supplies a site-rule
// plan, and the script re-checks the exact HTTPS origin before touching fields.
// It NEVER returns values, only field labels/status; errors are generic.
import type { AutofillStep, VaultFillPlan } from "./vault-types.js";

/** Strict exact-origin check matching normalizeHttpsOrigin(). */
export function isExactHttpsOrigin(raw: string): boolean {
  if (typeof raw !== "string") return false;
  if (!raw || raw !== raw.trim()) return false;
  if (!/^https:\/\//i.test(raw)) return false;
  if (/\*/.test(raw) || /\s/.test(raw)) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.hostname.endsWith(".")) return false;
  return parsed.origin === raw.toLowerCase();
}

export function validFillPlan(raw: unknown): VaultFillPlan | null {
  if (!raw || typeof raw !== "object") return null;
  const plan = raw as Partial<VaultFillPlan>;
  if (typeof plan.origin !== "string" || !isExactHttpsOrigin(plan.origin)) return null;
  if (!Array.isArray(plan.steps) || plan.steps.length === 0 || plan.steps.length > 100) return null;
  const steps: AutofillStep[] = [];
  for (const rawStep of plan.steps) {
    if (!rawStep || typeof rawStep !== "object") return null;
    const step = rawStep as Partial<AutofillStep>;
    if (typeof step.field !== "string" || !step.field || step.field.length > 64) return null;
    if (typeof step.value !== "string" || step.value.length > 16_384) return null;
    if (!Array.isArray(step.selectors) || step.selectors.length === 0 || step.selectors.length > 30) return null;
    const selectors = step.selectors.filter((s): s is string => typeof s === "string" && s.length > 0 && s.length <= 300);
    if (!selectors.length) return null;
    steps.push({ field: step.field, selectors, value: step.value, secret: step.secret === true });
  }
  return { origin: plan.origin, steps };
}

export function buildFillScript(plan: VaultFillPlan): string {
  const serialized = JSON.stringify(plan).replace(/</g, "\\u003c");
  return `(function(plan){
  function result(ok, code, filled, error) {
    var origin = '';
    var url = '';
    try { origin = String(location.origin || ''); url = String(location.href || ''); } catch (e) {}
    var out = { ok: ok, origin: origin, url: url, filled: filled || [] };
    if (code) out.code = code;
    if (error) out.error = error;
    return out;
  }
  try {
    var protocol = '';
    var currentOrigin = '';
    try { protocol = String(location.protocol || ''); currentOrigin = String(location.origin || ''); } catch (e) {}
    if (protocol !== 'https:') return result(false, 'insecure_origin', [], 'Autofill requires an HTTPS page.');
    if (currentOrigin !== plan.origin) return result(false, 'origin_mismatch', [], 'The page origin no longer matches this vault entry.');
    function visible(el) {
      if (!el || el.disabled || el.readOnly) return false;
      try {
        var r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        var st = getComputedStyle(el);
        if (!st || st.visibility === 'hidden' || st.display === 'none' || parseFloat(st.opacity || '1') === 0) return false;
      } catch (e) { return false; }
      return true;
    }
    function find(selectors) {
      for (var i = 0; i < selectors.length; i++) {
        var list = null;
        try { list = document.querySelectorAll(selectors[i]); } catch (e) { list = null; }
        if (!list) continue;
        for (var j = 0; j < list.length; j++) {
          if (visible(list[j])) return list[j];
        }
      }
      return null;
    }
    function setNativeValue(el, value) {
      var tag = String(el.tagName || '').toUpperCase();
      if (tag === 'SELECT') {
        var opts = el.options || [];
        function selectAt(index) {
          el.selectedIndex = index;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        }
        for (var i = 0; i < opts.length; i++) {
          if (opts[i].value === value || opts[i].text === value) return selectAt(i);
        }
        var trimmed = String(value || '').trim();
        function numEq(a, b) {
          var sa = String(a || '').trim();
          var sb = String(b || '').trim();
          return /^\\d+$/.test(sa) && /^\\d+$/.test(sb) && parseInt(sa, 10) === parseInt(sb, 10);
        }
        if (/^\\d{1,2}$/.test(trimmed)) {
          var padded = ('0' + trimmed).slice(-2);
          for (var mi = 0; mi < opts.length; mi++) {
            var mv = String(opts[mi].value || '').trim();
            var mt = String(opts[mi].text || '').trim();
            if (mv === padded || mt === padded || numEq(mv, trimmed) || numEq(mt, trimmed)) return selectAt(mi);
          }
        }
        if (/^\\d{2}$/.test(trimmed) || /^\\d{4}$/.test(trimmed)) {
          var full = trimmed.length === 2 ? '20' + trimmed : trimmed;
          var shortForm = trimmed.length === 4 ? trimmed.slice(-2) : trimmed;
          for (var yi = 0; yi < opts.length; yi++) {
            var yv = String(opts[yi].value || '').trim();
            var yt = String(opts[yi].text || '').trim();
            if (yv === full || yt === full || yv === shortForm || yt === shortForm) return selectAt(yi);
          }
        }
        return false;
      }
      var proto = tag === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      var desc = Object.getOwnPropertyDescriptor(proto, 'value');
      try { el.focus(); } catch (e) {}
      if (desc && desc.set) desc.set.call(el, value); else el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
    var filled = [];
    for (var s = 0; s < plan.steps.length; s++) {
      var step = plan.steps[s];
      var el = null;
      try { el = find(step.selectors); } catch (e) { el = null; }
      if (!el) { filled.push({ field: step.field, filled: false, reason: 'field_not_found' }); continue; }
      var ok = false;
      try { ok = setNativeValue(el, step.value); } catch (e) { ok = false; }
      if (!ok) { filled.push({ field: step.field, filled: false, reason: 'fill_failed' }); continue; }
      try {
        el.setAttribute('data-nexus-secret', '1');
        el.setAttribute('data-nexus-vault-filled', '1');
      } catch (e) {}
      filled.push({ field: step.field, filled: true });
    }
    return result(true, undefined, filled);
  } catch (e) {
    return result(false, 'script_error', [], 'Autofill script failed.');
  }
})(${serialized})`;
}
