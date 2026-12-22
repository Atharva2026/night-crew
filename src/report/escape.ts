/** Escapes text for HTML element content and quoted attribute values. Log text is untrusted: it goes through this and nowhere else. */
export function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

/** UTC clock time (HH:MM:SS) of an ISO timestamp. */
export const clockTime = (iso: string): string => iso.slice(11, 19);
