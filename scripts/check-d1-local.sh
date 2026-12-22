#!/usr/bin/env bash
set -euo pipefail

# Run the complete schema chain through Wrangler's local D1 engine.
# This uses an isolated local database in CI; it never contacts production.
DB_NAME="ultor-cms"

apply() {
  local file="$1"
  echo "Applying $file to isolated local D1..."
  npx wrangler@4 d1 execute "$DB_NAME" --local --file="$file"
}

apply migrations/0001_initial_schema.sq1
apply migrations/0002_better_auth.sql
apply migrations/0003_shop.sql
apply migrations/0004_printful_product_mapping.sql
apply migrations/0005_shop_orders.sql
apply migrations/0006_shop_fulfillment_split.sql
apply migrations/0007_shop_product_fulfillment_type.sql
apply migrations/0008_shop_fulfillment_item_assignment_unique.sql
apply migrations/0009_shop_inventory_reservations.sql

echo "Verifying critical D1 schema objects..."
npx wrangler@4 d1 execute "$DB_NAME" --local --command="
  SELECT CASE WHEN COUNT(*) = 1 THEN 'OK' ELSE RAISE(ABORT, 'missing inventory_reserved') END
  FROM pragma_table_info('shop_order_items')
  WHERE name = 'inventory_reserved';
  SELECT CASE WHEN COUNT(*) = 1 THEN 'OK' ELSE RAISE(ABORT, 'missing fulfillment_type') END
  FROM pragma_table_info('shop_products')
  WHERE name = 'fulfillment_type';
  SELECT CASE WHEN COUNT(*) = 1 THEN 'OK' ELSE RAISE(ABORT, 'missing stock trigger') END
  FROM sqlite_master
  WHERE type = 'trigger' AND name = 'trg_shop_order_item_stock_reserve';
"
echo "Local D1 migration smoke test passed."
