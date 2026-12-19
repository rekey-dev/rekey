-- When a subscription an external billing system activated stops entitling
-- if nothing renews it. Null for every existing row: no end, as before.
ALTER TABLE "subscriptions" ADD COLUMN "access_ends_at" TIMESTAMP(3);
