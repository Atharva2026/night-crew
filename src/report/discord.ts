import type { FetchLike } from "../sonar/client.js";
import { STOP_LABEL, type ReportData } from "./compute.js";
import type { DiscordStatus } from "./render-md.js";

const MAX_MESSAGE = 1800;

/**
 * The clock-out message: short, in the voice of a night-shift worker, with the headline numbers and the link.
 * It holds counts and labels only, never log text (which could carry anything), and never the webhook URL.
 */
export function buildMessage(data: ReportData, link: string): string {
  const c = data.counts;
  const lines: string[] = [];
  const first = data.stops[0];
  if (data.interim) lines.push(`Interim report: night shift ${data.date} is still running.`);
  else lines.push(first === undefined ? `Clocking out. Night shift ${data.date} is done.` : `Clocking out early. Night shift ${data.date}: ${STOP_LABEL[first.kind]}.`);
  lines.push(`Fixed ${c.fixed} (tests green ${c.testsGreen.ok}/${c.testsGreen.total}, gate passed ${c.gatePassed.ok}/${c.gatePassed.total}), ${c.prsReady} PR${c.prsReady === 1 ? "" : "s"} ready for you to approve.`);
  const bad = [`${c.rejected} rejected`, `${c.skipped} skipped`, `${c.gaveUp} gave up`, `${c.regressions} regression${c.regressions === 1 ? "" : "s"}`];
  lines.push(`Not so good: ${bad.join(", ")}.`);
  if (c.needsYou > 0) lines.push(`${c.needsYou} issue${c.needsYou === 1 ? "" : "s"} under .github/ or scripts/ need${c.needsYou === 1 ? "s" : ""} a human.`);
  lines.push(`Spent $${data.totals.cost.toFixed(2)} (notional).`);
  lines.push(`Report: ${link}`);
  return lines.join("\n").slice(0, MAX_MESSAGE);
}

/** Replaces every secret in `text` (the webhook URL, tokens) so an error message can be logged or reported. */
export function redact(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) if (secret !== undefined && secret !== "") out = out.replaceAll(secret, "[redacted]");
  return out;
}

/** Posts the message to the webhook. An unset webhook is skipped quietly (the report says so); a failure never throws. */
export async function postToDiscord(options: { webhookUrl: string | undefined; message: string; fetch?: FetchLike; secrets?: readonly (string | undefined)[] }): Promise<DiscordStatus> {
  const { webhookUrl } = options;
  if (webhookUrl === undefined) return { state: "skipped", detail: "DISCORD_WEBHOOK_URL is not set" };
  if (!webhookUrl.startsWith("https://")) return { state: "skipped", detail: "DISCORD_WEBHOOK_URL is not an https URL" };
  const send: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  try {
    const response = await send(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ content: options.message }),
      signal: AbortSignal.timeout(15_000),
    });
    return response.ok ? { state: "sent", detail: "" } : { state: "failed", detail: `the webhook answered HTTP ${response.status}` };
  } catch (error) {
    return { state: "failed", detail: redact(error instanceof Error ? error.message : String(error), [webhookUrl, ...(options.secrets ?? [])]).slice(0, 200) };
  }
}
