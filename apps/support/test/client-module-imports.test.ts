import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * A server component that imports anything but a component from a
 * 'use client' module gets a client reference in its place: a class string
 * arrives as an opaque object and the button it styles renders unstyled. The
 * sign-in page's "Sign in another way" shipped that way.
 */

const SRC = fileURLToPath(new URL('../src', import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : [],
  );
}

const isClient = (source: string): boolean => /^\s*['"]use client['"]/.test(source);

function resolve(specifier: string): string | null {
  if (!specifier.startsWith('@/')) return null;
  for (const ext of ['.tsx', '.ts']) {
    try {
      const path = join(SRC, specifier.slice(2) + ext);
      readFileSync(path);
      return path;
    } catch {
      // Try the next extension.
    }
  }
  return null;
}

describe('server components and client modules', () => {
  it('import only components from a client module', () => {
    const offenders: string[] = [];
    for (const file of files(SRC)) {
      const source = readFileSync(file, 'utf8');
      if (isClient(source)) continue;
      for (const m of source.matchAll(/import\s+\{([^}]*)\}\s+from\s+'([^']+)'/g)) {
        const target = resolve(m[2]!);
        if (target === null || !isClient(readFileSync(target, 'utf8'))) continue;
        const names = m[1]!.split(',').map((n) => n.trim().replace(/^type\s+/, '')).filter(Boolean);
        for (const name of names) {
          if (!/^[A-Z][a-z]/.test(name) && !m[1]!.includes(`type ${name}`)) {
            offenders.push(`${relative(SRC, file)} imports ${name} from ${m[2]}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
