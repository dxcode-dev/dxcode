/**
 * The Desktop's socket channels, `/v1/threads/:threadId/desktop/:channel`.
 * voxl's one WebSocket carries video, input, cursor, and clipboard. The
 * route serves only these, and the API token rule refuses every one of them
 * to a token (`auth/authorize-api-token-scope.ts`), so a new channel here is
 * closed to tokens the moment the route opens it.
 */
export const DESKTOP_CHANNELS: ReadonlyArray<string> = ["ws"];
