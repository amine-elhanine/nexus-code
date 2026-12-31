import React from "react";
import { FileSpreadsheet, FileText, NotebookPen, PenTool, Presentation } from "lucide-react";

export function AppPluginIcon({ appId, size = 14 }: { appId: string; size?: number }) {
  switch (appId) {
    case "powerpoint":
      return <Presentation size={size} />;
    case "word":
      return <FileText size={size} />;
    case "excel":
      return <FileSpreadsheet size={size} />;
    case "obsidian":
      return <NotebookPen size={size} />;
    case "pdf":
      return <FileText size={size} />;
    case "design":
      return <PenTool size={size} />;
    default:
      return <FileText size={size} />;
  }
}
