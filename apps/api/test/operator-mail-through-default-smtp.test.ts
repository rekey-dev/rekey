/**
 * SMTP_DEFAULT_* carries mail to the people who run Rekey, and never a
 * product's mail to its customers. Real nodemailer against a local server.
 */

import { createServer, type AddressInfo, type Server } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Application } from '@prisma/client';

let server: Server | undefined;
let received: string[] = [];

async function startFakeSmtp(): Promise<number> {
  received = [];
  server = createServer((socket) => {
    let data: string | null = null;
    socket.on('error', () => {});
    socket.write('220 fake ESMTP\r\n');
    socket.on('data', (chunk) => {
      if (data !== null) {
        data += chunk.toString();
        if (data.endsWith('\r\n.\r\n')) {
          received.push(data);
          data = null;
          socket.write('250 queued\r\n');
        }
        return;
      }
      for (const line of chunk.toString().split('\r\n').filter(Boolean)) {
        const verb = line.split(' ')[0]!.toUpperCase();
        if (verb === 'EHLO') socket.write('250-fake\r\n250 AUTH PLAIN\r\n');
        else if (verb === 'DATA') {
          data = '';
          socket.write('354 go ahead\r\n');
        } else if (verb === 'QUIT') socket.end('221 bye\r\n');
        else socket.write('250 ok\r\n');
      }
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

const KEYS = ['HOST', 'PORT', 'SECURE', 'USER', 'PASSWORD', 'FROM'] as const;

/** `config/env.ts` parses once at import, so each case boots a fresh module registry. */
async function boot(settings: Partial<Record<(typeof KEYS)[number], string>>, more: Record<string, string> = {}) {
  vi.resetModules();
  vi.stubEnv('RESEND_DEFAULT_API_KEY', '');
  vi.stubEnv('RESEND_DEFAULT_FROM', '');
  for (const key of KEYS) vi.stubEnv(`SMTP_DEFAULT_${key}`, settings[key] ?? '');
  for (const [key, value] of Object.entries(more)) vi.stubEnv(key, value);
  return import('../src/lib/email-transport.js');
}

const message = { to: 'owner@example.com', subject: 'Reset your password', html: '<p>x</p>' };
const product = {
  id: 'app-default-smtp',
  tenantId: 'tenant-default-smtp',
  name: 'Acme',
  disabledAt: null,
  emailConfig: null,
  emailCredentialsCiphertext: null,
} as unknown as Application;

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.resetModules();
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
  server = undefined;
});

describe('SMTP_DEFAULT_* carries operator mail', () => {
  it('sends system mail from the configured address, on a private address and with no login', async () => {
    const port = await startFakeSmtp();
    const mail = await boot({ HOST: '127.0.0.1', PORT: String(port), FROM: 'rekey@example.com' });

    expect(mail.systemMailConfigured()).toBe(true);
    expect(await mail.sendEmailSystem(message)).toMatchObject({ kind: 'sent', via: 'default_smtp' });
    expect(received).toHaveLength(1);
    expect(received[0]).toContain('<rekey@example.com>');
    expect(received[0]).toContain('To: owner@example.com');
  });

  it('does not send a product’s mail to its customers', async () => {
    const port = await startFakeSmtp();
    const mail = await boot({ HOST: '127.0.0.1', PORT: String(port), FROM: 'rekey@example.com' });

    expect(await mail.sendEmail(product, message)).toEqual({ kind: 'no_transport' });
    expect(mail.describeTransport(product).via).toBe('none');
    expect(received).toHaveLength(0);
  });

  it('never sends the login to a server that offers no encryption', async () => {
    const port = await startFakeSmtp();
    const mail = await boot({
      HOST: '127.0.0.1',
      PORT: String(port),
      FROM: 'rekey@example.com',
      USER: 'u',
      PASSWORD: 'p',
    });

    expect((await mail.sendEmailSystem(message)).kind).toBe('error');
    expect(received).toHaveLength(0);
  });

  it('sends nothing when neither default is set', async () => {
    const mail = await boot({});
    expect(mail.systemMailConfigured()).toBe(false);
    expect(await mail.sendEmailSystem(message)).toEqual({ kind: 'no_transport' });
  });

  it.each([
    [{ HOST: 'smtp.example.com' }, 'SMTP_DEFAULT_HOST is set but SMTP_DEFAULT_FROM is not'],
    [{ FROM: 'rekey@example.com' }, 'SMTP_DEFAULT_FROM is set but SMTP_DEFAULT_HOST is not'],
    [
      { HOST: 'smtp.example.com', FROM: 'rekey@example.com', USER: 'u' },
      'SMTP_DEFAULT_USER is set but SMTP_DEFAULT_PASSWORD is not',
    ],
    [{ PORT: '587' }, 'without SMTP_DEFAULT_HOST'],
  ])('refuses to boot on half a configuration: %o', async (settings, reason) => {
    await expect(boot(settings)).rejects.toThrow(reason);
  });
});
