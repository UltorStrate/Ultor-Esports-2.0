-- ULTOR ESPORTS — Fulfillment split foundation
-- Additive migration: keeps existing orders and Printful mappings intact.
-- One customer order may contain multiple fulfillment orders (Printful/manual).

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS shop_fulfillment_orders (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  fulfillment_type TEXT NOT NULL
    CHECK (fulfillment_type IN ('printful', 'manual')),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN (
      'queued',
      'awaiting_supplier',
      'submitted',
      'in_production',
      'ready_to_ship',
      'shipped',
      'delivered',
      'failed',
      'cancelled'
    )),
  provider_name TEXT,
  provider_order_reference TEXT,
  provider_external_id TEXT,
  tracking_number TEXT,
  tracking_url TEXT,
  shipping_carrier TEXT,
  provider_cost_cents INTEGER
    CHECK (provider_cost_cents IS NULL OR provider_cost_cents >= 0),
  currency TEXT NOT NULL DEFAULT 'EUR',
  internal_note TEXT,
  last_error TEXT,
  submitted_at TEXT,
  shipped_at TEXT,
  delivered_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (order_id)
    REFERENCES shop_orders(id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_shop_fulfillment_orders_order
  ON shop_fulfillment_orders(order_id, created_at);

CREATE INDEX IF NOT EXISTS idx_shop_fulfillment_orders_status
  ON shop_fulfillment_orders(status, fulfillment_type);

CREATE INDEX IF NOT EXISTS idx_shop_fulfillment_orders_provider_ref
  ON shop_fulfillment_orders(provider_name, provider_order_reference);

CREATE TABLE IF NOT EXISTS shop_fulfillment_items (
  id TEXT PRIMARY KEY,
  fulfillment_order_id TEXT NOT NULL,
  order_item_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (fulfillment_order_id)
    REFERENCES shop_fulfillment_orders(id)
    ON DELETE CASCADE,
  FOREIGN KEY (order_item_id)
    REFERENCES shop_order_items(id)
    ON DELETE CASCADE,
  UNIQUE (fulfillment_order_id, order_item_id)
);

-- Each customer order item belongs to exactly one fulfillment child order.
-- The composite UNIQUE above prevents duplicates inside one child; this index
-- also prevents the same order item from being assigned to both manual and Printful.
CREATE UNIQUE INDEX IF NOT EXISTS uq_shop_fulfillment_items_order_item
  ON shop_fulfillment_items(order_item_id);

CREATE INDEX IF NOT EXISTS idx_shop_fulfillment_items_order_item
  ON shop_fulfillment_items(order_item_id);

-- Keep a complete audit trail for status and supplier changes.
CREATE TABLE IF NOT EXISTS shop_fulfillment_events (
  id TEXT PRIMARY KEY,
  fulfillment_order_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  message TEXT NOT NULL,
  details_json TEXT,
  actor_user_id TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (fulfillment_order_id)
    REFERENCES shop_fulfillment_orders(id)
    ON DELETE CASCADE,
  FOREIGN KEY (actor_user_id)
    REFERENCES users(id)
    ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_shop_fulfillment_events_order
  ON shop_fulfillment_events(fulfillment_order_id, created_at DESC);

-- Dedicated permission for supplier/fulfillment operations.
INSERT OR IGNORE INTO permissions (id, name, description)
VALUES
  ('p34', 'shop.fulfillment.manage', 'Fulfillment-Aufträge und Herstellerabwicklung verwalten');
