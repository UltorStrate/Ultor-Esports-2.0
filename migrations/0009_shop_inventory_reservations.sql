-- ULTOR ESPORTS — Atomic inventory reservation for customer orders
-- Tracked stock is reserved when an order item is inserted. Trigger failures
-- abort the surrounding D1 batch, so an order cannot be partially created.
-- Cancelling an order releases its reservations exactly once.

PRAGMA foreign_keys = ON;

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
BEGIN
  UPDATE shop_product_variants
  SET stock_quantity = stock_quantity - NEW.quantity,
      updated_at = CURRENT_TIMESTAMP
  WHERE id = NEW.shop_variant_id
    AND track_inventory = 1;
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
  ),
  updated_at = CURRENT_TIMESTAMP
  WHERE id IN (
    SELECT DISTINCT shop_variant_id
    FROM shop_order_items
    WHERE order_id = NEW.id AND shop_variant_id IS NOT NULL
  )
  AND track_inventory = 1;
END;
