'use client';

import * as React from 'react';

/**
 * A sign-in provider's client secret. Blank keeps the stored one. The secret
 * belongs to one client at one issuer, so changing either makes it required.
 * For Apple it is a private key file, which also belongs to one team and key.
 */
export function ClientSecretField({
  saved,
  className,
  privateKey = false,
}: {
  saved: { clientId: string; issuerUrl?: string; teamId?: string; keyId?: string } | null;
  className: string;
  /** Ask for the contents of a .p8 file, which a single-line input would flatten. */
  privateKey?: boolean;
}): React.JSX.Element {
  const input = React.useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const [required, setRequired] = React.useState(saved === null);
  const clientId = saved?.clientId;
  const issuerUrl = saved?.issuerUrl ?? '';
  const teamId = saved?.teamId ?? '';
  const keyId = saved?.keyId ?? '';

  React.useEffect(() => {
    const form = input.current?.form;
    if (!form || clientId === undefined) return;
    const compare = (): void => {
      const typed = new FormData(form);
      const value = (name: string): string => String(typed.get(name) ?? '').trim();
      setRequired(
        value('clientId') !== clientId ||
          value('issuerUrl') !== issuerUrl ||
          value('teamId') !== teamId ||
          value('keyId') !== keyId,
      );
    };
    const afterReset = (): void => setRequired(false);
    compare();
    form.addEventListener('input', compare);
    form.addEventListener('reset', afterReset);
    return () => {
      form.removeEventListener('input', compare);
      form.removeEventListener('reset', afterReset);
    };
  }, [clientId, issuerUrl, teamId, keyId]);

  const secret = privateKey ? 'private key' : 'secret';
  const hint =
    saved === null
      ? `${privateKey ? 'Paste the whole .p8 file, including its first and last line. ' : ''}Stored encrypted and never shown again.`
      : required
        ? `You changed ${privateKey ? 'the Services ID, Team ID or Key ID' : 'the client ID or the issuer URL'}. Enter the ${secret} that belongs to it.`
        : `Saved. Leave blank to keep it, or enter a new ${secret} to replace it.`;

  return (
    <label className="block space-y-1">
      <span className="text-xs font-medium text-[var(--color-fg)]">{privateKey ? 'Private key' : 'Client secret'}</span>
      {privateKey ? (
        <textarea
          ref={input}
          name="clientSecret"
          rows={5}
          required={required}
          autoComplete="off"
          spellCheck={false}
          placeholder="-----BEGIN PRIVATE KEY-----"
          className={className}
        />
      ) : (
        <input ref={input} type="password" name="clientSecret" required={required} autoComplete="off" className={className} />
      )}
      <span className="block text-xs text-[var(--color-muted-fg)]">{hint}</span>
    </label>
  );
}
