import sqlite3
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
db = sqlite3.connect(":memory:")
db.execute("PRAGMA foreign_keys = ON")

# Apply the real repository schema in order. The first historical migration
# has a .sq1 suffix and is therefore listed explicitly.
for name in (
    "0001_initial_schema.sq1",
    "0002_better_auth.sql",
    "0003_shop.sql",
    "0004_printful_product_mapping.sql",
    "0005_shop_orders.sql",
    "0006_shop_fulfillment_split.sql",
):
    db.executescript((ROOT / "migrations" / name).read_text(encoding="utf-8"))

# Seed realistic legacy products before migration 0007 classifies fulfillment.
db.execute(
    "INSERT INTO shop_products(id,name,slug) VALUES ('manual-1','Manual','manual')"
)
db.execute(
    "INSERT INTO shop_products(id,name,slug) VALUES ('printful-1','Printful','printful')"
)
db.execute(
    """INSERT INTO shop_printful_product_map
       (shop_product_id,printful_sync_product_id,printful_product_json)
       VALUES ('printful-1',101,'{}')"""
)

for name in (
    "0007_shop_product_fulfillment_type.sql",
    "0008_shop_fulfillment_item_assignment_unique.sql",
    "0009_shop_inventory_reservations.sql",
):
    db.executescript((ROOT / "migrations" / name).read_text(encoding="utf-8"))

modes = dict(db.execute("SELECT id, fulfillment_type FROM shop_products"))
assert modes == {"manual-1": "manual", "printful-1": "printful"}, modes

# Exercise order -> fulfillment foreign keys and unique item assignment.
db.execute("""INSERT INTO shop_orders(
  id,order_number,customer_email,customer_name,subtotal_cents,total_cents,
  shipping_name,shipping_address1,shipping_city,shipping_postal_code,shipping_country_code
) VALUES ('order-1','ULT-TEST-1','test@example.com','Test',100,100,
          'Test','Street 1','Bonn','53111','DE')""")
db.execute("""INSERT INTO shop_order_items
  (id,order_id,product_name,quantity,unit_price_cents,line_total_cents)
  VALUES ('item-1','order-1','Test',1,100,100)""")
db.execute("""INSERT INTO shop_fulfillment_orders(id,order_id,fulfillment_type)
  VALUES ('fo-1','order-1','manual')""")
db.execute("""INSERT INTO shop_fulfillment_items(id,fulfillment_order_id,order_item_id,quantity)
  VALUES ('fi-1','fo-1','item-1',1)""")

try:
    db.execute("""INSERT INTO shop_fulfillment_items(id,fulfillment_order_id,order_item_id,quantity)
      VALUES ('fi-2','fo-1','item-1',1)""")
except sqlite3.IntegrityError:
    pass
else:
    raise AssertionError("Unique fulfillment assignment constraint did not reject duplicate")


# Inventory reservations are atomic with order-item creation.
db.execute("INSERT INTO shop_products(id,name,slug) VALUES ('stock-product','Stock','stock')")
db.execute("""INSERT INTO shop_product_variants
  (id,product_id,variant_name,stock_quantity,track_inventory)
  VALUES ('stock-variant','stock-product','M',5,1)""")
db.execute("""INSERT INTO shop_orders(
  id,order_number,customer_email,customer_name,subtotal_cents,total_cents,
  shipping_name,shipping_address1,shipping_city,shipping_postal_code,shipping_country_code
) VALUES ('stock-order','ULT-STOCK-1','stock@example.com','Stock',100,100,
          'Stock','Street 1','Bonn','53111','DE')""")
db.execute("""INSERT INTO shop_order_items
  (id,order_id,shop_product_id,shop_variant_id,product_name,quantity,unit_price_cents,line_total_cents)
  VALUES ('stock-item','stock-order','stock-product','stock-variant','Stock',3,100,300)""")
