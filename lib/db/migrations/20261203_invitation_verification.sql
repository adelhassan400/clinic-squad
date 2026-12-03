-- Invitation email-verification hardening.
-- Run on the production database BEFORE deploying the version that uses these columns.
-- Additive only: no existing row is modified or deleted.
--
-- invitations: raw invite tokens stop being stored. New invitations keep only a
-- SHA-256 hash; legacy rows keep their raw token (lookups try the hash first,
-- then the legacy raw value) and age out with their 7-day expiry.
ALTER TABLE invitations ADD COLUMN IF NOT EXISTS token_hash text;
CREATE UNIQUE INDEX IF NOT EXISTS invitations_token_hash_idx
  ON invitations (token_hash) WHERE token_hash IS NOT NULL;
ALTER TABLE invitations ALTER COLUMN token DROP NOT NULL;

-- email_verification_tokens: a token can now also target a pending invitation
-- (invitation_id + email) instead of an existing user account.
ALTER TABLE email_verification_tokens ADD COLUMN IF NOT EXISTS invitation_id text;
ALTER TABLE email_verification_tokens ADD COLUMN IF NOT EXISTS email text;
ALTER TABLE email_verification_tokens ALTER COLUMN user_id DROP NOT NULL;
