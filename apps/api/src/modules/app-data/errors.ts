import { RekeyError } from '../../lib/error.js';

const TURN_ON = 'An operator turns it on with PUT /api/v1/tenant/applications/:id/app-data { "enabled": true }.';

export function appDataDisabled(): RekeyError {
  return new RekeyError({
    statusCode: 403,
    code: 'APP_DATA_DISABLED',
    message: 'App data is turned off for this Application.',
    fix: TURN_ON,
  });
}

export function collectionNotFound(key: string): RekeyError {
  return new RekeyError({
    statusCode: 404,
    code: 'APP_DATA_COLLECTION_NOT_FOUND',
    message: `No collection "${key}" in this Application.`,
    fix: 'Check the key, or create the collection with POST /api/v1/tenant/applications/:id/app-data/collections.',
  });
}

export function documentNotFound(): RekeyError {
  return new RekeyError({
    statusCode: 404,
    code: 'APP_DATA_DOCUMENT_NOT_FOUND',
    message: 'No document with that id in this collection that this caller may see.',
    fix: 'Take the id from a create or list response made with the same credential.',
  });
}

export function accessDenied(message: string, fix: string): RekeyError {
  return new RekeyError({ statusCode: 403, code: 'APP_DATA_ACCESS_DENIED', message, fix });
}

export function organizationRequired(): RekeyError {
  return new RekeyError({
    statusCode: 403,
    code: 'APP_DATA_ORGANIZATION_REQUIRED',
    message: 'Documents in this collection belong to organizations, and this session has no active organization.',
    fix: 'Switch the session to an organization the user belongs to with POST /api/v1/users/me/organizations/:id/switch, then use the returned token.',
  });
}

export function ownerNotAllowed(reason: string): RekeyError {
  return new RekeyError({
    statusCode: 400,
    code: 'APP_DATA_OWNER_NOT_ALLOWED',
    message: reason,
    fix: 'Leave ownerId out. An end-user owns what it creates; an application-owned collection has no owner.',
  });
}

export function ownerRequired(scope: 'user' | 'organization'): RekeyError {
  return new RekeyError({
    statusCode: 400,
    code: 'APP_DATA_OWNER_REQUIRED',
    message: `Documents in this collection belong to ${scope === 'user' ? 'an end-user' : 'an organization'}, and a secret key must say which.`,
    fix: `Send ownerId: the id of ${scope === 'user' ? 'an end-user' : 'an organization'} in this Application.`,
  });
}

export function ownerNotFound(scope: 'user' | 'organization'): RekeyError {
  return new RekeyError({
    statusCode: 404,
    code: 'APP_DATA_OWNER_NOT_FOUND',
    message: `ownerId is not ${scope === 'user' ? 'an end-user' : 'an organization'} of this Application.`,
    fix:
      scope === 'user'
        ? 'Use an end-user id from GET /api/v1/tenant/applications/:id/end-users. Erased end-users cannot own documents.'
        : 'Use an organization id from GET /api/v1/tenant/applications/:id/organizations.',
  });
}

export function documentInvalid(issues: Array<{ path: string; message: string }>): RekeyError {
  return new RekeyError({
    statusCode: 400,
    code: 'APP_DATA_DOCUMENT_INVALID',
    message: "The document does not match the collection's JSON Schema.",
    fix: "Fix each entry in details.issues. The schema is in the collection's jsonSchema.",
    details: { issues },
  });
}

export function validationTimedOut(budgetMs: number): RekeyError {
  return new RekeyError({
    statusCode: 422,
    code: 'APP_DATA_VALIDATION_TIMEOUT',
    message: `Checking the document against the collection's JSON Schema took more than ${budgetMs} ms, so it was stopped. Nothing was written.`,
    fix:
      "Send a smaller document, or have an operator simplify the collection's JSON Schema: fewer anyOf or oneOf " +
      'branches, no $ref that branches into several more, and no uniqueItems on long arrays of objects or arrays.',
  });
}

export function documentTooLarge(bytes: number, max: number): RekeyError {
  return new RekeyError({
    statusCode: 413,
    code: 'APP_DATA_DOCUMENT_TOO_LARGE',
    message: `The document is ${bytes} bytes as JSON; the limit is ${max}.`,
    fix: 'Split it across several documents, or keep large values in your own storage and store a reference.',
  });
}

