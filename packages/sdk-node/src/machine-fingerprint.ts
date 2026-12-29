import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { RekeyError } from '@rekey.dev/shared-types/error';

/** `sha256:` and the hex SHA-256 of `<machine id>:<application id>`, byte for byte what the Rust client makes. */
export function fingerprintFor(machineId: string, applicationId: string): string {
  return `sha256:${createHash('sha256').update(`${machineId}:${applicationId}`, 'utf8').digest('hex')}`;
}

export function parseIoregPlatformUuid(output: string): string | undefined {
  const line = output.split(/\r?\n/).find((l) => l.includes('"IOPlatformUUID"'));
  return line?.split('=')[1]?.trim().replace(/^"+|"+$/g, '');
}

export function parseRegMachineGuid(output: string): string | undefined {
  const line = output.split(/\r?\n/).find((l) => l.trimStart().startsWith('MachineGuid'));
  const parts = line?.trim().split(/\s+/) ?? [];
  const type = parts.indexOf('REG_SZ');
  return type === -1 ? undefined : parts[type + 1];
}

function unavailable(detail: string, cause?: unknown): RekeyError {
  return new RekeyError({
    code: 'MACHINE_ID_UNAVAILABLE',
    message: `Could not read the machine id: ${detail}.`,
    fix: 'Pass `fingerprint` to createDesktopLicence: a random id your app makes once and keeps works on any system.',
    cause,
  });
}

function commandOutput(file: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true }, (error, stdout) => {
      const didNotRun = error !== null && typeof error.code !== 'number';
      if (didNotRun) reject(unavailable(error.message, error));
      else resolve(stdout);
    });
  });
}

async function linuxMachineId(): Promise<string> {
  try {
    const text = await readFile('/etc/machine-id', 'utf8').catch(() => readFile('/var/lib/dbus/machine-id', 'utf8'));
    return text.trim();
  } catch (error) {
    throw unavailable('neither /etc/machine-id nor /var/lib/dbus/machine-id can be read', error);
  }
}

async function readMachineId(): Promise<string | undefined> {
  switch (process.platform) {
    case 'linux':
      return linuxMachineId();
    case 'darwin':
      return parseIoregPlatformUuid(await commandOutput('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']));
    case 'win32': {
      const reg = `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\reg.exe`;
      // /reg:64 reads the 64-bit view: a 32-bit process is otherwise sent to WOW6432Node, which has no MachineGuid.
      return parseRegMachineGuid(
        await commandOutput(reg, ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64']),
      );
    }
    default:
      return undefined;
  }
}

/**
 * This machine's fingerprint for one application: `sha256:` and the hex
 * SHA-256 of `<machine id>:<application id>`. The machine id is `MachineGuid`
 * on Windows, `IOPlatformUUID` on macOS and `/etc/machine-id` on Linux. The
 * Rust client makes the same string, so an app that moves between Electron
 * and Tauri keeps its seat.
 *
 * @example
 * ```ts
 * const fingerprint = await machineFingerprint('your-application-id');
 * ```
 *
 * @throws {RekeyError} `MACHINE_ID_UNAVAILABLE` on another system, or when the id cannot be read.
 */
export async function machineFingerprint(applicationId: string): Promise<string> {
  const machineId = await readMachineId();
  if (!machineId) throw unavailable(`there is none to read on ${process.platform}`);
  return fingerprintFor(machineId, applicationId);
}
