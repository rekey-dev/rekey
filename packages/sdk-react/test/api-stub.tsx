/**
 * A stand-in for the API: answers by method and path, and records what was
 * sent. Each route takes one answer, or a list used in order with the last
 * one repeating.
 */

import { vi } from 'vitest';
import { RekeyProvider } from '../src/context.js';
import { fakeUser } from './helpers.js';

export interface Refusal {
  status: number;
  code: string;
  message: string;
}
type Answer = { data: unknown } | Refusal;

export interface SentRequest {
  route: string;
  body: unknown;
}

export const page = (items: unknown[]): { data: unknown } => ({
  data: { items, page: { limit: 100, offset: 0, total: items.length, hasMore: false } },
});

export function stubApi(routes: Record<string, Answer | Answer[]>): SentRequest[] {
  const sent: SentRequest[] = [];
  const queues = new Map(Object.entries(routes).map(([route, a]) => [route, Array.isArray(a) ? [...a] : [a]]));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
      const route = `${init?.method ?? 'GET'} ${new URL(url).pathname.replace('/api/v1/auth', '')}`;
      sent.push({ route, body: init?.body ? (JSON.parse(init.body as string) as unknown) : undefined });
      const queue = queues.get(route);
      if (!queue) throw new Error(`No answer stubbed for ${route}`);
      const answer = queue.length > 1 ? queue.shift()! : queue[0]!;
      return 'data' in answer
        ? new Response(JSON.stringify({ success: true, data: answer.data }))
        : new Response(JSON.stringify({ success: false, error: { code: answer.code, message: answer.message } }), {
            status: answer.status,
          });
    }),
  );
  return sent;
}

export const session = {
  mfaRequired: false,
  endUser: fakeUser,
  accessToken: 'access',
  refreshToken: 'refresh',
  isNewUser: false,
};

export function signedOutApp(ui: React.ReactNode): React.JSX.Element {
  return (
    <RekeyProvider apiUrl="https://api.example.com" publishableKey="rp_pub_demo">
      {ui}
    </RekeyProvider>
  );
}

export function signedInApp(ui: React.ReactNode): React.JSX.Element {
  return (
    <RekeyProvider
      apiUrl="https://api.example.com"
      publishableKey="rp_pub_demo"
      accessToken="token"
      initialUser={fakeUser}
    >
      {ui}
    </RekeyProvider>
  );
}

const buffer = (text: string): ArrayBuffer => new Uint8Array([...text].map((c) => c.charCodeAt(0))).buffer;

/** Bytes whose base64 needs both url-safe replacements and padding. */
export const AWKWARD_BYTES = new Uint8Array([251, 255, 254, 1]).buffer;
export const AWKWARD_BASE64URL = '-__-AQ';

/** Gives the page WebAuthn support. Returns the two mocked browser prompts. */
export function stubWebAuthn(): { get: ReturnType<typeof vi.fn>; create: ReturnType<typeof vi.fn> } {
  const common = { id: AWKWARD_BASE64URL, rawId: AWKWARD_BYTES, type: 'public-key', getClientExtensionResults: () => ({}) };
  const get = vi.fn(async () => ({
    ...common,
    response: {
      authenticatorData: buffer('auth'),
      clientDataJSON: buffer('client'),
      signature: AWKWARD_BYTES,
      userHandle: buffer('eu_123'),
    },
  }));
  const create = vi.fn(async () => ({
    ...common,
    response: { attestationObject: AWKWARD_BYTES, clientDataJSON: buffer('client'), getTransports: () => ['internal'] },
  }));
  vi.stubGlobal('PublicKeyCredential', class {});
  Object.defineProperty(navigator, 'credentials', { value: { get, create }, configurable: true });
  return { get, create };
}

export function removeWebAuthn(): void {
  Reflect.deleteProperty(navigator, 'credentials');
}

export function promptDismissed(): Error {
  return Object.assign(new Error('The operation either timed out or was not allowed.'), { name: 'NotAllowedError' });
}
