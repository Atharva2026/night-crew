/** Escapes text for HTML element content and quoted attribute values. Log text is untrusted: it goes through this and nowhere else. */
export function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

/** UTC clock time (HH:MM:SS) of an ISO timestamp. */
export const clockTime = (iso: string): string => iso.slice(11, 19);

/** What `timeHtml` needs of a zone. */
type ZoneClock = { day(iso: string): string; clock(iso: string, seconds?: boolean): string; utc(iso: string): string };

/**
 * Returns a function that gives the date a time carries: "" for the first time it sees (the header names that day) and
 * for every time on the same day as the one before, else the zone's new date. It is how the date "shows when it
 * changes at midnight".
 */
export function dateOnChange(zone: Pick<ZoneClock, "day">): (iso: string) => string {
  let last: string | undefined;
  return (iso) => {
    const day = zone.day(iso);
    const before = last;
    last = day;
    return before === undefined || before === day ? "" : day;
  };
}

/**
 * A time in the report's zone, `[date ]HH:MM:SS`, with the same instant in UTC as its hover title. `date` is what
 * `dateOnChange` returned for it.
 */
export function timeHtml(zone: ZoneClock, iso: string, date: string, seconds = true): string {
  const day = date === "" ? "" : `<span class="dt">${escapeHtml(date)}</span> `;
  return `<span class="tm" title="${escapeHtml(zone.utc(iso))}">${day}${escapeHtml(zone.clock(iso, seconds))}</span>`;
}
