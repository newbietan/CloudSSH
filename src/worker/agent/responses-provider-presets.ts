import { APP_VERSION } from '../../version';

// Only these headers may be added by a preset; authentication and request identity stay in the client.
type PresetHeaders = Partial<Record<'User-Agent' | 'x-opencode-session', string>>;
const OPENCODE_GO_ORIGIN = 'https://opencode.ai';
const OPENCODE_GO_PATH = /^\/inference\/go\/(?:openai\/)?v[1-9]\d*$/;

/** Resolve once per logical Responses request, before any HTTP or compatibility retry. */
export function resolveResponsesProviderHeaders(
  normalizedBaseUrl: string,
  conversationId?: string,
): PresetHeaders | undefined {
  const { origin, pathname } = new URL(normalizedBaseUrl);
  // Match the exact origin and structured Go paths, never model names or redirect targets.
  if (origin !== OPENCODE_GO_ORIGIN || !OPENCODE_GO_PATH.test(pathname)) return undefined;

  return {
    'User-Agent': `CloudSSH/${APP_VERSION}`,
    // An independent summary or memory request has its own routing session, separate from chat.
    'x-opencode-session': conversationId ?? crypto.randomUUID(),
  };
}
