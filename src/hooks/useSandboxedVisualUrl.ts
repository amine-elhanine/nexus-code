import { useEffect, useState } from "react";

export type SandboxedVisualSource = {
  src?: string;
  srcDoc?: string;
};

export type VisualPreviewTarget = {
  scope: "code" | "home";
  filePath: string;
};

/**
 * Serves untrusted/LLM-generated HTML documents through the isolated
 * `nexus-visual://` protocol when running inside Electron, falling back to
 * `srcDoc` outside Electron (or if registration fails).
 *
 * When `previewTarget` is provided, the document is mounted at
 * `nexus-visual://preview/<uuid>/<relPath>` so relative `<link>`, `<script>`,
 * image, and font assets resolve against the scoped workspace/Home root.
 */
export function useSandboxedVisualUrl(
  html: string | undefined,
  previewTarget?: VisualPreviewTarget
): SandboxedVisualSource {
  const previewScope = previewTarget?.scope;
  const previewPath = previewTarget?.filePath;
  const wantsPreview = Boolean(previewScope && previewPath);

  const canRegisterPreview =
    typeof window !== "undefined" && typeof window.nexus?.registerVisualPreview === "function";
  const canRegisterDoc =
    typeof window !== "undefined" && typeof window.nexus?.registerVisualDocument === "function";
  const canRegister = wantsPreview ? canRegisterPreview : canRegisterDoc;

  const [registered, setRegistered] = useState<{
    html: string;
    scope?: string;
    filePath?: string;
    url: string;
  } | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);

  const requestKey = `${previewScope ?? ""}|${previewPath ?? ""}|${html ?? ""}`;

  useEffect(() => {
    if (!html || !canRegister) {
      setRegistered(null);
      setFailedKey(null);
      return;
    }

    let cancelled = false;
    let activeId: string | null = null;
    const api = window.nexus;

    const registerPromise =
      wantsPreview && previewScope && previewPath
        ? api.registerVisualPreview?.({ scope: previewScope, filePath: previewPath, html })
        : api.registerVisualDocument?.(html);

    void registerPromise
      ?.then((res) => {
        if (cancelled) {
          if (res?.id) void api.unregisterVisualDocument?.(res.id).catch(() => {});
          return;
        }
        if (res?.url) {
          activeId = res.id || null;
          setRegistered({ html, scope: previewScope, filePath: previewPath, url: res.url });
          setFailedKey(null);
        } else {
          setFailedKey(requestKey);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setRegistered(null);
          setFailedKey(requestKey);
        }
      });

    return () => {
      cancelled = true;
      if (activeId) {
        void api.unregisterVisualDocument?.(activeId).catch(() => {});
      }
    };
  }, [html, canRegister, wantsPreview, previewScope, previewPath, requestKey]);

  if (!html) return {};
  if (!canRegister || failedKey === requestKey) return { srcDoc: html };
  if (
    registered &&
    registered.html === html &&
    registered.scope === previewScope &&
    registered.filePath === previewPath
  ) {
    return { src: registered.url };
  }
  return {};
}
