-- ULTOR ESPORTS — Atomic inventory reservation for customer orders
-- Tracked stock is reserved when an order item is inserted. Trigger failures
-- abort the surrounding D1 batch, so an order cannot be partially created.
-- Only rows marked as reserved are restored on cancellation.

PRAGMA foreign_keys = ON;

-- Persist whether this specific order item actually reserved stock. This
-- prevents cancellation from adding stock for untracked variants or orders.
ALTER TABLE shop_order_items
ADD COLUMN inventory_reserved INTEGER NOT NULL DEFAULT 0
CHECK (inventory_reserved IN (0, 1));

CREATE TRIGGER IF NOT EXISTS trg_shop_order_item_stock_guard
BEFORE INSERT ON shop_order_items
WHEN NEW.shop_variant_id IS NOT NULL
 AND EXISTS (
   SELECT 1 FROM shop_product_variants v
   WHERE v.id = NEW.shop_variant_id
     AND v.track_inventory = 1
     AND v.stock_quantity < NEW.quantity
 )
BEGIN
  SELECT RAISE(ABORT, 'SHOP_INSUFFICIENT_STOCK');
END;

CREATE TRIGGER IF NOT EXISTS trg_shop_order_item_stock_reserve
AFTER INSERT ON shop_order_items
WHEN NEW.shop_variant_id IS NOT NULL
 AND EXISTS (
   SELECT 1 FROM shop_product_variants v
   WHERE v.id = NEW.shop_variant_id AND v.track_inventory = 1
 )
BEGIN
  UPDATE shop_product_variants
  SET stock_quantity = stock_quantity - NEW.quantity,
      updated_at = CURRENT_TIMESTAMP
  WHERE id = NEW.shop_variant_id
    AND track_inventory = 1;

  UPDATE shop_order_items
  SET inventory_reserved = 1
  WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_shop_order_cancel_release_stock
AFTER UPDATE OF order_status ON shop_orders
WHEN OLD.order_status <> 'cancelled'
 AND NEW.order_status = 'cancelled'
BEGIN
  UPDATE shop_product_variants
  SET stock_quantity = stock_quantity + (
    SELECT COALESCE(SUM(oi.quantity), 0)
    FROM shop_order_items oi
    WHERE oi.order_id = NEW.id
      AND oi.shop_variant_id = shop_product_variants.id
      AND oi.inventory_reserved = 1
  ),
  updated_at = CURRENT_TIMESTAMP
  WHERE id IN (
    SELECT DISTINCT shop_variant_id
    FROM shop_order_items
    WHERE order_id = NEW.id
      AND shop_variant_id IS NOT NULL
      AND inventory_reserved = 1
  );

  UPDATE shop_order_items
  SET inventory_reserved = 0
  WHERE order_id = NEW.id AND inventory_reserved = 1;
END;
