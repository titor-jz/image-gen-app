import type { ApiProfile } from "@/lib/client/storage";

/**
 * Headers for the user's generation/optimize API. The relay access token is
 * deliberately excluded: it belongs to the relay management API, never to
 * image or chat requests.
 */
export function buildApiHeaders(
  config: Pick<ApiProfile, "apiKey" | "baseUrl"> & { proxyUrl?: string }
): Record<string, string> {
  const headers: Record<string, string> = {};
  const apiKey = config.apiKey.trim();
  const baseUrl = config.baseUrl.trim();
  const proxyUrl = config.proxyUrl?.trim() ?? "";
  if (apiKey) headers["x-api-key"] = apiKey;
  if (baseUrl) headers["x-base-url"] = baseUrl;
  if (proxyUrl) headers["x-proxy-url"] = proxyUrl;
  return headers;
}

/** Headers for the relay management API (logs/balance); no image API key. */
export function buildRelayHeaders(
  config: Pick<ApiProfile, "baseUrl"> & {
    accessToken?: string;
    proxyUrl?: string;
  }
): Record<string, string> {
  const headers: Record<string, string> = {};
  const baseUrl = config.baseUrl.trim();
  const accessToken = config.accessToken?.trim() ?? "";
  const proxyUrl = config.proxyUrl?.trim() ?? "";
  if (baseUrl) headers["x-base-url"] = baseUrl;
  if (accessToken) headers["x-access-token"] = accessToken;
  if (proxyUrl) headers["x-proxy-url"] = proxyUrl;
  return headers;
}
