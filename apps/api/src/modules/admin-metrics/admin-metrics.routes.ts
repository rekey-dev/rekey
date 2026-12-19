/**
 * Super-admin metrics routes.
 *
 * Mounted at /api/v1/admin/metrics in app.ts. Every endpoint is GET-only and
 * gated by SUPER_ADMIN_KEY (requireSuperAdmin hook). The billing service, the
 * CLI and the MCP package call these. The deployment-wide rollups nothing in
 * Rekey calls live in modules/admin-deployment-metrics, behind a flag.
 *
 * Naming convention: noun-only routes; the verb is always GET.
 *
 * Query-string conventions across list endpoints:
 *   limit , page size (1..200, default per route)
 *   q     , free-text search across the natural identity columns (varies
 *            by resource; see each `query.q` block in the service)
 *   sort  , field name (typed per resource)
 *   order , 'asc' | 'desc' (defaults to 'desc' on time-based fields)
 *   plus per-resource filters (status / actorType / applicationId / etc.)
 */

import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { adminMetricsService } from "./admin-metrics.service.js";
import { requireSuperAdmin } from "../../middleware/admin-auth.js";
import {
  ok,
  okPage,
  okArray,
  errs,
  ref,
  type JsonSchema,
} from "../../lib/openapi.js";

/**
 * The 401/403/429 trio every `/api/v1/admin/*` route shares, `requireSuperAdmin`
 * runs as an `onRequest` hook, so these precede any route-specific failure.
 */
export const SUPER_ADMIN_ERRORS = {
  401:
    "ADMIN_AUTH_MISSING: no `Authorization: Bearer` header; or ADMIN_AUTH_INVALID: the " +
    "value does not match `SUPER_ADMIN_KEY`.",
  403: "ADMIN_IP_NOT_ALLOWED: the caller IP is outside `ADMIN_IP_ALLOWLIST`; or ADMIN_IP_UNVERIFIABLE: an allowlist is set but the caller arrived through a proxy the API cannot identify, so it has no client address to check.",
  429: "RATE_LIMITED: too many requests. Honour the `Retry-After` header.",
} as const;

/**
 * Added to `SUPER_ADMIN_ERRORS` for every endpoint that parses its own
 * querystring with zod. None of these routes declare a Fastify `querystring`
 * schema (the zod `.parse()` in the handler is the *only* validator), so a
 * bad param surfaces as a `ZodError`, the global handler's `VALIDATION_ERROR`
 * branch, not the `BAD_REQUEST` a Fastify/AJV schema failure would produce.
 */
export const LIST_QUERY_ERRORS = {
  400: "VALIDATION_ERROR: a query parameter (e.g. `sort`, `order`, `limit`) failed validation.",
  ...SUPER_ADMIN_ERRORS,
} as const;

// Response shape fragments, one per service method. Modelled from the exact
// TS return types in admin-metrics.service.ts (see the JSDoc there for the
// semantics behind each field).

export const CURRENCY_CODE = { type: "string", description: "Upper-case ISO 4217 code." } as const;

export const MrrByCurrencySchema: JsonSchema = {
  type: "array",
  description:
    "MRR per currency, never added across currencies and with no total: ACTIVE subscriptions " +
    "on recurring plans, each at its own price, a yearly price counted as a twelfth. A " +
    "subscription with no price of its own is not counted. Ordered by active subscriptions, then by code.",
  items: {
    type: "object",
    properties: {
      currency: CURRENCY_CODE,
      mrrCents: { type: "integer", description: "Smallest unit of `currency`." },
      activeSubscriptions: {
        type: "integer",
        description: "ACTIVE subscriptions on recurring plans priced in this currency.",
      },
    },
    required: ["currency", "mrrCents", "activeSubscriptions"],
  },
};

