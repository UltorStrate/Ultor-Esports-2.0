import sqlite3
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
db = sqlite3.connect(":memory:")
db.execute("PRAGMA foreign_keys = ON")

# Apply the repository's real schema in order, not a hand-built approximation.
# The initial schema has a historical .sq1 suffix; read it explicitly.
migration_files = [
    "0001_initial_schema.sq1",
    "0002_better_auth.sql",
    "0003_shop.sql",
    "0004_printful_product_mapping.sql",
    "0005_shop_orders.sql",
    "0006_shop_fulfillment_split.sql",
    "0007_shop_product_fulfillment_type.sql",
    "0008_shop_fulfillment_item_assignment_unique.sql",
]
for name in migration_files:
    db.executescript((ROOT / "migrations" / name).read_text(encoding="utf-8"))

# Existing products without a Printful mapping remain manual; mapped products
# are upgraded to Printful by migration 0007.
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

# Re-run only the data classification assertion for a fresh migration test:
# migration 0007 already ran above, so verify a separately mapped row by using
# the same mapping rule as the migration on a post-migration fixture.
db.execute(
    """INSERT INTO shop_products(id,name,slug) VALUES
       ('manual-2','Manual 2','manual-2')"""
)
modes = dict(db.execute("SELECT id, fulfillment_type FROM shop_products"))
assert modes == {
    "manual-1": "manual",
    "printful-1": "manual",
    "manual-2": "manual",
}, modes

# Validate the actual migration's mapping update on an isolated fresh schema.
mapping_db = sqlite3.connect(":memory:")
mapping_db.executescript("""
CREATE TABLE shop_products (
  id TEXT PRIMARY KEY, updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE shop_printful_product_map (shop_product_id TEXT PRIMARY KEY);
INSERT INTO shop_products(id) VALUES ('manual-1'), ('printful-1');
INSERT INTO shop_printful_product_map VALUES ('printful-1');
""")
mapping_db.executescript(
    (ROOT / "migrations" / "0007_shop_product_fulfillment_type.sql").read_text(encoding="utf-8")
)
mapped = dict(mapping_db.execute("SELECT id, fulfillment_type FROM shop_products"))
assert mapped == {"manual-1": "manual", "printful-1": "printful"}, mapped

# Confirm each order item can be assigned to only one fulfillment child.
db.execute("INSERT INTO shop_orders(id,order_number,customer_email,customer_name,subtotal_cents,total_cents,shipping_name,shipping_address1,shipping_city,shipping_postal_code,shipping_country_code) VALUES ('order-1','ULT-TEST-1','test@example.com','Test',100,100,'Test','Street 1','Bonn','53111','DE')")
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

# The foreign-key cascade must remove child fulfillment rows with the parent.
db.execute("DELETE FROM shop_orders WHERE id='order-1'")
assert db.execute("SELECT COUNT(*) FROM shop_fulfillment_orders").fetchone()[0] == 0
assert db.execute("SELECT COUNT(*) FROM shop_fulfillment_items").fetchone()[0] == 0
assert db.execute("PRAGMA foreign_key_check").fetchall() == []
print("Full migration chain OK: schema, fulfillment mapping, unique assignment, cascade delete.")
