/**
 * The collection form offers only the owner and access pairs the API accepts,
 * and its example request is one a shell runs as written.
 */

import { describe, expect, it } from 'vitest';
import {
  STARTER_SCHEMA,
  accessChoicesFor,
  accessForOwner,
  exampleRequest,
  parseIndexedFields,
  type OwnerScope,
} from '@/lib/app-data';

describe('access choices', () => {
  it('offers only the presets the API pairs with each owner', () => {
    // The API refuses private without owner user and organization without owner organization.
    const offered = (o: OwnerScope): string[] => accessChoicesFor(o).map((c) => c.value);
    expect(offered('user')).toEqual(['private', 'public_read', 'server_only']);
    expect(offered('organization')).toEqual(['organization', 'public_read', 'server_only']);
    expect(offered('application')).toEqual(['public_read', 'server_only']);
  });

  it('moves the access choice to a valid one when the owner changes, and keeps it when still valid', () => {
    expect(accessForOwner('application', 'private')).toBe('public_read');
    expect(accessForOwner('organization', 'private')).toBe('organization');
    expect(accessForOwner('organization', 'server_only')).toBe('server_only');
  });
});

describe('example request', () => {
  const schema = JSON.parse(STARTER_SCHEMA) as Record<string, unknown>;

  it('asks for an owner only where the collection has one', () => {
    expect(exampleRequest('https://api.example.com', { key: 'notes', ownerScope: 'user', jsonSchema: schema })).toContain(
      '"ownerId": "<customer id>"',
    );
    expect(exampleRequest('https://api.example.com', { key: 'notes', ownerScope: 'application', jsonSchema: schema })).not.toContain(
      'ownerId',
    );
  });

  it('sends a body that is valid JSON inside the shell quotes, even with a quote in a field name', () => {
    const tricky = { type: 'object', properties: { "it's": { type: 'string' }, done: { type: 'boolean' } } };
    const req = exampleRequest('https://api.example.com', { key: 'notes', ownerScope: 'application', jsonSchema: tricky });
    const quoted = req.slice(req.indexOf("-d '") + 4, req.lastIndexOf("'"));
    const body = JSON.parse(quoted.replace(/'\\''/g, "'")) as { data: Record<string, unknown> };
    expect(body.data).toEqual({ "it's": 'text', done: false });
  });
});

describe('fields you can filter by', () => {
  it('splits on commas and spaces and drops repeats', () => {
    expect(parseIndexedFields(' done, status  done,')).toEqual(['done', 'status']);
  });
});
