import { describe, expect, it } from 'vitest';
import { permissionsFromLines } from '../src/app/(authed)/applications/[id]/mcp/own-server-fields.js';

describe('the permissions typed for an MCP server', () => {
  it('reads one per line, the scope first and what it allows after it', () => {
    expect(permissionsFromLines('notes:read  Read your notes\r\n\n  notes:write Add and change notes ')).toEqual([
      { name: 'notes:read', description: 'Read your notes' },
      { name: 'notes:write', description: 'Add and change notes' },
    ]);
  });

  it('keeps a line with no explanation, so the API can refuse it', () => {
    expect(permissionsFromLines('notes:read')).toEqual([{ name: 'notes:read', description: '' }]);
  });

  it('reads nothing from an empty box', () => {
    expect(permissionsFromLines(' \n ')).toEqual([]);
  });
});
