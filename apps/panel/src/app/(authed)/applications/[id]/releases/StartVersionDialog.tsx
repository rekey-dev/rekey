'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { Field, fieldInputCls } from '@/components/Field';
import { Modal } from '@/components/Modal';
import { DEFAULT_CHANNEL, RELEASE_FORM_ERR, readVersionTarget } from '@/lib/release-form';
import { versionHref } from '@/lib/release-versions';

/**
 * Pick a version and channel, then go to its page. Nothing is saved here: a
 * version exists once its first file is added, so this only navigates.
 */
export function StartVersionDialog({ applicationId, trigger = '+ New release' }: { applicationId: string; trigger?: string }): React.JSX.Element {
  const router = useRouter();
  const [version, setVersion] = React.useState('');
  const [channel, setChannel] = React.useState(DEFAULT_CHANNEL);
  const [error, setError] = React.useState<string | null>(null);

  function open(e: React.FormEvent<HTMLFormElement>): void {
    e.preventDefault();
    const read = readVersionTarget(version, channel);
    if (!read.ok) {
      setError(RELEASE_FORM_ERR[read.code] ?? null);
      return;
    }
    router.push(versionHref(applicationId, read.body.version, read.body.channel));
  }

  return (
    <Modal
      modalKey="newRelease"
      title="New release"
      description="Choose the version. You add its installers on the next page; nothing is saved until you do."
      trigger={trigger}
    >
      <form onSubmit={open} className="space-y-4" noValidate>
        <Field label="Version" required hint="The version your app shows in its About box, such as 1.4.0." error={error}>
          <input
            type="text"
            name="version"
            required
            placeholder="1.4.0"
            maxLength={64}
            value={version}
            onChange={(e) => {
              setVersion(e.currentTarget.value);
              setError(null);
            }}
            className={`${fieldInputCls} font-mono`}
          />
        </Field>
        <Field label="Channel" hint="Everyone is on latest. Use beta for a test build only copies of your app set to beta see.">
          <input
            type="text"
            name="channel"
            maxLength={32}
            value={channel}
            onChange={(e) => {
              setChannel(e.currentTarget.value);
              setError(null);
            }}
            className={`${fieldInputCls} font-mono`}
          />
        </Field>
        <button
          type="submit"
          className="whitespace-nowrap rounded-md bg-[var(--color-primary)] px-4 py-2 text-sm font-medium text-[var(--color-primary-fg)] hover:bg-[var(--color-primary-hover)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-primary)]"
        >
          Continue
        </button>
      </form>
    </Modal>
  );
}
