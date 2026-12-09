-- 002_cleanup.sql
-- Run AFTER the new backend is in place (nothing uses these anymore).

BEGIN;

-- No Amharic labels
ALTER TABLE categories DROP COLUMN IF EXISTS name_am;

-- The global auction window is retired: every item has its own start_at / end_at
DROP TABLE IF EXISTS auction_settings;

COMMIT;