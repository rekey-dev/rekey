// @vitest-environment jsdom
/** The client secret is asked for only when the stored one cannot be used. */

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ClientSecretField } from '@/components/ClientSecretField';

const actEnv = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  actEnv.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  actEnv.IS_REACT_ACT_ENVIRONMENT = false;
});

function render(
  saved: { clientId: string; issuerUrl?: string; teamId?: string; keyId?: string } | null,
  privateKey = false,
): HTMLInputElement {
  act(() =>
    root.render(
      createElement(
        'form',
        null,
        createElement('input', { name: 'clientId', defaultValue: saved?.clientId ?? '' }),
        createElement('input', { name: 'issuerUrl', defaultValue: saved?.issuerUrl ?? '' }),
        createElement('input', { name: 'teamId', defaultValue: saved?.teamId ?? '' }),
        createElement('input', { name: 'keyId', defaultValue: saved?.keyId ?? '' }),
        createElement(ClientSecretField, { saved, className: '', privateKey }),
      ),
    ),
  );
  return container.querySelector<HTMLInputElement>('[name="clientSecret"]')!;
}

function type(name: string, value: string): void {
  const input = container.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
  act(() => {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

it('is required for a new provider', () => {
  expect(render(null).required).toBe(true);
});

it('may stay blank on an edit until the client ID or the issuer URL changes', () => {
  const secret = render({ clientId: 'client-1', issuerUrl: 'https://login.example.com' });
  expect(secret.required).toBe(false);
  expect(container.textContent).toContain('Leave blank to keep it');
  for (const [name, saved] of [['clientId', 'client-1'], ['issuerUrl', 'https://login.example.com']] as const) {
    type(name, 'https://another.example');
    expect(secret.required, name).toBe(true);
    type(name, saved);
    expect(secret.required, name).toBe(false);
  }
});

it('takes a private key on several lines, and asks for it again when the team or the key changes', () => {
  const key = render({ clientId: 'com.example.signin', teamId: 'TEAM123456', keyId: 'KEY1234567' }, true);
  expect(key.tagName).toBe('TEXTAREA');
  expect(key.required).toBe(false);
  for (const [name, saved] of [['teamId', 'TEAM123456'], ['keyId', 'KEY1234567']] as const) {
    type(name, 'OTHER12345');
    expect(key.required, name).toBe(true);
    type(name, saved);
    expect(key.required, name).toBe(false);
  }
});
