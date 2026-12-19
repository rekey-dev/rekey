/**
 * Plain words for app data's owner scopes and access presets, which pairs the
 * API accepts, and the copyable example request shown beside a collection.
 */

export type OwnerScope = 'user' | 'organization' | 'application';
export type AccessPreset = 'private' | 'organization' | 'public_read' | 'server_only';

export interface AppDataCollection {
  id: string;
  key: string;
  description: string | null;
  jsonSchema: Record<string, unknown>;
  ownerScope: OwnerScope;
  accessPreset: AccessPreset;
  indexedFields: string[];
  createdAt: string;
  updatedAt: string;
}

export interface AppDataSettings {
  enabled: boolean;
  collections: AppDataCollection[];
}

export const DOCUMENT_MAX_KB = 64;
export const MAX_INDEXED_FIELDS = 8;
export const COLLECTION_KEY_PATTERN = '[a-z][a-z0-9_]{1,63}';

export const OWNER_CHOICES: ReadonlyArray<{ value: OwnerScope; label: string; hint: string }> = [
  { value: 'user', label: 'Each customer', hint: 'Every document belongs to one customer, like their settings or saved work.' },
  { value: 'organization', label: 'Each team account', hint: 'Every document belongs to one team account and its members share it.' },
  { value: 'application', label: 'The product itself', hint: 'Documents belong to nobody in particular, like a catalogue or announcements.' },
];

/** The access presets each owner scope accepts, as the API pairs them. */
const PRESETS_FOR_OWNER: Record<OwnerScope, readonly AccessPreset[]> = {
  user: ['private', 'public_read', 'server_only'],
  organization: ['organization', 'public_read', 'server_only'],
  application: ['public_read', 'server_only'],
};

/**
 * The access choices worth offering for an owner scope, in plain words.
 *
 * @example
 * accessChoicesFor('application').map((c) => c.value); // ['public_read', 'server_only']
 */
export function accessChoicesFor(owner: OwnerScope): Array<{ value: AccessPreset; label: string }> {
  return PRESETS_FOR_OWNER[owner].map((value) => ({ value, label: accessLabel(value, owner) }));
}

export function accessLabel(preset: AccessPreset, owner: OwnerScope): string {
  switch (preset) {
    case 'private':
      return 'Only the customer who owns a document can read and change it';
    case 'organization':
      return 'Members of the team account that owns a document can read and change it';
    case 'public_read':
      return owner === 'application'
        ? 'Every signed-in customer can read; only your server can change'
        : 'Every signed-in customer can read; only the owner can change';
    case 'server_only':
      return 'Only your server, with a secret key, can read or change';
  }
}

export function ownerLabel(owner: OwnerScope): string {
  return OWNER_CHOICES.find((c) => c.value === owner)?.label ?? owner;
}

/** The first access choice for an owner, kept when it is still valid. */
export function accessForOwner(owner: OwnerScope, current: AccessPreset): AccessPreset {
  const allowed = PRESETS_FOR_OWNER[owner];
  return allowed.includes(current) ? current : allowed[0]!;
}

export const STARTER_SCHEMA = JSON.stringify(
  {
    type: 'object',
    properties: {
      title: { type: 'string', maxLength: 200 },
      done: { type: 'boolean' },
    },
    required: ['title'],
    additionalProperties: false,
  },
  null,
  2,
);

/** Comma or space separated field names, deduplicated, in the order typed. */
export function parseIndexedFields(raw: string): string[] {
  return [...new Set(raw.split(/[\s,]+/).filter(Boolean))];
}

/**
 * A short request an operator, or an AI agent working for them, can paste to
 * write the first document.
 *
 * @example
 * exampleRequest('https://api.example.com', notes); // curl -X POST .../api/v1/data/notes/documents ...
 */
export function exampleRequest(apiBase: string, c: Pick<AppDataCollection, 'key' | 'ownerScope' | 'jsonSchema'>): string {
  const owner = c.ownerScope === 'application' ? '' : `"ownerId": "<${c.ownerScope === 'user' ? 'customer' : 'team account'} id>", `;
  const data = JSON.stringify(sampleData(c.jsonSchema)).replace(/'/g, `'\\''`);
  return [
    `curl -X POST ${apiBase}/api/v1/data/${c.key}/documents \\`,
    `  -H "Authorization: Bearer $REKEY_SECRET" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '{ ${owner}"data": ${data} }'`,
  ].join('\n');
}

export function listRequest(apiBase: string, key: string): string {
  return `curl "${apiBase}/api/v1/data/${key}/documents?limit=50" \\\n  -H "Authorization: Bearer $REKEY_SECRET"`;
}

function sampleData(schema: Record<string, unknown>): Record<string, unknown> {
  const properties = schema.properties;
  if (properties === null || typeof properties !== 'object') return {};
  const out: Record<string, unknown> = {};
  for (const [name, def] of Object.entries(properties as Record<string, { type?: unknown }>)) {
    out[name] = SAMPLE_BY_TYPE[String(def?.type)] ?? null;
  }
  return out;
}

/** Errors the panel words itself; anything else shows the API's message and fix. */
export const COLLECTION_FORM_ERRORS: Record<string, string> = {
  schema_json: 'The document shape is not valid JSON. Look for a missing comma, quote or bracket.',
};

/** Errors about fields inside "More options", which opens it so the field is in view. */
export const MORE_OPTIONS_ERRORS: readonly string[] = ['schema_json', 'APP_DATA_SCHEMA_INVALID', 'VALIDATION_ERROR'];

const SAMPLE_BY_TYPE: Record<string, unknown> = {
  string: 'text',
  boolean: false,
  number: 0,
  integer: 0,
  array: [],
  object: {},
};
