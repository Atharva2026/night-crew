/** Text that marks a failed call to GitHub, SonarQube Cloud or a git remote as a passing network problem. */
const TRANSIENT_NETWORK: readonly RegExp[] = [
  /could not resolve host/i,
  /unable to access/i,
  /connection (?:timed out|reset|refused|closed)/i,
  /operation timed out/i,
  /timed? ?out/i,
  /remote end hung up/i,
  /early eof|rpc failed|unexpected disconnect/i,
  /tls|ssl/i,
  /\b(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_[A-Z_]+)\b/,
  /fetch failed|network (?:is )?(?:error|unreachable)|socket hang up/i,
  /\bHTTP (?:429|5\d\d)\b/i,
  /returned error: (?:429|5\d\d)\b/i,
  /\b(?:502|503|504) /,
  /bad gateway|service unavailable|gateway time-?out|rate limit|abuse detection|secondary rate/i,
];

export function isTransientNetworkText(text: string): boolean {
  return TRANSIENT_NETWORK.some((pattern) => pattern.test(text));
}

/** Why a step cannot go on for a reason that is not the Fixer's fault (GitHub, SonarQube or a command it needs). */
export class InfraError extends Error {
  constructor(
    message: string,
    /** The ledger reason of a group that is skipped because of it. */
    readonly skipReason: string,
  ) {
    super(message);
    this.name = "InfraError";
  }
}
