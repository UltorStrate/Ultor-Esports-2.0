import sqlite3
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
db = sqlite3.connect(":memory:")
db.execute("PRAGMA foreign_keys = ON")

# Minimal schema representing tables owned by earlier migrations.
db.executescript("""
CREATE TABLE users (id TEXT PRIMARY KEY);
CREATE TABLE permissions (id TEXT PRIMARY KEY, name TEXT UNIQUE, description TEXT);
CREATE TABLE shop_products (
  id TEXT PRIMARY KEY, name TEXT, slug TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE shop_product_variants (
  id TEXT PRIMARY KEY, product_id TEXT REFERENCES shop_products(id)
);
CREATE TABLE shop_printful_product_map (
  shop_product_id TEXT PRIMARY KEY REFERENCES shop_products(id),
  printful_sync_product_id INTEGER UNIQUE,
  printful_external_id TEXT,
  printful_product_json TEXT NOT NULL,
  imported_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE shop_order_items (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  shop_product_id TEXT,
  shop_variant_id TEXT,
  printful_sync_variant_id INTEGER,
  product_name TEXT NOT NULL,
  variant_name TEXT,
  sku TEXT,
  quantity INTEGER NOT NULL,
  unit_price_cents INTEGER NOT NULL,
  line_total_cents INTEGER NOT NULL,
  product_snapshot_json TEXT,
  variant_snapshot_json TEXT
);
CREATE TABLE shop_orders (id TEXT PRIMARY KEY);
""")

db.execute("INSERT INTO shop_products(id,name,slug) VALUES ('manual-1','Manual','manual')")
db.execute("INSERT INTO shop_products(id,name,slug) VALUES ('printful-1','Printful','printful')")
db.execute("""INSERT INTO shop_printful_product_map
  (shop_product_id,printful_sync_product_id,printful_product_json)
  VALUES ('printful-1',101,'{}')""")

for name in (
    "0006_shop_fulfillment_split.sql",
    "0007_shop_product_fulfillment_type.sql",
    "0008_shop_fulfillment_item_assignment_unique.sql",
):
    db.executescript((ROOT / "migrations" / name).read_text(encoding="utf-8"))

modes = dict(db.execute("SELECT id, fulfillment_type FROM shop_products"))
assert modes == {"manual-1": "manual", "printful-1": "printful"}, modes

db.execute("INSERT INTO shop_orders(id) VALUES ('order-1')")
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

db.execute("DELETE FROM shop_orders WHERE id='order-1'")
assert db.execute("SELECT COUNT(*) FROM shop_fulfillment_orders").fetchone()[0] == 0
assert db.execute("SELECT COUNT(*) FROM shop_fulfillment_items").fetchone()[0] == 0
print("Fulfillment migrations OK: product defaults/mapping, unique assignment, cascade delete.")
