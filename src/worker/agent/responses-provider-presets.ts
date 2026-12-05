import { APP_VERSION } from '../../version';

// Only these headers may be added by a preset; authentication and request identity stay in the client.
type PresetHeaders = Partial<Record<'User-Agent' | 'x-opencode-session', string>>;
type ProviderPreset = (conversationId?: string) => PresetHeaders;

// Keys are exact, normalized HTTPS API roots, never host suffixes, model names or redirect targets.
const presets: ReadonlyMap<string, ProviderPreset> = new Map([
  [
    'https://opencode.ai/inference/go/openai/v1',
    (conversationId) => ({
      'User-Agent': `CloudSSH/${APP_VERSION}`,
      // An independent summary or memory request has its own routing session, separate from chat.
      'x-opencode-session': conversationId ?? crypto.randomUUID(),
    }),
  ],
]);

/** Resolve once per logical Responses request, before any HTTP or compatibility retry. */
export function resolveResponsesProviderHeaders(
  normalizedBaseUrl: string,
  conversationId?: string,
): PresetHeaders | undefined {
  return presets.get(normalizedBaseUrl)?.(conversationId);
}
