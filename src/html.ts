/** Escape text for HTML (emails, pages) and Telegram's HTML parse mode. */
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Human-readable pest names for emails and alerts. */
export const PEST_LABELS: Record<string, string> = {
  rats_mice: "rats or mice",
  wasps: "wasps",
  bed_bugs: "bed bugs",
  cockroaches: "cockroaches",
  other: "a pest problem",
};

export function pestLabel(code: string): string {
  return PEST_LABELS[code] ?? "a pest problem";
}
