-- A second secret that only an invitation email carries, stored hashed.
--
-- The inviter is shown an invitation's token, so the token alone proves
-- nothing about who read the invited mailbox. The mail also carries this
-- proof, which nobody else is shown. Signing up with both confirms the new
-- account's email address.
--
-- Additive: one nullable column. Every existing invitation has none, so an
-- account made from one is confirmed the way it always was.

ALTER TABLE "tenant_invitations" ADD COLUMN "mailbox_proof_hash" TEXT;
