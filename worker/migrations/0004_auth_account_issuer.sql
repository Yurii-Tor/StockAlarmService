-- Better Auth 1.7 resolves linked identities by (issuer, account_id).
--
-- Existing accounts were written before `issuer` was part of the model.
-- Preserve their Google and credential identities using Better Auth's
-- canonical issuer values, then protect the same key Better Auth queries.

ALTER TABLE `accounts` ADD COLUMN `issuer` text NOT NULL DEFAULT '';
--> statement-breakpoint
UPDATE `accounts`
SET `issuer` = CASE
  WHEN `provider_id` = 'google' THEN 'https://accounts.google.com'
  WHEN `provider_id` = 'credential' THEN 'local:credential'
  ELSE 'local:oauth:' || `provider_id`
END
WHERE `issuer` = '';
--> statement-breakpoint
CREATE UNIQUE INDEX `ux_accounts_issuer_account` ON `accounts` (`issuer`, `account_id`);
