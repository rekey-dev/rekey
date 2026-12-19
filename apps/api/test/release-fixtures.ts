import { createHash } from 'node:crypto';
import { expect } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { load } from 'js-yaml';

export interface Workspace {
  applicationId: string;
  secretKey: string;
  endUserId: string;
  operator: string;
}

export interface UpdateInfo {
  version: string;
  files: Array<{ url: string; sha512: string; size: number }>;
  path: string;
  sha512: string;
  releaseDate: string;
  releaseNotes?: string;
}

export interface IssuedLicense {
  license: { id: string };
  rawKey: string;
}

export const sha512 = (seed: string) => createHash('sha512').update(seed).digest('base64');

/** Operator, application, live key and one end user, through the public API. */
export function releaseFixtures(app: () => FastifyInstance) {
  async function workspace(slug: string): Promise<Workspace> {
    const session = await app()
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/auth/sign-up',
        payload: { email: `op-${slug}@example.com`, password: 'pw-one-two-three', workspaceName: `WS ${slug}` },
      })
      .then((r) => r.json().data as { accessToken: string });
    const operator = session.accessToken;
    const application = await app()
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/applications/',
        headers: { authorization: `Bearer ${operator}` },
        payload: { name: `App ${slug}`, slug, enableBilling: true },
      })
      .then((r) => r.json().data as { id: string });
    const key = await app()
      .inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${application.id}/api-keys`,
        headers: { authorization: `Bearer ${operator}` },
        payload: { name: 'k', mode: 'live' },
      })
      .then((r) => r.json().data as { rawKey: string });
    const endUser = await app()
      .inject({
        method: 'POST',
        url: '/api/v1/auth/sign-up',
        headers: { authorization: `Bearer ${key.rawKey}` },
        payload: { email: `eu-${slug}@example.com`, password: 'pw-one-two-three' },
      })
      .then((r) => r.json().data as { endUser: { id: string } });
    return { applicationId: application.id, secretKey: key.rawKey, endUserId: endUser.endUser.id, operator };
  }

  async function issueLicense(w: Workspace, payload: Record<string, unknown> = { kind: 'PERPETUAL' }): Promise<IssuedLicense> {
    const res = await app().inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${w.applicationId}/licenses`,
      headers: { authorization: `Bearer ${w.operator}` },
      payload: { endUserId: w.endUserId, ...payload },
    });
    expect(res.statusCode).toBe(201);
    return res.json().data as IssuedLicense;
  }

  async function activate(w: Workspace, rawKey: string, machineFingerprint: string): Promise<{ ok: boolean; reason?: string }> {
    const res = await app().inject({
      method: 'POST',
      url: '/api/v1/licenses/verify',
      headers: { authorization: `Bearer ${w.secretKey}` },
      payload: { key: rawKey, machineFingerprint },
    });
    return res.json().data as { ok: boolean; reason?: string };
  }

  /** Registers a published release unless `payload.status` says otherwise: the API itself defaults to a draft. */
  function register(w: Workspace, payload: Record<string, unknown>): Promise<LightMyRequestResponse> {
    return app().inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${w.applicationId}/releases`,
      headers: { authorization: `Bearer ${w.operator}` },
      payload: { status: 'PUBLISHED', ...payload },
    });
  }

  function feed(w: Workspace, file: string, rawKey: string, machineFingerprint: string): Promise<LightMyRequestResponse> {
    return app().inject({
      method: 'GET',
      url: `/api/v1/releases/feed/${file}`,
      headers: {
        authorization: `Bearer ${w.secretKey}`,
        'x-rekey-license-key': rawKey,
        'x-rekey-machine-fingerprint': machineFingerprint,
      },
    });
  }

  async function readFeed(w: Workspace, file: string, rawKey: string, machineFingerprint: string): Promise<UpdateInfo> {
    const res = await feed(w, file, rawKey, machineFingerprint);
    expect(res.statusCode, res.body).toBe(200);
    return load(res.body) as UpdateInfo;
  }

  /** A download the way electron-updater makes it once the licence headers are off: the feed's relative URL and the Application key. */
  function download(w: Workspace, relativeUrl: string, extraHeaders: Record<string, string> = {}): Promise<LightMyRequestResponse> {
    return app().inject({
      method: 'GET',
      url: `/api/v1/releases/feed/${relativeUrl}`,
      headers: { authorization: `Bearer ${w.secretKey}`, ...extraHeaders },
    });
  }

  function patchRelease(w: Workspace, releaseId: string, payload: Record<string, unknown>, bearer = w.operator): Promise<LightMyRequestResponse> {
    return app().inject({
      method: 'PATCH',
      url: `/api/v1/tenant/applications/${w.applicationId}/releases/${releaseId}`,
      headers: { authorization: `Bearer ${bearer}` },
      payload,
    });
  }

  function setDownloadAccess(w: Workspace, releaseDownloadAccess: string): Promise<LightMyRequestResponse> {
    return app().inject({
      method: 'PATCH',
      url: `/api/v1/tenant/applications/${w.applicationId}/release-settings`,
      headers: { authorization: `Bearer ${w.operator}` },
      payload: { releaseDownloadAccess },
    });
  }

  /** The public documents, read the way an app with no key and no licence reads them. */
  function publicDocument(applicationId: string, channel: string, platform: string, file: string): Promise<LightMyRequestResponse> {
    return app().inject({ method: 'GET', url: `/api/v1/releases/manifest/${applicationId}/${channel}/${platform}/${file}` });
  }

  function requestDownload(
    w: Workspace,
    payload: Record<string, unknown>,
    licence?: { rawKey: string; machineFingerprint: string },
  ): Promise<LightMyRequestResponse> {
    return app().inject({
      method: 'POST',
      url: '/api/v1/releases/downloads',
      headers: {
        authorization: `Bearer ${w.secretKey}`,
        ...(licence && { 'x-rekey-license-key': licence.rawKey, 'x-rekey-machine-fingerprint': licence.machineFingerprint }),
      },
      payload,
    });
  }

  return {
    workspace,
    issueLicense,
    activate,
    register,
    feed,
    readFeed,
    download,
    patchRelease,
    setDownloadAccess,
    publicDocument,
    requestDownload,
  };
}
