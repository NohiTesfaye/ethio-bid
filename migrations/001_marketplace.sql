-- 001_marketplace.sql
-- Paintings auction  ->  multi-category Ethiopian marketplace
-- Run on the ethio_auction database (a COPY of painting_auction).
-- WARNING: wipes users, bids and paintings. Keeps admins.

-- Needed on Windows: psql defaults to WIN1252, but this file has Amharic (UTF-8)
SET client_encoding = 'UTF8';

BEGIN;

-- 1. Wipe old event data (keep admins)
TRUNCATE bids, paintings, users RESTART IDENTITY CASCADE;

-- 2. Drop views that reference the old column names
DROP VIEW IF EXISTS user_bid_rankings;
DROP VIEW IF EXISTS painting_current_bids;

-- 3. Categories
CREATE TABLE categories (
  id          SERIAL PRIMARY KEY,
  name        VARCHAR(100) NOT NULL,
  name_am     VARCHAR(100),
  slug        VARCHAR(100) NOT NULL UNIQUE,
  sort_order  INTEGER DEFAULT 0,
  is_active   BOOLEAN DEFAULT TRUE
);

INSERT INTO categories (name, name_am, slug, sort_order) VALUES
  ('Mobile Phones',     'ሞባይል ስልኮች',          'mobile-phones', 1),
  ('Laptops',           'ላፕቶፖች',               'laptops',       2),
  ('Desktops',          'ዴስክቶፕ ኮምፒውተሮች',     'desktops',      3),
  ('Cars',              'መኪናዎች',               'cars',          4),
  ('Other Electronics', 'ሌሎች የኤሌክትሮኒክስ እቃዎች', 'other-electronics', 5);

-- 4. Users: seller application + approval
ALTER TABLE users
  ADD COLUMN seller_status      VARCHAR(20) NOT NULL DEFAULT 'none',
  ADD COLUMN seller_applied_at  TIMESTAMPTZ,
  ADD COLUMN seller_approved_at TIMESTAMPTZ,
  ADD CONSTRAINT users_seller_status_check
    CHECK (seller_status IN ('none', 'pending', 'approved', 'rejected'));

-- 5. paintings -> items
ALTER TABLE paintings RENAME TO items;
ALTER TABLE items RENAME COLUMN painting_name TO title;
ALTER TABLE items RENAME COLUMN artist_name   TO brand;
ALTER TABLE items ALTER COLUMN brand DROP NOT NULL;
ALTER TABLE items ALTER COLUMN base_price TYPE NUMERIC(14,2);

ALTER TABLE items
  ADD COLUMN category_id    INTEGER NOT NULL REFERENCES categories(id),
  ADD COLUMN description    TEXT,
  ADD COLUMN condition      VARCHAR(20) NOT NULL DEFAULT 'used',
  ADD COLUMN images         JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN attributes     JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN min_increment  NUMERIC(14,2) NOT NULL DEFAULT 100,
  ADD COLUMN location       VARCHAR(100),
  ADD COLUMN seller_id      INTEGER REFERENCES users(id) ON DELETE SET NULL, -- NULL = listed by admin
  ADD COLUMN start_at       TIMESTAMPTZ NOT NULL,
  ADD COLUMN end_at         TIMESTAMPTZ NOT NULL,
  ADD CONSTRAINT items_condition_check
    CHECK (condition IN ('new', 'used', 'refurbished')),
  ADD CONSTRAINT items_window_check
    CHECK (end_at > start_at),
  ADD CONSTRAINT items_min_increment_check
    CHECK (min_increment > 0);

-- Safe default: anything inserted without an explicit status needs admin review
ALTER TABLE items DROP CONSTRAINT paintings_status_check;
ALTER TABLE items ALTER COLUMN status SET DEFAULT 'pending_review';
ALTER TABLE items ADD CONSTRAINT items_status_check
  CHECK (status IN ('pending_review', 'active', 'ended', 'sold', 'rejected', 'cancelled'));

CREATE INDEX idx_items_category   ON items (category_id);
CREATE INDEX idx_items_status_end ON items (status, end_at);
CREATE INDEX idx_items_seller     ON items (seller_id);
ALTER INDEX idx_paintings_status RENAME TO idx_items_status;

-- 6. bids: painting_id -> item_id, bigger amounts
ALTER TABLE bids RENAME COLUMN painting_id TO item_id;
ALTER TABLE bids ALTER COLUMN bid_amount TYPE NUMERIC(14,2);
ALTER INDEX idx_bids_painting_id RENAME TO idx_bids_item_id;

-- 7. Views, rebuilt for items
CREATE VIEW user_bid_rankings AS
  SELECT b.id AS bid_id,
         b.item_id,
         b.user_id,
         b.bid_amount,
         b.bid_time,
         rank() OVER (PARTITION BY b.item_id ORDER BY b.bid_amount DESC, b.bid_time) AS rank
    FROM bids b
   WHERE b.status = 'active';

CREATE VIEW item_current_bids AS
  SELECT i.id AS item_id,
         i.title,
         i.brand,
         i.category_id,
         i.base_price,
         i.image_url,
         i.status,
         i.start_at,
         i.end_at,
         COALESCE(max(b.bid_amount), i.base_price) AS current_price,
         count(b.id) AS total_bids
    FROM items i
    LEFT JOIN bids b ON i.id = b.item_id AND b.status = 'active'
   GROUP BY i.id;

COMMIT;