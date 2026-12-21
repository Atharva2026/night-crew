import type { FetchLike } from "../sonar/client.js";

/** True when `GET <baseUrl>/api/tags` answers OK, which means a local Ollama is up. Never throws. */
export async function ollamaReachable(fetchFn: FetchLike, baseUrl: string, timeoutMs = 3000): Promise<boolean> {
  try {
    const response = await fetchFn(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) });
    return response.ok;
  } catch {
    return false;
  }
}
