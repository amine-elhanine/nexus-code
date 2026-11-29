import { useEffect, useState } from "react";

export type SandboxedVisualSource = {
  src?: string;
  srcDoc?: string;
};

/**
 * Serves untrusted/LLM-generated HTML documents through the isolated
 * `nexus-visual://sandbox/<uuid>.html` protocol when running inside Electron,
 * falling back to `srcDoc` outside Electron (or if registration fails). Using
 * `nexus-visual://` gives the sandboxed iframe its own response CSP
 * (`script-src 'unsafe-inline'`) instead of inheriting `index.html`'s
 * `script-src 'self' file:`, which would otherwise silently block interactive
 * scripts inside `<iframe srcdoc>`.
 */
export function useSandboxedVisualUrl(html: string | undefined): SandboxedVisualSource {
  const canRegister =
    typeof window !== "undefined" && typeof window.nexus?.registerVisualDocument === "function";

  const [registered, setRegistered] = useState<{ html: string; url: string } | null>(null);
  const [failedHtml, setFailedHtml] = useState<string | null>(null);

  useEffect(() => {
    if (!html || !canRegister) {
      setRegistered(null);
      setFailedHtml(null);
      return;
    }

    let cancelled = false;
    let activeId: string | null = null;
    const api = window.nexus;

    void api
      .registerVisualDocument?.(html)
      .then((res) => {
        if (cancelled) {
          if (res?.id) void api.unregisterVisualDocument?.(res.id).catch(() => {});
          return;
        }
        if (res?.url) {
          activeId = res.id || null;
          setRegistered({ html, url: res.url });
          setFailedHtml(null);
        } else {
          setFailedHtml(html);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setRegistered(null);
          setFailedHtml(html);
        }
      });

    return () => {
      cancelled = true;
      if (activeId) {
        void api.unregisterVisualDocument?.(activeId).catch(() => {});
      }
    };
  }, [html, canRegister]);

  if (!html) return {};
  if (!canRegister || failedHtml === html) return { srcDoc: html };
  if (registered && registered.html === html) return { src: registered.url };
  return {};
}
