import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export type SidebarMenuItem =
  | { type: "separator"; id: string }
  | {
      type?: "item";
      id: string;
      label: string;
      icon?: React.ReactNode;
      shortcut?: string;
      danger?: boolean;
      disabled?: boolean;
      onSelect: () => void;
    };

export interface SidebarContextMenuProps {
  anchorRect: DOMRect;
  items: SidebarMenuItem[];
  onClose: () => void;
}

export const SidebarContextMenu: React.FC<SidebarContextMenuProps> = ({
  anchorRect,
  items,
  onClose,
}) => {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>(() => ({
    left: Math.min(anchorRect.right + 6, Math.max(8, window.innerWidth - 230)),
    top: Math.max(8, Math.min(anchorRect.top, window.innerHeight - 260)),
  }));

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    let left = anchorRect.right + 6;
    if (left + rect.width > window.innerWidth - pad) {
      left = Math.max(pad, Math.min(anchorRect.left, window.innerWidth - rect.width - pad));
    }
    let top = anchorRect.top;
    if (top + rect.height > window.innerHeight - pad) {
      top = Math.max(pad, window.innerHeight - rect.height - pad);
    }
    setPos({ left: Math.round(left), top: Math.round(top) });
  }, [anchorRect, items.length]);

  useEffect(() => {
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (menuRef.current?.contains(target)) return;
      if (target?.closest(".sidebar-row-menu-btn")) return;
      onClose();
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    const handleResize = () => onClose();

    window.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("resize", handleResize);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("resize", handleResize);
    };
  }, [onClose]);

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={menuRef}
      className="sidebar-context-menu"
      role="menu"
      style={{
        position: "fixed",
        left: `${pos.left}px`,
        top: `${pos.top}px`,
        zIndex: 99999,
      }}
      onClick={(e) => e.stopPropagation()}
    >
      {items.map((item) => {
        if (item.type === "separator") {
          return <div key={item.id} className="sidebar-context-menu-sep" role="separator" />;
        }
        return (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            className={`sidebar-context-menu-item ${item.danger ? "danger" : ""}`}
            disabled={item.disabled}
            onClick={() => {
              if (item.disabled) return;
              item.onSelect();
              onClose();
            }}
          >
            {item.icon && <span className="sidebar-context-menu-icon">{item.icon}</span>}
            <span className="sidebar-context-menu-label">{item.label}</span>
            {item.shortcut && <span className="sidebar-context-menu-shortcut">{item.shortcut}</span>}
          </button>
        );
      })}
    </div>,
    document.body
  );
};