assert db.execute("SELECT stock_quantity FROM shop_product_variants WHERE id='stock-variant'").fetchone()[0] == 2

db.execute("""INSERT INTO shop_orders(
  id,order_number,customer_email,customer_name,subtotal_cents,total_cents,
  shipping_name,shipping_address1,shipping_city,shipping_postal_code,shipping_country_code
) VALUES ('stock-order-2','ULT-STOCK-2','stock2@example.com','Stock',100,100,
          'Stock','Street 1','Bonn','53111','DE')""")
try:
    db.execute("""INSERT INTO shop_order_items
      (id,order_id,shop_product_id,shop_variant_id,product_name,quantity,unit_price_cents,line_total_cents)
      VALUES ('stock-item-2','stock-order-2','stock-product','stock-variant','Stock',3,100,300)""")
except sqlite3.IntegrityError as exc:
    assert "SHOP_INSUFFICIENT_STOCK" in str(exc)
else:
    raise AssertionError("Insufficient inventory was not rejected")
assert db.execute("SELECT stock_quantity FROM shop_product_variants WHERE id='stock-variant'").fetchone()[0] == 2

# A variant that was not tracked at order time must not receive stock on cancellation.
db.execute("INSERT INTO shop_products(id,name,slug) VALUES ('untracked-product','Untracked','untracked')")
db.execute("""INSERT INTO shop_product_variants
  (id,product_id,variant_name,stock_quantity,track_inventory)
  VALUES ('untracked-variant','untracked-product','U',4,0)""")
db.execute("""INSERT INTO shop_orders(
  id,order_number,customer_email,customer_name,subtotal_cents,total_cents,
  shipping_name,shipping_address1,shipping_city,shipping_postal_code,shipping_country_code
) VALUES ('untracked-order','ULT-UNTRACKED','untracked@example.com','Untracked',100,100,
          'Untracked','Street 1','Bonn','53111','DE')""")
db.execute("""INSERT INTO shop_order_items
  (id,order_id,shop_product_id,shop_variant_id,product_name,quantity,unit_price_cents,line_total_cents)
  VALUES ('untracked-item','untracked-order','untracked-product','untracked-variant','Untracked',2,100,200)""")
assert db.execute("SELECT inventory_reserved FROM shop_order_items WHERE id='untracked-item'").fetchone()[0] == 0
db.execute("UPDATE shop_orders SET order_status='cancelled' WHERE id='untracked-order'")
assert db.execute("SELECT stock_quantity FROM shop_product_variants WHERE id='untracked-variant'").fetchone()[0] == 4

# A previously reserved quantity is still released if tracking is disabled later.
db.execute("UPDATE shop_product_variants SET track_inventory=0 WHERE id='stock-variant'")
db.execute("UPDATE shop_orders SET order_status='cancelled' WHERE id='stock-order'")
assert db.execute("SELECT stock_quantity FROM shop_product_variants WHERE id='stock-variant'").fetchone()[0] == 5
db.execute("UPDATE shop_orders SET order_status='cancelled' WHERE id='stock-order'")
assert db.execute("SELECT stock_quantity FROM shop_product_variants WHERE id='stock-variant'").fetchone()[0] == 5

# A mixed order reserves stock for multiple variants and releases every
# reservation exactly once when the parent order is cancelled.
# Re-enable tracking after the prior test's deliberate tracking-off scenario.
db.execute("UPDATE shop_product_variants SET track_inventory=1 WHERE id='stock-variant'")
db.execute("""INSERT INTO shop_product_variants
  (id,product_id,variant_name,stock_quantity,track_inventory)
  VALUES ('stock-variant-l','stock-product','L',7,1)""")
db.execute("""INSERT INTO shop_orders(
  id,order_number,customer_email,customer_name,subtotal_cents,total_cents,
  shipping_name,shipping_address1,shipping_city,shipping_postal_code,shipping_country_code
) VALUES ('mixed-stock-order','ULT-STOCK-MIX','mixed@example.com','Mixed',500,500,
          'Mixed','Street 1','Bonn','53111','DE')""")
