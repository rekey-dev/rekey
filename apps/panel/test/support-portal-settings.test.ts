import { describe, expect, it } from 'vitest';
import { supportConfigBody, supportPortalBase } from '../src/lib/support-portal';

function form(entries: [string, string][]): FormData {
  const f = new FormData();
  for (const [k, v] of entries) f.append(k, v);
  return f;
}

describe('support portal settings form', () => {
  it('sends every list and switch, so an unticked box clears what was saved', () => {
    // The PUT replaces the settings whole: a key left out would take its
    // default, and the defaults for the action lists are not empty.
    expect(supportConfigBody(form([['name', '   ']]))).toEqual({
      enabled: false,
      requireMfa: false,
      requireReason: false,
      agentActions: [],
      seniorActions: [],
    });
  });

  it('keeps the ticked actions per level and trims the title', () => {
    expect(
      supportConfigBody(
        form([
          ['enabled', 'on'],
          ['name', ' Acme Help '],
          ['requireMfa', 'on'],
          ['agentActions', 'devices.release'],
          ['seniorActions', 'devices.release'],
          ['seniorActions', 'ban'],
        ]),
      ),
    ).toEqual({
      enabled: true,
      name: 'Acme Help',
      requireMfa: true,
      requireReason: false,
      agentActions: ['devices.release'],
      seniorActions: ['devices.release', 'ban'],
    });
  });

  it('shows no portal address unless one is configured and public', () => {
    expect(supportPortalBase(undefined)).toBeNull();
    expect(supportPortalBase('http://support:3051')).toBeNull();
    expect(supportPortalBase('https://support.example.com/')).toBe('https://support.example.com');
  });
});
