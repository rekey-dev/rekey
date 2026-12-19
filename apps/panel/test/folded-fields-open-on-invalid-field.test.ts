// @vitest-environment jsdom
/**
 * A field the browser refuses inside a closed "More options" block opens the
 * block while the `invalid` event is still running, so the browser can focus
 * the field and show its message on that same submit.
 */

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const { MoreOptions } = await import('@/components/MoreOptions');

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

describe('a refused field inside More options', () => {
  it('opens the block before the browser looks for the field to focus', () => {
    act(() =>
      root.render(createElement(MoreOptions, { form: 'plan-edit' }, createElement('input', { name: 'priority', type: 'number', min: 0 }))),
    );
    const details = container.querySelector('details')!;
    expect(details.open).toBe(false);

    let openDuringEvent = false;
    act(() => {
      container.querySelector('input')!.dispatchEvent(new Event('invalid', { cancelable: true }));
      openDuringEvent = details.open;
    });

    expect(openDuringEvent).toBe(true);
    expect(details.open).toBe(true);
  });
});