const TenantSummaryItem: JsonSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    ownerEmail: { type: "string", format: "email" },
    applicationCount: { type: "integer" },
    endUserCount: { type: "integer" },
    organizationCount: { type: "integer" },
    activeSubscriptions: { type: "integer" },
    mrrByCurrency: MrrByCurrencySchema,
    createdAt: { type: "string", format: "date-time" },
    lastActivityAt: {
      type: "string",
      format: "date-time",
      nullable: true,
      description:
        "Most recent ApiRequestLog row across the tenant's applications.",
    },
  },
  required: [
    "id",
    "name",
    "ownerEmail",
    "applicationCount",
    "endUserCount",
    "organizationCount",
    "activeSubscriptions",
    "mrrByCurrency",
    "createdAt",
    "lastActivityAt",
  ],
};

const EndUserSummaryItem: JsonSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    applicationId: { type: "string" },
    applicationSlug: { type: "string" },
    applicationName: { type: "string" },
    email: { type: "string", format: "email" },
    emailVerified: { type: "boolean" },
    role: { type: "string" },
    createdAt: { type: "string", format: "date-time" },
    lastSeenAt: {
      type: "string",
      format: "date-time",
      nullable: true,
      description:
        "Most recent RefreshToken.createdAt, a sign-in/refresh proxy.",
    },
  },
  required: [
    "id",
    "applicationId",
    "applicationSlug",
    "applicationName",
    "email",
    "emailVerified",
    "role",
    "createdAt",
    "lastSeenAt",
  ],
};

const TenantUserSummaryItem: JsonSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    email: { type: "string", format: "email" },
    name: { type: "string", nullable: true },
    emailVerified: { type: "boolean" },
    createdAt: { type: "string", format: "date-time" },
    lastSeenAt: { type: "string", format: "date-time", nullable: true },
    membershipCount: {
      type: "integer",
      description: "Number of workspaces this operator belongs to.",
    },
  },
  required: [
    "id",
    "email",
    "name",
    "emailVerified",
    "createdAt",
    "lastSeenAt",
    "membershipCount",
  ],
};

const AdminPaymentSummaryItem: JsonSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    applicationId: { type: "string" },
    applicationSlug: { type: "string" },
    endUserId: { type: "string", nullable: true },
    amount: { type: "integer", description: "Smallest unit of `currency`." },
    currency: { type: "string" },
    status: {
      type: "string",
      enum: ["PENDING", "SUCCEEDED", "FAILED", "REFUNDED", "PARTIALLY_REFUNDED"],
    },
    refundedAmount: {
      type: "integer",
      description: "The sum of this payment's refunds that have not failed, smallest unit of `currency`. 0 when nothing was refunded.",
    },
    verification: {
      type: "string",
      enum: ["verified", "unverified"],
      description: "`unverified` for a charge that was recorded and not applied: it matched no subscription, or not the price it was for. It is in no revenue figure.",
    },
    createdAt: { type: "string", format: "date-time" },
  },
  required: [
    "id",
    "applicationId",
    "applicationSlug",
    "endUserId",
    "amount",
    "currency",
    "refundedAmount",
    "verification",
    "status",
    "createdAt",
  ],
};

const AdminSubscriptionSummaryItem: JsonSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    applicationId: { type: "string" },
    applicationSlug: { type: "string" },
    endUserId: { type: "string" },
    planSlug: { type: "string" },
    planName: { type: "string" },
    status: {
      type: "string",
      enum: [
        "PENDING",
        "ACTIVE",
        "TRIALING",
        "PAST_DUE",
        "CANCELED",
        "EXPIRED",
      ],
    },
    currency: {
      type: "string",
      nullable: true,
      description:
        "The subscription's own currency, upper-case ISO 4217. Null when the subscription has " +
        "no price of its own; its plan's is never reported in its place.",
    },
    amount: {
      type: "integer",
      nullable: true,
      description:
        "What this subscription is charged per `interval`: integer, minor units of `currency` " +
        "(cents for USD, whole yen for JPY). Null when the subscription has no price of its own.",
    },
    interval: { type: "string" },
    createdAt: { type: "string", format: "date-time" },
    currentPeriodEnd: { type: "string", format: "date-time", nullable: true },
  },
  required: [
    "id",
    "applicationId",
    "applicationSlug",
    "endUserId",
    "planSlug",
    "planName",
    "status",
    "currency",
    "amount",
    "interval",
    "createdAt",
    "currentPeriodEnd",
  ],
};

