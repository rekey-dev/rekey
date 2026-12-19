/** The wire shape of `GET /tenant/applications/:id/release-overview`. */

export const RELEASE_OVERVIEW_JSON_SCHEMA = {
  type: 'object',
  required: ['newest', 'drafts', 'storage', 'manifestMirror'],
  properties: {
    newest: {
      type: 'array',
      description: 'The newest published version on each channel and platform.',
      items: {
        type: 'object',
        required: ['channel', 'platform', 'version', 'rolloutPercentage', 'fullRolloutVersion', 'publishedVersions'],
        properties: {
          channel: { type: 'string' },
          platform: { type: 'string' },
          version: { type: 'string' },
          rolloutPercentage: { type: 'integer', description: 'Below 100: `version` is on a staged rollout.' },
          fullRolloutVersion: {
            type: 'string',
            nullable: true,
            description: 'The newest version at 100, which installs outside the rollout are offered. Null when there is none: they are offered nothing.',
          },
          publishedVersions: { type: 'integer', description: 'How many versions are published on this channel and platform.' },
        },
      },
    },
    drafts: { type: 'integer', description: 'Releases waiting to be published.' },
    storage: {
      type: 'object',
      required: [
        'uploads',
        'uploadProven',
        'usedBytes',
        'maxApplicationBytes',
        'maxFileBytes',
        'applicationLimitBytes',
        'applicationLimitSource',
        'ownLimitBytes',
        'remainingBytes',
        'binding',
      ],
      properties: {
        uploads: {
          type: 'string',
          nullable: true,
          enum: ['MANAGED', 'OWN', null],
          description:
            "Where an upload goes. `OWN`: the Application's own bucket. `MANAGED`: the deployment's. Null: " +
            'uploads are not available, register releases with an `artifactUrl`.',
        },
        uploadProven: {
          type: 'boolean',
          description:
            'An upload is known to work: always for `MANAGED`, and for `OWN` once a file uploaded with the ' +
            'current key has passed its check. False for an own bucket whose key may be read-only.',
        },
        usedBytes: {
          type: 'integer',
          description: 'Bytes this Application holds in the managed bucket, counting uploads no release names yet, which free themselves after a day.',
        },
        maxApplicationBytes: {
          type: 'integer',
          nullable: true,
          description: "The deployment's ceiling for any one Application. Null when there is no managed bucket.",
        },
        maxFileBytes: { type: 'integer', description: 'The largest single upload.' },
        applicationLimitBytes: {
          type: 'integer',
          nullable: true,
          description:
            "The most this Application may hold: the lower of the deployment's ceiling and its own limit. Null when there is no managed bucket.",
        },
        applicationLimitSource: {
          type: 'string',
          nullable: true,
          enum: ['DEPLOYMENT', 'APPLICATION', null],
          description: "Which of the two `applicationLimitBytes` is: the deployment's ceiling, or the limit a workspace owner set for this Application.",
        },
        ownLimitBytes: {
          type: 'integer',
          nullable: true,
          description: 'The limit a workspace owner set for this Application with `PUT /release-storage-limit`. Null when none is set.',
        },
        workspaceLimitBytes: {
          type: 'integer',
          nullable: true,
          description:
            'The most the whole workspace may hold, across its Applications. Null when the workspace has no limit of its own. ' +
            'Absent for a MEMBER: it is a workspace-wide figure, like `GET /tenant/workspace/limits`.',
        },
        workspaceRemainingBytes: {
          type: 'integer',
          nullable: true,
          description: 'Bytes the workspace has left under `workspaceLimitBytes`, never below zero. Null when it has no limit. Absent for a MEMBER.',
        },
        remainingBytes: {
          type: 'integer',
          nullable: true,
          description:
            'Bytes one more upload may add: the lower of what the Application and the workspace have left. A file must also fit `maxFileBytes`. Null when there is no managed bucket.',
        },
        binding: {
          type: 'string',
          nullable: true,
          enum: ['APPLICATION', 'WORKSPACE', null],
          description: 'The limit that runs out first, and so the one `remainingBytes` comes from.',
        },
      },
    },
    manifestMirror: {
      type: 'object',
      nullable: true,
      description: 'The public copies of the manifest and changelog. Null when the deployment has no manifest bucket.',
      required: ['refreshMinutes', 'targets'],
      properties: {
        refreshMinutes: {
          type: 'integer',
          description:
            'A copy older than this is signed again by a pass that runs every minute, so a healthy copy is ' +
            'at most a few minutes older. Give a verifier a `maxAgeSeconds` of at least twice this.',
        },
        targets: {
          type: 'array',
          items: {
            type: 'object',
            required: ['channel', 'platform', 'manifestUrl', 'changelogUrl', 'writtenAt', 'outOfDate', 'error'],
            properties: {
              channel: { type: 'string' },
              platform: { type: 'string' },
              manifestUrl: { type: 'string' },
              changelogUrl: { type: 'string' },
              writtenAt: { type: 'string', format: 'date-time', nullable: true },
              outOfDate: { type: 'boolean', description: 'The last write failed, so the copy does not match the releases. It is retried every minute.' },
              error: { type: 'string', nullable: true },
            },
          },
        },
      },
    },
  },
} as const;
