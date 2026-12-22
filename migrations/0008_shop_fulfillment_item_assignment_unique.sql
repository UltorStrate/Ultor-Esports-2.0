-- ULTOR ESPORTS — Ensure each order item belongs to one fulfillment order.
-- Kept as a separate migration so environments that already applied 0006
-- receive this constraint as well. Safe on fresh installs where 0006 already
-- created the index.

CREATE UNIQUE INDEX IF NOT EXISTS uq_shop_fulfillment_items_order_item
  ON shop_fulfillment_items(order_item_id);