const PaymentsByAppItem: JsonSchema = {
  type: "object",
  properties: {
    applicationId: { type: "string" },
    applicationSlug: { type: "string" },
    applicationName: { type: "string" },
    succeeded: { type: "integer" },
    failed: { type: "integer" },
    pending: { type: "integer" },
    refunded: { type: "integer" },
    successRate: {
      type: "number",
      nullable: true,
      description:
        "succeeded / (succeeded+failed) over the last 30 days. Null when both are zero.",
    },
    volumeByCurrency: {
      type: "array",
      description:
        "Net volume of succeeded and partly refunded payments over the last 30 days, per " +
        "currency and never added together. The currency the application reports in is first " +
        "when it has payments; the rest are ordered by number of payments, then by code.",
      items: {
        type: "object",
        properties: {
          currency: CURRENCY_CODE,
          volumeCents: { type: "integer" },
          payments: { type: "integer" },
        },
        required: ["currency", "volumeCents", "payments"],
      },
    },
  },
  required: [
    "applicationId",
    "applicationSlug",
    "applicationName",
    "succeeded",
    "failed",
    "pending",
    "refunded",
    "successRate",
    "volumeByCurrency",
  ],
};

export const Order = z.enum(["asc", "desc"]).optional();

export const Limit = z.coerce.number().int().positive().max(200).optional();

export const Offset = z.coerce.number().int().min(0).max(1_000_000).optional();

export const Q = z.string().trim().min(1).max(200).optional();

const TenantsQuery = z.object({
  limit: Limit,
  offset: Offset,
  q: Q,
  sort: z
    .enum([
      "createdAt",
      "name",
      "mrr",
      "endUserCount",
      "applicationCount",
      "lastActivityAt",
    ])
    .optional(),
  order: Order,
  /** The currency `sort=mrr` ranks in. */
  currency: z
    .string()
    .regex(/^[A-Za-z]{3}$/)
    .optional(),
});

const EndUsersQuery = z.object({
  limit: Limit,
  offset: Offset,
  q: Q,
  sort: z.enum(["createdAt", "email", "lastSeenAt"]).optional(),
  order: Order,
  applicationId: z.string().min(1).optional(),
});

const TenantUsersQuery = z.object({
  limit: Limit,
  offset: Offset,
  q: Q,
  sort: z.enum(["createdAt", "email", "lastSeenAt"]).optional(),
  order: Order,
});

const PaymentsQuery = z.object({
  limit: Limit,
  offset: Offset,
  q: Q,
  order: Order,
  sort: z.enum(["createdAt", "amount"]).optional(),
  status: z.enum(["PENDING", "SUCCEEDED", "FAILED", "REFUNDED", "PARTIALLY_REFUNDED"]).optional(),
  applicationId: z.string().min(1).optional(),
});

const SubscriptionsQuery = z.object({
  limit: Limit,
  offset: Offset,
  q: Q,
  order: Order,
  status: z
    .enum(["PENDING", "ACTIVE", "TRIALING", "PAST_DUE", "CANCELED", "EXPIRED"])
    .optional(),
  applicationId: z.string().min(1).optional(),
});

