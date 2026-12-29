/**
 * The page this API renders for someone answering a sign-in from another
 * device (RFC 8628). Used by an Application without the hosted portal, which
 * has its own. Plain forms, no script: sign in with the code, then answer.
 */

import {
  esc,
  grantedItems,
  organizationFieldset,
  pageBranding,
  pageStyle,
  type PageBranding,
} from './consent-page.js';
import { formatUserCode } from './device-codes.js';
import type { OpenDeviceRequest } from './device-authorization.js';

export type DevicePageStep =
  | { step: 'sign-in'; code: string; email?: string; mfa?: boolean; error?: string }
  | { step: 'code'; token: string; error?: string }
  | {
      step: 'answer';
      token: string;
      open: OpenDeviceRequest;
      email: string;
      organizations: Array<{ id: string; name: string; role: string }>;
      error?: string;
    }
  | { step: 'done'; allowed: boolean };

const codeField = (value: string, focus: boolean) => `<label for="user_code">Code on your device</label>
      <input id="user_code" type="text" name="user_code" required autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="16" placeholder="XXXX-XXXX"${focus ? ' autofocus' : ''} value="${esc(value)}">`;

const OWN_DEVICE_ONLY =
  '<p class="who"><strong>Continue only if you started this yourself, on your own device.</strong> If someone sent you this code or this link, choose Deny: allowing it would sign them in as you.</p>';

export function renderDevicePage(opts: {
  actionUrl: string;
  appName: string;
  branding: PageBranding;
  page: DevicePageStep;
}): string {
  const { page } = opts;
  const { logo, accent, shown } = pageBranding(opts.appName, opts.branding);
  const form = (fields: string, buttons: string) =>
    `<form method="post" action="${esc(opts.actionUrl)}">
      ${fields}
      <div class="row">${buttons}</div>
    </form>`;
  const next = '<button class="allow" type="submit">Continue</button>';
  const token = (value: string) => `<input type="hidden" name="sign_in" value="${esc(value)}">`;

  const body = (): { heading: string; html: string } => {
    switch (page.step) {
      case 'sign-in':
        return {
          heading: `Sign in to ${esc(shown)} on another device`,
          html: `<p class="who">Type the code your device shows, and sign in with the account you use on ${esc(shown)} itself. You will see what is asking before anything is allowed.</p>
    ${form(
      `${codeField(page.code, page.code === '')}
      <label for="email">Email</label>
      <input id="email" type="email" name="email" required autocomplete="username"${page.code === '' ? '' : ' autofocus'} value="${esc(page.email ?? '')}">
      <label for="password">Password</label>
      <input id="password" type="password" name="password" required autocomplete="current-password">
      ${page.mfa ? '<label for="mfaCode">Authenticator code</label><input id="mfaCode" type="text" name="mfaCode" inputmode="numeric" autocomplete="one-time-code">' : ''}`,
      next,
    )}`,
        };
      case 'code':
        return {
          heading: 'Enter the code on your device',
          html: `<p class="who">You are signed in to ${esc(shown)}.</p>
    ${form(`${token(page.token)}${codeField('', true)}`, next)}`,
        };
      case 'answer': {
        const { client, grant, code } = page.open;
        const { resource } = grant;
        const name = client.clientName ? esc(client.clientName) : null;
        const target = resource && `${esc(resource.name)} (<strong>${esc(new URL(resource.uri).host)}</strong>)`;
        return {
          heading: `Allow ${name ?? 'an app'} on another device?`,
          html: `<p class="who">${name ?? 'An app'} wants to use ${target ? `${target} as you` : `your ${esc(shown)} account`}. You are signed in as ${esc(page.email)}.</p>
    <p class="who">${
      name
        ? `The app calls itself &ldquo;${name}&rdquo;. Apps choose their own names and nobody checks them, so go by the code: your device must be showing`
        : 'The app did not give a name, so go by the code: your device must be showing'
    }</p>
    <p class="dest">${esc(formatUserCode(code))}</p>
    ${OWN_DEVICE_ONLY}
    <div class="grants">
      <p>If you allow it, ${name ?? 'it'} can:</p>
      <ul>${grantedItems(grant)}</ul>
    </div>
    ${resource?.description ? `<p class="who">${esc(resource.name)}: ${esc(resource.description)}</p>` : ''}
    ${resource ? `<p class="who">What ${esc(resource.name)} can do is decided by ${esc(shown)}.</p>` : ''}
    ${form(
      `${token(page.token)}${page.organizations.length > 0 ? organizationFieldset(page.organizations) : ''}`,
      `<button class="allow" type="submit" name="consent" value="allow">Allow</button>
        <button class="deny" type="submit" name="consent" value="deny">Deny</button>`,
    )}`,
        };
      }
      case 'done':
        return page.allowed
          ? { heading: 'Your device is signed in', html: '<p class="who">Go back to it. It continues in a few seconds, and you can close this page.</p>' }
          : { heading: 'Nothing was shared', html: '<p class="who">The device was refused. You can close this page.</p>' };
    }
  };

  const { heading, html } = body();
  const error = 'error' in page && page.error ? `<p class="err" role="alert">${esc(page.error)}</p>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in to ${esc(shown)}</title>
${pageStyle(accent)}
</head><body>
  <main class="card">
    ${logo}
    <h1>${heading}</h1>
    ${error}
    ${html}
  </main>
</body></html>`;
}