db.executemany("""INSERT INTO shop_order_items
  (id,order_id,shop_product_id,shop_variant_id,product_name,quantity,unit_price_cents,line_total_cents)
  VALUES (?, 'mixed-stock-order','stock-product',?,'Stock',?,100,?)""", [
    ('mixed-stock-item-m', 'stock-variant', 1, 100),
    ('mixed-stock-item-l', 'stock-variant-l', 2, 200),
])
assert db.execute("SELECT stock_quantity FROM shop_product_variants WHERE id='stock-variant'").fetchone()[0] == 4
assert db.execute("SELECT stock_quantity FROM shop_product_variants WHERE id='stock-variant-l'").fetchone()[0] == 5
db.execute("UPDATE shop_orders SET order_status='cancelled' WHERE id='mixed-stock-order'")
assert db.execute("SELECT stock_quantity FROM shop_product_variants WHERE id='stock-variant'").fetchone()[0] == 5
assert db.execute("SELECT stock_quantity FROM shop_product_variants WHERE id='stock-variant-l'").fetchone()[0] == 7
db.execute("UPDATE shop_orders SET order_status='cancelled' WHERE id='mixed-stock-order'")
assert db.execute("SELECT stock_quantity FROM shop_product_variants WHERE id='stock-variant'").fetchone()[0] == 5
assert db.execute("SELECT stock_quantity FROM shop_product_variants WHERE id='stock-variant-l'").fetchone()[0] == 7


# Parent fulfillment status aggregation uses the same SQL CASE logic as orders-api.
db.execute("CREATE TEMP TABLE test_fulfillment_status (status TEXT NOT NULL)")
def aggregate_status(statuses):
    db.execute("DELETE FROM test_fulfillment_status")
    db.executemany("INSERT INTO test_fulfillment_status(status) VALUES (?)", [(s,) for s in statuses])
    return db.execute("""
      SELECT CASE
        WHEN SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) > 0 THEN 'failed'
        WHEN COUNT(*) > 0 AND SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) = COUNT(*) THEN 'cancelled'
        WHEN COUNT(*) > 0 AND SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) = COUNT(*) THEN 'delivered'
        WHEN COUNT(*) > 0 AND SUM(CASE WHEN status IN ('shipped','delivered','cancelled') THEN 1 ELSE 0 END) = COUNT(*) AND SUM(CASE WHEN status IN ('shipped','delivered') THEN 1 ELSE 0 END) > 0 THEN 'shipped'
        WHEN SUM(CASE WHEN status IN ('in_production','ready_to_ship') THEN 1 ELSE 0 END) > 0 THEN 'in_production'
        WHEN SUM(CASE WHEN status = 'submitted' THEN 1 ELSE 0 END) > 0 THEN 'submitted'
        ELSE 'queued'
      END FROM test_fulfillment_status
    """).fetchone()[0]

assert aggregate_status(["awaiting_supplier", "queued"]) == "queued"
assert aggregate_status(["shipped", "delivered"]) == "shipped"
assert aggregate_status(["delivered", "delivered"]) == "delivered"
assert aggregate_status(["cancelled", "cancelled"]) == "cancelled"
assert aggregate_status(["cancelled", "shipped"]) == "shipped"
assert aggregate_status(["submitted", "in_production"]) == "in_production"
assert aggregate_status(["delivered", "failed"]) == "failed"

db.execute("DELETE FROM shop_orders WHERE id='order-1'")
assert db.execute("SELECT COUNT(*) FROM shop_fulfillment_orders").fetchone()[0] == 0
assert db.execute("SELECT COUNT(*) FROM shop_fulfillment_items").fetchone()[0] == 0
assert db.execute("PRAGMA foreign_key_check").fetchall() == []
print("Full migration chain OK: real schema, fulfillment classification, unique assignment, cascade delete.")