export async function adminMetricsRoutes(app: FastifyInstance): Promise<void> {
  app.addHook("onRequest", requireSuperAdmin);

  app.get(
    "/tenants",
    {
      schema: {
        tags: ["Admin · Metrics"],
        security: [{ superAdminKey: [] }],
        summary: "Per-tenant summary (searchable + sortable)",
        description:
          "`sort=mrr` orders every tenant by its MRR in ONE currency and then cuts the page, " +
          "so the first page holds the largest tenants in that currency. The currency is " +
          "`currency` when sent, else the one with the most active subscriptions on the " +
          "platform (the first entry of the overview's `mrrByCurrency`); `sortedByMrrIn` names " +
          "it. A tenant with no MRR in that currency sorts as zero, and ties fall to the id, " +
          "so paging by `offset` never repeats or skips a tenant. Amounts in other currencies " +
          "take no part in the order: they cannot be compared.",
        response: {
          200: ok(
            {
              type: "object",
              properties: {
                items: { type: "array", items: TenantSummaryItem },
                page: ref("PageMeta"),
                sortedByMrrIn: {
                  type: "string",
                  nullable: true,
                  description:
                    "The currency `sort=mrr` ranked in. Null for any other sort, and when nothing on the platform is recurring.",
                },
              },
              required: ["items", "page", "sortedByMrrIn"],
            },
            "A page of per-tenant summaries.",
          ),
          ...errs(LIST_QUERY_ERRORS),
        },
      },
    },
    async (req) => {
      const query = TenantsQuery.parse(req.query);
      return { success: true, data: await adminMetricsService.tenants(query) };
    },
  );

  app.get(
    "/end-users",
    {
      schema: {
        tags: ["Admin · Metrics"],
        security: [{ superAdminKey: [] }],
        summary: "End-users (search by email/id)",
        response: {
          200: okPage(EndUserSummaryItem, "A page of end-users."),
          ...errs(LIST_QUERY_ERRORS),
        },
      },
    },
    async (req) => {
      const query = EndUsersQuery.parse(req.query);
      return { success: true, data: await adminMetricsService.endUsers(query) };
    },
  );

  app.get(
    "/tenant-users",
    {
      schema: {
        tags: ["Admin · Metrics"],
        security: [{ superAdminKey: [] }],
        summary: "Operator accounts (search by email/name/id)",
        response: {
          200: okPage(TenantUserSummaryItem, "A page of operator accounts."),
          ...errs(LIST_QUERY_ERRORS),
        },
      },
    },
    async (req) => {
      const query = TenantUsersQuery.parse(req.query);
      return {
        success: true,
        data: await adminMetricsService.tenantUsers(query),
      };
    },
  );

  app.get(
    "/payments",
    {
      schema: {
        tags: ["Admin · Metrics"],
        security: [{ superAdminKey: [] }],
        summary: "Payments (filter by status, search by id/provider-id)",
        response: {
          200: okPage(AdminPaymentSummaryItem, "A page of payments."),
          ...errs(LIST_QUERY_ERRORS),
        },
      },
    },
    async (req) => {
      const query = PaymentsQuery.parse(req.query);
      return { success: true, data: await adminMetricsService.payments(query) };
    },
  );

  app.get(
    "/subscriptions",
    {
      schema: {
        tags: ["Admin · Metrics"],
        security: [{ superAdminKey: [] }],
        summary: "Subscriptions (filter by status)",
        response: {
          200: okPage(AdminSubscriptionSummaryItem, "A page of subscriptions."),
          ...errs(LIST_QUERY_ERRORS),
        },
      },
    },
    async (req) => {
      const query = SubscriptionsQuery.parse(req.query);
      return {
        success: true,
        data: await adminMetricsService.subscriptions(query),
      };
    },
  );

  app.get(
    "/payments-by-app",
    {
      schema: {
        tags: ["Admin · Metrics"],
        security: [{ superAdminKey: [] }],
        summary: "Payment health per application (30d)",
        description:
          "Payments aggregated by application + status over the last 30 days. Surfaces apps whose provider integration is failing.",
        response: {
          200: okArray(
            PaymentsByAppItem,
            "Top 20 applications by failed-payment count over the last 30 days. Bounded by construction, not paginated.",
          ),
          ...errs(SUPER_ADMIN_ERRORS),
        },
      },
    },
    async () => ({
      success: true,
      data: await adminMetricsService.paymentsByApp(),
    }),
  );
}