export function versionConflict(sent: number, current: number): RekeyError {
  return new RekeyError({
    statusCode: 409,
    code: 'APP_DATA_VERSION_CONFLICT',
    message: `The document changed since version ${sent}; it is at version ${current}.`,
    fix: 'Read the document again, apply your change to the current data, and send its version. Nothing was written.',
    details: { currentVersion: current },
  });
}

export function filterInvalid(message: string): RekeyError {
  return new RekeyError({
    statusCode: 400,
    code: 'APP_DATA_FILTER_INVALID',
    message,
    fix:
      'Send filter as a JSON object whose keys are the collection\'s indexedFields and whose values are strings, numbers or booleans, for example filter={"status":"open"}.',
  });
}

export function cursorInvalid(): RekeyError {
  return new RekeyError({
    statusCode: 400,
    code: 'APP_DATA_CURSOR_INVALID',
    message: 'The cursor is not one this API returned.',
    fix: 'Pass back nextCursor from the previous page unchanged, or omit cursor to start from the beginning.',
  });
}

export function schemaInvalid(message: string): RekeyError {
  return new RekeyError({
    statusCode: 400,
    code: 'APP_DATA_SCHEMA_INVALID',
    message: `The collection's JSON Schema was refused: ${message}`,
    fix:
      'Send a draft 2020-12 JSON Schema whose root is { "type": "object" }, at most 32 KB and 32 levels deep, ' +
      'with $ref only to "#..." inside the same schema, without $id, pattern or patternProperties, and simple ' +
      'enough to compile in 500 ms.',
  });
}

export function presetScopeMismatch(preset: string, scope: string): RekeyError {
  return new RekeyError({
    statusCode: 400,
    code: 'APP_DATA_PRESET_SCOPE_MISMATCH',
    message: `The access preset "${preset}" cannot be used with owner scope "${scope}".`,
    fix: 'Use private with owner scope user, organization with owner scope organization; public_read and server_only work with any scope.',
  });
}

export function indexedFieldUnknown(field: string): RekeyError {
  return new RekeyError({
    statusCode: 400,
    code: 'APP_DATA_SCHEMA_INVALID',
    message: `indexedFields names "${field}", which is not a top-level property in the JSON Schema.`,
    fix: 'Index only names listed under the schema\'s root "properties".',
  });
}

export function collectionKeyTaken(key: string): RekeyError {
  return new RekeyError({
    statusCode: 409,
    code: 'APP_DATA_COLLECTION_KEY_TAKEN',
    message: `This Application already has a collection with the key "${key}".`,
    fix: 'Choose another key.',
  });
}

export function collectionNotEmpty(count: number): RekeyError {
  return new RekeyError({
    statusCode: 409,
    code: 'APP_DATA_COLLECTION_NOT_EMPTY',
    message: `The collection still holds ${count} document${count === 1 ? '' : 's'}.`,
    fix: 'Delete its documents with a secret key (DELETE /api/v1/data/:collection/documents/:id), then delete the collection.',
  });
}

const RAISE_LIMIT = 'A super-admin of this deployment raises it with PUT /api/v1/admin/tenants/:id/limits.';

export function collectionQuotaExceeded(max: number): RekeyError {
  return new RekeyError({
    statusCode: 403,
    code: 'APP_DATA_COLLECTION_QUOTA_EXCEEDED',
    message: `This Application has reached its limit of ${max} collection${max === 1 ? '' : 's'}.`,
    fix: `Delete a collection it no longer uses, or raise maxAppDataCollections. ${RAISE_LIMIT}`,
  });
}

export function documentQuotaExceeded(max: number): RekeyError {
  return new RekeyError({
    statusCode: 403,
    code: 'APP_DATA_DOCUMENT_QUOTA_EXCEEDED',
    message: `This Application has reached its limit of ${max} document${max === 1 ? '' : 's'}. Existing documents can still be changed.`,
    fix: `Delete documents it no longer needs, or raise maxAppDataDocuments. ${RAISE_LIMIT}`,
  });
}
