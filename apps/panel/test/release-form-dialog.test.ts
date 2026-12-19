// @vitest-environment jsdom
/**
 * The hosted-file form as the dialog uses it: the dialog resets its forms each
 * time it opens, and a refused save comes back with the field to fix focused.
 */

import { createElement } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HostedFileForm } from '../src/app/(authed)/applications/[id]/releases/v/[version]/HostedFileForm';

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

function render(error?: string): void {
  act(() =>
    root.render(createElement(HostedFileForm, { action: () => undefined, target: { version: '1.4.0', channel: 'latest' }, notes: null, error })),
  );
}

function systemSelect(): HTMLSelectElement {
  return container.querySelector<HTMLSelectElement>('select[name="system"]')!;
}

describe('the link-a-hosted-file dialog', () => {
  it('shows no platform after the dialog resets the form, so none is posted unchosen', () => {
    render();
    act(() => container.querySelector('form')!.reset());
    expect(systemSelect().value).toBe('');
  });

  it('keeps the chosen platform through a reset', () => {
    render();
    act(() => {
      systemSelect().value = 'mac/arm64';
      systemSelect().dispatchEvent(new Event('change', { bubbles: true }));
    });
    act(() => container.querySelector('form')!.reset());
    expect(systemSelect().value).toBe('mac/arm64');
  });

  it('focuses the field a refusal is about', () => {
    render('artifactUrl');
    expect(document.activeElement?.getAttribute('name')).toBe('artifactUrl');
  });
});
