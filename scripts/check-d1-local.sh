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
result="$(npx wrangler@4 d1 execute "$DB_NAME" --local --command="
  SELECT
    (SELECT COUNT(*) FROM pragma_table_info('shop_order_items') WHERE name = 'inventory_reserved') AS inventory_reserved_column,
    (SELECT COUNT(*) FROM pragma_table_info('shop_products') WHERE name = 'fulfillment_type') AS fulfillment_type_column,
    (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_shop_order_item_stock_reserve') AS stock_reservation_trigger;
")"
printf '%s\n' "$result"
for expected in inventory_reserved_column fulfillment_type_column stock_reservation_trigger; do
  if ! printf '%s' "$result" | grep -q "$expected"; then
    echo "Missing expected D1 schema result: $expected" >&2
    exit 1
  fi
done
if ! printf '%s' "$result" | grep -Eq '(^|[^0-9])1([^0-9]|$)'; then
  echo "D1 schema verification did not return expected count values." >&2
  exit 1
fi

echo "Local D1 migration smoke test passed."
