-- ULTOR ESPORTS — Product fulfillment type
-- Products created in the CMS default to manual fulfillment.
-- Products already linked to Printful are marked automatically.

ALTER TABLE shop_products
ADD COLUMN fulfillment_type TEXT NOT NULL DEFAULT 'manual'
CHECK (fulfillment_type IN ('manual', 'printful'));

UPDATE shop_products
SET fulfillment_type = 'printful',
    updated_at = CURRENT_TIMESTAMP
WHERE id IN (
  SELECT shop_product_id
  FROM shop_printful_product_map
);
