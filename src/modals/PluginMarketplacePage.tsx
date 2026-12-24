import React, { useEffect } from "react";
import { ChevronLeft, X } from "lucide-react";
import { PluginMarketplace } from "../components/settings/PluginMarketplace.js";

/**
 * Full-page Plugin Marketplace view, opened from the app sidebar footer
 * (next to Scheduled and Channels) — previously buried as a Settings section.
 * Reuses the full-page shell classes from Settings so the window chrome,
 * drag strip, and light/dark theme treatment stay consistent.
 */
export function PluginMarketplacePage({
  hasProject,
  activeMode,
  onClose,
  onOpenAppPanel,
  onUseAppWithAgent,
}: {
  hasProject: boolean;
  activeMode: "home" | "code" | "notebook";
  onClose: () => void;
  onOpenAppPanel?: (appId: string, modes?: string[]) => void;
  onUseAppWithAgent?: (appId: string, appName: string, modes?: string[]) => void;
}) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Let nested dialogs (plugin details, registry settings, confirm) close first.
      if (document.querySelector(".modal-layer")) return;
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div className="settings-page marketplace-page" role="dialog" aria-modal="true" aria-label="Plugin Marketplace">
      <div className="modal-card settings-modal-card settings-page-card">
        <div className="modal-card-head settings-page-head">
          <div className="settings-page-head-left">
            <button type="button" className="settings-page-back" onClick={onClose} title="Back to app (Esc)">
              <ChevronLeft size={16} />
            </button>
            <div>
              <span className="view-kicker">NEXUS</span>
              <h2>Plugin Marketplace</h2>
              <p>Discover extensions and connect desktop apps — Word, Excel, PowerPoint, Obsidian, VS Code, and more — for Home, Code, and Notebook.</p>
            </div>
          </div>
          <div className="settings-page-head-actions">
            <button type="button" className="icon-plain" onClick={onClose} title="Close marketplace (Esc)">
              <X size={16} />
            </button>
          </div>
        </div>
        <div className="marketplace-page-body">
          <PluginMarketplace
            hasProject={hasProject}
            activeMode={activeMode}
            onOpenAppPanel={onOpenAppPanel}
            onUseAppWithAgent={onUseAppWithAgent}
          />
        </div>
      </div>
    </div>
  );
}
