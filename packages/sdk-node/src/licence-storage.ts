import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { RekeyError } from '@rekey.dev/shared-types/error';

const LICENCE_FILE = 'licence.json';
const STATE_FILE = 'state.json';

/** Turns the stored text into bytes only this user can read back, such as Electron's `safeStorage`. */
export interface StorageCodec {
  encrypt(text: string): Buffer;
  decrypt(data: Buffer): string;
}

export interface StoredState {
  licenceKey: string | null;
  /** The latest time this machine has seen, in Unix seconds. */
  lastSeenSecs: number;
}

const PLAIN_TEXT: StorageCodec = {
  encrypt: (text) => Buffer.from(text, 'utf8'),
  decrypt: (data) => data.toString('utf8'),
};

function storageFailed(detail: string, cause?: unknown): RekeyError {
  return new RekeyError({
    code: 'LICENSE_STORAGE_FAILED',
    message: `Licence storage failed: ${detail}.`,
    fix: '`storageDir` must be a directory this user can read and write. If the saved files cannot be read back, ask for the key again: activate() replaces them.',
    cause,
  });
}

function attempt<T>(action: string, run: () => T): T {
  try {
    return run();
  } catch (cause) {
    throw storageFailed(`could not ${action} (${cause instanceof Error ? cause.message : String(cause)})`, cause);
  }
}

function isMissingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

function parseState(text: string): StoredState {
  const state = attempt(`read ${STATE_FILE}`, () => JSON.parse(text) as Partial<StoredState> | null);
  const { licenceKey = null, lastSeenSecs } = state ?? {};
  if ((licenceKey !== null && typeof licenceKey !== 'string') || typeof lastSeenSecs !== 'number') {
    throw storageFailed(`${STATE_FILE} is not in the expected form`);
  }
  return { licenceKey, lastSeenSecs };
}

/**
 * The two files of a saved licence. Without a codec their names and content
 * are the Rust client's, so either client can read what the other saved.
 */
export class LicenceStorage {
  constructor(
    private readonly dir: string,
    private readonly codec: StorageCodec = PLAIN_TEXT,
  ) {}

  readLicence(): string | null {
    return this.read(LICENCE_FILE);
  }

  writeLicence(text: string): void {
    this.write(LICENCE_FILE, text);
  }

  readState(): StoredState {
    const text = this.read(STATE_FILE);
    return text === null ? { licenceKey: null, lastSeenSecs: 0 } : parseState(text);
  }

  writeState(state: StoredState): void {
    this.write(STATE_FILE, JSON.stringify(state));
  }

  clearLicence(): void {
    this.remove(LICENCE_FILE);
  }

  clear(): void {
    this.remove(LICENCE_FILE);
    this.remove(STATE_FILE);
  }

  private read(name: string): string | null {
    return attempt(`read ${name}`, () => {
      try {
        return this.codec.decrypt(readFileSync(path.join(this.dir, name)));
      } catch (error) {
        if (isMissingFile(error)) return null;
        throw error;
      }
    });
  }

  private remove(name: string): void {
    attempt(`remove ${name}`, () => rmSync(path.join(this.dir, name), { force: true }));
  }

  /** Writes beside the file and renames, so a crash never leaves half of one. */
  private write(name: string, text: string): void {
    attempt(`write ${name}`, () => {
      const data = this.codec.encrypt(text);
      mkdirSync(this.dir, { recursive: true });
      const temporary = path.join(this.dir, `${name}.${randomUUID()}.tmp`);
      try {
        writeFileSync(temporary, data, { mode: 0o600, flag: 'wx' });
        renameSync(temporary, path.join(this.dir, name));
      } catch (error) {
        rmSync(temporary, { force: true });
        throw error;
      }
    });
  }
}
