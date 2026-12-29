/**
 * The machine fingerprint must be the Rust client's, byte for byte: an app
 * that moves between Electron and Tauri would otherwise take a second seat.
 * The hashes below were printed by `rekey_client::fingerprint_for`, and the
 * command outputs are the ones its own tests parse.
 */

import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { machineFingerprint } from '../src/desktop.js';
import { fingerprintFor, parseIoregPlatformUuid, parseRegMachineGuid } from '../src/machine-fingerprint.js';

describe('the machine fingerprint matches the Rust client', () => {
  it.each([
    ['machine', 'app', 'sha256:52fbc22e222b3eb7a70139d6a48e973816bf4d20fbeb08cc685ebd5746d5b42d'],
    ['4c4c4544-0042', 'app_1', 'sha256:f51885b4ca16ce6ebc25b62352687d71b8712920e1fc9d59aa5a43f33e700a1b'],
    ['9A1B2C3D-0000-1111-2222-333344445555', 'cmapp0001', 'sha256:b5b17f476942c8a404367cbc5dbaa7a19aa0782b3173e152b7c284f8350f8d96'],
    ['maskin-é', 'app:ü', 'sha256:f04b307ac258f3ee31d9b01ff28e9d9b4e9ba4cb9dbae6a555223c08ed0209d8'],
  ])('for machine %s and application %s', (machineId, applicationId, expected) => {
    expect(fingerprintFor(machineId, applicationId)).toBe(expected);
  });

  it('reads the platform UUID from ioreg', () => {
    const output = `+-o J316sAP  <class IOPlatformExpertDevice, id 0x100000256>
    {
      "IOPlatformSerialNumber" = "C02XYZ"
      "IOPlatformUUID" = "9A1B2C3D-0000-1111-2222-333344445555"
    }`;
    expect(parseIoregPlatformUuid(output)).toBe('9A1B2C3D-0000-1111-2222-333344445555');
    expect(parseIoregPlatformUuid('')).toBeUndefined();
  });

  it('reads MachineGuid from reg query', () => {
    const output =
      '\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    6f1c2b9e-1111-4222-8333-944445555666\r\n\r\n';
    expect(parseRegMachineGuid(output)).toBe('6f1c2b9e-1111-4222-8333-944445555666');
    expect(parseRegMachineGuid('ERROR: The system was unable to find the specified registry key or value.')).toBeUndefined();
  });

  it.runIf(process.platform === 'linux' && existsSync('/etc/machine-id'))('hashes the trimmed /etc/machine-id on Linux', async () => {
    const machineId = readFileSync('/etc/machine-id', 'utf8').trim();
    expect(await machineFingerprint('app_1')).toBe(fingerprintFor(machineId, 'app_1'));
  });
});
