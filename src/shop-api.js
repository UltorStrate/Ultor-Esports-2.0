









function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store" }
  });
}

async function getUser(request, env, auth) {
  const session = await auth.api.getSession({
    headers: request.headers
  });

  if (!session?.user) {
    return { error: json({ error: "Nicht angemeldet" }, 401) };
  }

  const user = await env.DB.prepare(`
    SELECT id, name, email, status, is_owner
    FROM users
    WHERE id = ?
  `).bind(session.user.id).first();

  if (!user || user.status !== "approved") {
    return { error: json({ error: "Zugriff nicht freigegeben" }, 403) };
  }

  const result = await env.DB.prepare(`
    SELECT p.name
    FROM user_permissions up
    JOIN permissions p ON p.id = up.permission_id
    WHERE up.user_id = ?
  `).bind(user.id).all();

  return {
    user,
    permissions: user.is_owner === 1
      ? ["*"]
      : result.results.map(row => row.name)
  };
}

function can(current, permission) {
  return current.user.is_owner === 1 ||
    current.permissions.includes("*") ||
    current.permissions.includes(permission);
}

async function audit(env, userId, action, entityId, details = null) {
  await env.DB.prepare(`
    INSERT INTO audit_logs (
      id, user_id, action, entity_type, entity_id, details
    )
    VALUES (?, ?, ?, 'shop', ?, ?)
  `).bind(
    crypto.randomUUID(),
    userId,
    action,
    entityId,
    details ? JSON.stringify(details) : null
  ).run();
}

async function readBody(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function validText(value, maxLength, required = false) {
  if (value === undefined || value === null) {
    return !required;
  }

  return typeof value === "string" &&
    (!required || Boolean(value.trim())) &&
    value.length <= maxLength;
}

function validPrice(value) {
  return value === null ||
    value === undefined ||
    (Number.isInteger(value) && value >= 0);
}

function slugify(value) {
  return value
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function validId(value) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 100;
}

const HOMEPAGE_CATEGORY_SLOTS = [
  "teamwear",
  "apparel",
  "accessories",
  "limited_editions"
];

function validHomepageSlot(value) {
  return value === null || value === "" ||
    (typeof value === "string" && HOMEPAGE_CATEGORY_SLOTS.includes(value));
}

function homepageSlotLabelForError(slot) {
  return ({
    teamwear: "Teamwear-Kachel",
    apparel: "Apparel-Kachel",
    accessories: "Accessories-Kachel",
    limited_editions: "Limited Editions-Kachel"
  })[slot] || "Startseiten-Kachel";
}

// =========================================
// KATEGORIEN
// =========================================

function validateCategory(body, partial = false) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return "Ungültige Anfrage.";
  }

  if (!partial || body.name !== undefined) {
    if (!validText(body.name, 120, true)) {
      return "Der Kategoriename muss zwischen 1 und 120 Zeichen lang sein.";
    }
  }

  if (body.description !== undefined &&
      !validText(body.description, 2000)) {
    return "Die Beschreibung darf maximal 2.000 Zeichen enthalten.";
  }

  if (body.parent_id !== undefined &&
      body.parent_id !== null &&
      !validId(body.parent_id)) {
    return "Ungültige übergeordnete Kategorie.";
  }

  if (body.sort_order !== undefined &&
      !Number.isInteger(body.sort_order)) {
    return "Ungültige Sortierung.";
  }

  if (body.status !== undefined &&
      !["active", "inactive"].includes(body.status)) {
    return "Ungültiger Kategorienstatus.";
  }

  if (body.homepage_slot !== undefined && !validHomepageSlot(body.homepage_slot)) {
    return "Ungültige Startseiten-Kachel. Bitte Teamwear, Apparel, Accessories, Limited Editions oder keine Zuordnung wählen.";
  }

  return null;
}

async function createCategory(request, env, current) {
  if (!can(current, "shop.categories.manage")) {
    return json({ error: "Keine Berechtigung zum Verwalten von Kategorien." }, 403);
  }

  const body = await readBody(request);
  const error = validateCategory(body);

  if (error) return json({ error }, 400);

  const id = crypto.randomUUID();
  const slug = slugify(body.slug || body.name);
  const homepageSlot = body.homepage_slot || null;

  if (!slug) return json({ error: "Ungültiger Kategorie-Slug." }, 400);

  if (homepageSlot) {
    const occupied = await env.DB.prepare(`
      SELECT id, name FROM shop_categories WHERE homepage_slot = ? LIMIT 1
    `).bind(homepageSlot).first();
    if (occupied) {
      return json({
        error: `Die ${homepageSlotLabelForError(homepageSlot)} ist bereits der Kategorie „${occupied.name}“ zugeordnet. Bitte bearbeite diese Kategorie oder wähle eine andere Kachel.`
      }, 409);
    }
  }

  if (body.parent_id) {
    const parent = await env.DB.prepare(`
      SELECT id FROM shop_categories WHERE id = ?
    `).bind(body.parent_id).first();

    if (!parent) {
      return json({ error: "Übergeordnete Kategorie nicht gefunden." }, 404);
    }
  }

  try {
    await env.DB.prepare(`
      INSERT INTO shop_categories (
        id, parent_id, name, slug, description, sort_order, status, homepage_slot
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      id,
      body.parent_id || null,
      body.name.trim(),
      slug,
      body.description?.trim() || null,
      body.sort_order ?? 0,
      body.status || "active",
      homepageSlot
    ).run();
  } catch (error) {
    if (error.message?.includes("UNIQUE")) {
      return json({ error: "Dieser Kategorie-Slug ist bereits vergeben." }, 409);
    }
    throw error;
  }

  await audit(env, current.user.id, "shop.category.created", id, {
    name: body.name.trim()
  });

  return json({
    success: true,
    message: "Kategorie wurde erstellt.",
    id
  }, 201);
}

async function updateCategory(request, env, current, id) {
  if (!can(current, "shop.categories.manage")) {
    return json({ error: "Keine Berechtigung zum Verwalten von Kategorien." }, 403);
  }

  const body = await readBody(request);
  const error = validateCategory(body, true);

  if (error) return json({ error }, 400);

  const existing = await env.DB.prepare(`
    SELECT * FROM shop_categories WHERE id = ?
  `).bind(id).first();

  if (!existing) return json({ error: "Kategorie nicht gefunden." }, 404);

  const name = body.name !== undefined ? body.name.trim() : existing.name;
  const slug = body.slug !== undefined
    ? slugify(body.slug)
    : body.name !== undefined
      ? slugify(body.name)
      : existing.slug;

  const parentId = body.parent_id !== undefined
    ? body.parent_id
    : existing.parent_id;
  const homepageSlot = body.homepage_slot !== undefined
    ? (body.homepage_slot || null)
    : (existing.homepage_slot || null);

  if (homepageSlot) {
    const occupied = await env.DB.prepare(`
      SELECT id, name FROM shop_categories
      WHERE homepage_slot = ? AND id <> ? LIMIT 1
    `).bind(homepageSlot, id).first();
    if (occupied) {
      return json({
        error: `Die ${homepageSlotLabelForError(homepageSlot)} ist bereits der Kategorie „${occupied.name}“ zugeordnet. Bitte bearbeite diese Kategorie oder wähle eine andere Kachel.`
      }, 409);
    }
  }

  if (parentId === id) {
    return json({ error: "Eine Kategorie kann nicht ihr eigener Unterpunkt sein." }, 400);
  }

  if (parentId) {
    const parent = await env.DB.prepare(`
      SELECT id FROM shop_categories WHERE id = ?
    `).bind(parentId).first();

    if (!parent) return json({ error: "Übergeordnete Kategorie nicht gefunden." }, 404);
  }

  try {
    await env.DB.prepare(`
      UPDATE shop_categories
      SET
        parent_id = ?,
        name = ?,
        slug = ?,
        description = ?,
        sort_order = ?,
        status = ?,
        homepage_slot = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).bind(
      parentId || null,
      name,
      slug,
      body.description !== undefined
        ? body.description?.trim() || null
        : existing.description,
      body.sort_order ?? existing.sort_order,
      body.status || existing.status,
      homepageSlot,
      id
    ).run();
  } catch (error) {
    if (error.message?.includes("UNIQUE")) {
      return json({ error: "Dieser Kategorie-Slug ist bereits vergeben." }, 409);
    }
    throw error;
  }

  await audit(env, current.user.id, "shop.category.updated", id, { name });

  return json({ success: true, message: "Kategorie wurde aktualisiert." });
}

async function deleteCategory(env, current, id) {
  if (!can(current, "shop.categories.manage")) {
    return json({ error: "Keine Berechtigung zum Verwalten von Kategorien." }, 403);
  }

  const category = await env.DB.prepare(`
    SELECT id, name FROM shop_categories WHERE id = ?
  `).bind(id).first();

  if (!category) return json({ error: "Kategorie nicht gefunden." }, 404);

  const children = await env.DB.prepare(`
    SELECT COUNT(*) AS count
    FROM shop_categories
    WHERE parent_id = ?
  `).bind(id).first();

  if (children.count > 0) {
    return json({
      error: "Diese Kategorie enthält Unterkategorien und kann nicht gelöscht werden."
    }, 409);
  }

  await env.DB.prepare(`
    DELETE FROM shop_categories WHERE id = ?
  `).bind(id).run();

  await audit(env, current.user.id, "shop.category.deleted", id, {
    name: category.name
  });

  return json({ success: true, message: "Kategorie wurde gelöscht." });
}

// =========================================
// PRODUKTE
// =========================================

function validateProduct(body, partial = false) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return "Ungültige Anfrage.";
  }

  if (!partial || body.name !== undefined) {
    if (!validText(body.name, 180, true)) {
      return "Der Produktname muss zwischen 1 und 180 Zeichen lang sein.";
    }
  }

  if (body.short_description !== undefined &&
      !validText(body.short_description, 500)) {
    return "Die Kurzbeschreibung darf maximal 500 Zeichen enthalten.";
  }

  if (body.description !== undefined &&
      !validText(body.description, 10000)) {
    return "Die Beschreibung darf maximal 10.000 Zeichen enthalten.";
  }

  if (body.price_cents !== undefined && !validPrice(body.price_cents)) {
    return "Ungültiger Produktpreis.";
  }

  if (body.compare_at_price_cents !== undefined &&
      !validPrice(body.compare_at_price_cents)) {
    return "Ungültiger Vergleichspreis.";
  }

  if (body.sort_order !== undefined &&
      !Number.isInteger(body.sort_order)) {
    return "Ungültige Sortierung.";
  }

  if (body.is_featured !== undefined &&
      ![0, 1, true, false].includes(body.is_featured)) {
    return "Ungültiger Featured-Status.";
  }

  if (body.status !== undefined &&
      !["draft", "published", "archived"].includes(body.status)) {
    return "Ungültiger Produktstatus.";
  }

  if (body.fulfillment_type !== undefined &&
      !["manual", "printful"].includes(body.fulfillment_type)) {
    return "Ungültige Fulfillment-Art. Erlaubt sind manual oder printful.";
  }

  return null;
}

async function createProduct(request, env, current) {
  if (!can(current, "shop.products.create")) {
    return json({ error: "Keine Berechtigung zum Erstellen von Produkten." }, 403);
  }

  const body = await readBody(request);
  const error = validateProduct(body);

  if (error) return json({ error }, 400);

  const id = crypto.randomUUID();
  const slug = slugify(body.slug || body.name);

  if (!slug) return json({ error: "Ungültiger Produkt-Slug." }, 400);

  try {
    await env.DB.prepare(`
      INSERT INTO shop_products (
        id, name, slug, short_description, description,
        price_cents, compare_at_price_cents, currency,
        status, is_featured, sort_order, created_by, updated_by, fulfillment_type
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?)
    `).bind(
      id,
      body.name.trim(),
      slug,
      body.short_description?.trim() || null,
      body.description?.trim() || null,
      body.price_cents ?? null,
      body.compare_at_price_cents ?? null,
      body.currency || "EUR",
      body.is_featured ? 1 : 0,
      body.sort_order ?? 0,
      current.user.id,
      current.user.id,
      body.fulfillment_type || "manual"
    ).run();
  } catch (error) {
    if (error.message?.includes("UNIQUE")) {
      return json({ error: "Dieser Produkt-Slug ist bereits vergeben." }, 409);
    }
    throw error;
  }

  await audit(env, current.user.id, "shop.product.created", id, {
    name: body.name.trim()
  });

  return json({
    success: true,
    message: "Produkt wurde als Entwurf erstellt.",
    id
  }, 201);
}

async function updateProduct(request, env, current, id) {
  if (!can(current, "shop.products.edit")) {
    return json({ error: "Keine Berechtigung zum Bearbeiten von Produkten." }, 403);
  }

  const body = await readBody(request);
  const error = validateProduct(body, true);

  if (error) return json({ error }, 400);

  const existing = await env.DB.prepare(`
    SELECT * FROM shop_products WHERE id = ?
  `).bind(id).first();

  if (!existing) return json({ error: "Produkt nicht gefunden." }, 404);

  if (body.fulfillment_type === "printful" && existing.fulfillment_type !== "printful") {
    const printfulProduct = await env.DB.prepare(`
      SELECT shop_product_id FROM shop_printful_product_map WHERE shop_product_id = ?
    `).bind(id).first();
    if (!printfulProduct) {
      return json({
        error: "Dieses Produkt ist nicht mit einem Printful-Sync-Produkt verknüpft. Importiere es zuerst über die Printful-Integration.",
        code: "PRINTFUL_PRODUCT_MAPPING_REQUIRED"
      }, 409);
    }
  }

  if (body.status !== undefined && body.status !== existing.status &&
      !can(current, "shop.products.publish")) {
    return json({ error: "Keine Berechtigung zum Ändern des Veröffentlichungsstatus." }, 403);
  }

  const name = body.name !== undefined ? body.name.trim() : existing.name;
  const slug = body.slug !== undefined
    ? slugify(body.slug)
    : body.name !== undefined
      ? slugify(body.name)
      : existing.slug;

  try {
    await env.DB.prepare(`
      UPDATE shop_products
      SET
        name = ?,
        slug = ?,
        short_description = ?,
        description = ?,
        price_cents = ?,
        compare_at_price_cents = ?,
        currency = ?,
        fulfillment_type = ?,
        status = ?,
        published_at = CASE
          WHEN ? = 'published' THEN COALESCE(published_at, CURRENT_TIMESTAMP)
          ELSE NULL
        END,
        is_featured = ?,
        sort_order = ?,
        updated_by = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).bind(
      name,
      slug,
      body.short_description !== undefined
        ? body.short_description?.trim() || null
        : existing.short_description,
      body.description !== undefined
        ? body.description?.trim() || null
        : existing.description,
      body.price_cents !== undefined ? body.price_cents : existing.price_cents,
      body.compare_at_price_cents !== undefined
        ? body.compare_at_price_cents
        : existing.compare_at_price_cents,
      body.currency || existing.currency,
      body.fulfillment_type || existing.fulfillment_type || "manual",
      body.status || existing.status,
      body.status || existing.status,
      body.is_featured !== undefined
        ? (body.is_featured ? 1 : 0)
        : existing.is_featured,
      body.sort_order ?? existing.sort_order,
      current.user.id,
      id
    ).run();
  } catch (error) {
    if (error.message?.includes("UNIQUE")) {
      return json({ error: "Dieser Produkt-Slug ist bereits vergeben." }, 409);
    }
    throw error;
  }

  await audit(env, current.user.id, "shop.product.updated", id, { name });

  return json({ success: true, message: "Produkt wurde aktualisiert." });
}

async function deleteProduct(env, current, id) {
  if (!can(current, "shop.products.delete")) {
    return json({ error: "Keine Berechtigung zum Löschen von Produkten." }, 403);
  }

  const product = await env.DB.prepare(`
    SELECT id, name FROM shop_products WHERE id = ?
  `).bind(id).first();

  if (!product) return json({ error: "Produkt nicht gefunden." }, 404);

  const historicalUse = await env.DB.prepare(`
    SELECT id FROM shop_order_items
    WHERE shop_product_id = ?
    LIMIT 1
  `).bind(id).first();
  if (historicalUse) {
    return json({
      error: "Dieses Produkt ist bereits Bestandteil einer Bestellung und kann nicht gelöscht werden. Ziehe es stattdessen zurück oder setze es auf Entwurf.",
      code: "PRODUCT_HAS_ORDER_HISTORY"
    }, 409);
  }

  await env.DB.prepare(`
    DELETE FROM shop_products WHERE id = ?
  `).bind(id).run();

  await audit(env, current.user.id, "shop.product.deleted", id, {
    name: product.name
  });

  return json({ success: true, message: "Produkt wurde gelöscht." });
}

async function changeProductStatus(env, current, id, action) {
  if (!can(current, "shop.products.publish")) {
    return json({ error: "Keine Berechtigung zum Veröffentlichen von Produkten." }, 403);
  }

  const product = await env.DB.prepare(`
    SELECT id, name, status FROM shop_products WHERE id = ?
  `).bind(id).first();

  if (!product) return json({ error: "Produkt nicht gefunden." }, 404);

  const status = action === "publish" ? "published" : "draft";

  await env.DB.prepare(`
    UPDATE shop_products
    SET
      status = ?,
      published_at = ?,
      updated_by = ?,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).bind(
    status,
    status === "published" ? new Date().toISOString() : null,
    current.user.id,
    id
  ).run();

  await audit(env, current.user.id, `shop.product.${action}`, id, {
    name: product.name,
    status
  });

  return json({
    success: true,
    message: status === "published"
      ? "Produkt wurde veröffentlicht."
      : "Produkt wurde zurückgezogen."
  });
}

// =========================================
// PRODUKTKATEGORIEN
// =========================================

async function setProductCategories(request, env, current, productId) {
  const body = await readBody(request);

  if (!Array.isArray(body?.category_ids) ||
      body.category_ids.some(id => !validId(id))) {
    return json({ error: "Bitte gültige category_ids übermitteln." }, 400);
  }

  const product = await env.DB.prepare(`
    SELECT id, created_by, status FROM shop_products WHERE id = ?
  `).bind(productId).first();

  if (!product) return json({ error: "Produkt nicht gefunden." }, 404);

  // Ersteller dürfen Kategorien beim Anlegen des eigenen Entwurfs setzen.
  const maySetCategories = can(current, "shop.products.edit") ||
    (can(current, "shop.products.create") &&
      product.created_by === current.user.id && product.status === "draft");

  if (!maySetCategories) {
    return json({ error: "Keine Berechtigung zum Bearbeiten von Produktkategorien." }, 403);
  }

  const statements = [
    env.DB.prepare(`
      DELETE FROM shop_product_categories WHERE product_id = ?
    `).bind(productId)
  ];

  for (const categoryId of [...new Set(body.category_ids)]) {
    statements.push(
      env.DB.prepare(`
        INSERT INTO shop_product_categories (product_id, category_id)
        VALUES (?, ?)
      `).bind(productId, categoryId)
    );
  }

  try {
    await env.DB.batch(statements);
  } catch {
    return json({ error: "Mindestens eine Kategorie wurde nicht gefunden." }, 400);
  }

  await audit(env, current.user.id, "shop.product.categories.updated", productId, {
    category_ids: [...new Set(body.category_ids)]
  });

  return json({ success: true, message: "Produktkategorien wurden aktualisiert." });
}

// =========================================
// PRODUKTBILDER
// =========================================

async function addProductImage(request, env, current, productId) {
  if (!can(current, "shop.products.edit")) {
    return json({ error: "Keine Berechtigung zum Bearbeiten von Produkten." }, 403);
  }

  const body = await readBody(request);

  if (!validText(body?.image_key, 500, true) ||
      !/^shop\/[0-9a-f-]+\.(jpg|png|webp|gif)$/i.test(body.image_key)) {
    return json({ error: "Ungültiger Produktbild-Verweis." }, 400);
  }

  if (body.alt_text !== undefined && !validText(body.alt_text, 300)) {
    return json({ error: "Der Alt-Text darf maximal 300 Zeichen enthalten." }, 400);
  }

  const product = await env.DB.prepare(`
    SELECT id FROM shop_products WHERE id = ?
  `).bind(productId).first();

  if (!product) return json({ error: "Produkt nicht gefunden." }, 404);

  const id = crypto.randomUUID();
  const isPrimary = body.is_primary ? 1 : 0;

  if (isPrimary) {
    await env.DB.prepare(`
      UPDATE shop_product_images
      SET is_primary = 0
      WHERE product_id = ?
    `).bind(productId).run();
  }

  await env.DB.prepare(`
    INSERT INTO shop_product_images (
      id, product_id, image_key, alt_text, sort_order, is_primary
    )
    VALUES (?, ?, ?, ?, ?, ?)
  `).bind(
    id,
    productId,
    body.image_key,
    body.alt_text?.trim() || null,
    Number.isInteger(body.sort_order) ? body.sort_order : 0,
    isPrimary
  ).run();

  await audit(env, current.user.id, "shop.product.image.added", productId, {
    image_id: id
  });

  return json({ success: true, id }, 201);
}

async function updateProductImage(request, env, current, imageId) {
  if (!can(current, "shop.products.edit")) {
    return json({ error: "Keine Berechtigung zum Bearbeiten von Produkten." }, 403);
  }

  const body = await readBody(request);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ error: "Ungültige Anfrage." }, 400);
  }
  if (body.alt_text !== undefined && !validText(body.alt_text, 300)) {
    return json({ error: "Der Alt-Text darf maximal 300 Zeichen enthalten." }, 400);
  }
  if (body.sort_order !== undefined && !Number.isInteger(body.sort_order)) {
    return json({ error: "Ungültige Bildsortierung." }, 400);
  }
  if (body.is_primary !== undefined && ![0, 1, true, false].includes(body.is_primary)) {
    return json({ error: "Ungültige Hauptbild-Einstellung." }, 400);
  }

  const image = await env.DB.prepare(`
    SELECT id, product_id, image_key, alt_text, sort_order, is_primary
    FROM shop_product_images
    WHERE id = ?
  `).bind(imageId).first();

  if (!image) return json({ error: "Produktbild nicht gefunden." }, 404);

  const isPrimary = body.is_primary !== undefined
    ? (body.is_primary ? 1 : 0)
    : image.is_primary;

  if (isPrimary) {
    await env.DB.prepare(`
      UPDATE shop_product_images
      SET is_primary = 0
      WHERE product_id = ? AND id != ?
    `).bind(image.product_id, imageId).run();
  }

  await env.DB.prepare(`
    UPDATE shop_product_images
    SET alt_text = ?, sort_order = ?, is_primary = ?
    WHERE id = ?
  `).bind(
    body.alt_text !== undefined ? (body.alt_text.trim() || null) : image.alt_text,
    body.sort_order ?? image.sort_order,
    isPrimary,
    imageId
  ).run();

  await audit(env, current.user.id, "shop.product.image.updated", image.product_id, {
    image_id: imageId,
    is_primary: Boolean(isPrimary)
  });

  return json({ success: true, message: "Produktbild wurde aktualisiert." });
}

async function deleteProductImage(env, current, imageId) {
  if (!can(current, "shop.products.edit")) {
    return json({ error: "Keine Berechtigung zum Bearbeiten von Produkten." }, 403);
  }

  const image = await env.DB.prepare(`
    SELECT id, product_id, image_key, is_primary
    FROM shop_product_images
    WHERE id = ?
  `).bind(imageId).first();

  if (!image) return json({ error: "Produktbild nicht gefunden." }, 404);

  await env.DB.prepare(`
    DELETE FROM shop_product_images WHERE id = ?
  `).bind(imageId).run();

  if (image.is_primary) {
    const nextImage = await env.DB.prepare(`
      SELECT id
      FROM shop_product_images
      WHERE product_id = ?
      ORDER BY sort_order ASC, id ASC
      LIMIT 1
    `).bind(image.product_id).first();

    if (nextImage) {
      await env.DB.prepare(`
        UPDATE shop_product_images SET is_primary = 1 WHERE id = ?
      `).bind(nextImage.id).run();
    }
  }

  await audit(env, current.user.id, "shop.product.image.deleted", image.product_id, {
    image_id: imageId
  });

  return json({ success: true, message: "Produktbild wurde entfernt." });
}

// =========================================
// PRODUKTVARIANTEN
// =========================================

function validateVariant(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return "Ungültige Anfrage.";
  }

  if (!validText(body.variant_name, 120, true)) {
    return "Der Variantenname ist erforderlich.";
  }

  for (const field of [
    "option1_name", "option1_value",
    "option2_name", "option2_value",
    "option3_name", "option3_value"
  ]) {
    if (body[field] !== undefined && !validText(body[field], 100)) {
      return `Ungültiger Wert für ${field}.`;
    }
  }

  if (body.sku !== undefined && !validText(body.sku, 100)) {
    return "Ungültige SKU.";
  }

  if (body.price_cents !== undefined && !validPrice(body.price_cents)) {
    return "Ungültiger Variantenpreis.";
  }

  if (body.compare_at_price_cents !== undefined &&
      !validPrice(body.compare_at_price_cents)) {
    return "Ungültiger Vergleichspreis.";
  }

  if (body.stock_quantity !== undefined &&
      (!Number.isInteger(body.stock_quantity) || body.stock_quantity < 0)) {
    return "Der Lagerbestand muss eine positive ganze Zahl sein.";
  }

  if (body.track_inventory !== undefined &&
      ![0, 1, true, false].includes(body.track_inventory)) {
    return "Ungültige Lagerbestandseinstellung.";
  }

  if (body.sort_order !== undefined && !Number.isInteger(body.sort_order)) {
    return "Ungültige Variantensortierung.";
  }

  if (body.status !== undefined &&
      !["active", "inactive"].includes(body.status)) {
    return "Ungültiger Variantenstatus.";
  }

  return null;
}

async function createVariant(request, env, current, productId) {
  if (!can(current, "shop.products.edit")) {
    return json({ error: "Keine Berechtigung zum Bearbeiten von Produkten." }, 403);
  }

  const body = await readBody(request);
  const error = validateVariant(body);

  if (error) return json({ error }, 400);

  const product = await env.DB.prepare(`
    SELECT id FROM shop_products WHERE id = ?
  `).bind(productId).first();

  if (!product) return json({ error: "Produkt nicht gefunden." }, 404);

  const id = crypto.randomUUID();

  try {
    await env.DB.prepare(`
      INSERT INTO shop_product_variants (
        id, product_id, variant_name, sku,
        option1_name, option1_value,
        option2_name, option2_value,
        option3_name, option3_value,
        price_cents, compare_at_price_cents,
        stock_quantity, track_inventory, status, sort_order
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      id,
      productId,
      body.variant_name.trim(),
      body.sku?.trim() || null,
      body.option1_name?.trim() || null,
      body.option1_value?.trim() || null,
      body.option2_name?.trim() || null,
      body.option2_value?.trim() || null,
      body.option3_name?.trim() || null,
      body.option3_value?.trim() || null,
      body.price_cents ?? null,
      body.compare_at_price_cents ?? null,
      body.stock_quantity ?? 0,
      body.track_inventory ? 1 : 0,
      body.status || "active",
      body.sort_order ?? 0
    ).run();
  } catch (error) {
    if (error.message?.includes("UNIQUE")) {
      return json({ error: "Diese SKU ist bereits vergeben." }, 409);
    }
    throw error;
  }

  await audit(env, current.user.id, "shop.product.variant.created", productId, {
    variant_id: id,
    variant_name: body.variant_name
  });

  return json({ success: true, id }, 201);
}

async function updateVariant(request, env, current, variantId) {
  if (!can(current, "shop.products.edit")) {
    return json({ error: "Keine Berechtigung zum Bearbeiten von Produkten." }, 403);
  }

  const body = await readBody(request);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ error: "Ungültige Anfrage." }, 400);
  }

  const existing = await env.DB.prepare(`
    SELECT * FROM shop_product_variants WHERE id = ?
  `).bind(variantId).first();

  if (!existing) return json({ error: "Variante nicht gefunden." }, 404);

  // PATCH is intentionally partial: omitted fields retain their current values.
  // Explicit null remains meaningful for optional price/SKU/option fields.
  const merged = {
    variant_name: body.variant_name !== undefined ? body.variant_name : existing.variant_name,
    sku: body.sku !== undefined ? body.sku : existing.sku,
    option1_name: body.option1_name !== undefined ? body.option1_name : existing.option1_name,
    option1_value: body.option1_value !== undefined ? body.option1_value : existing.option1_value,
    option2_name: body.option2_name !== undefined ? body.option2_name : existing.option2_name,
    option2_value: body.option2_value !== undefined ? body.option2_value : existing.option2_value,
    option3_name: body.option3_name !== undefined ? body.option3_name : existing.option3_name,
    option3_value: body.option3_value !== undefined ? body.option3_value : existing.option3_value,
    price_cents: body.price_cents !== undefined ? body.price_cents : existing.price_cents,
    compare_at_price_cents: body.compare_at_price_cents !== undefined
      ? body.compare_at_price_cents : existing.compare_at_price_cents,
    stock_quantity: body.stock_quantity !== undefined ? body.stock_quantity : existing.stock_quantity,
    track_inventory: body.track_inventory !== undefined ? body.track_inventory : existing.track_inventory,
    status: body.status !== undefined ? body.status : existing.status,
    sort_order: body.sort_order !== undefined ? body.sort_order : existing.sort_order
  };
  const error = validateVariant(merged);
  if (error) return json({ error }, 400);

  try {
    await env.DB.prepare(`
      UPDATE shop_product_variants
      SET
        variant_name = ?, sku = ?,
        option1_name = ?, option1_value = ?,
        option2_name = ?, option2_value = ?,
        option3_name = ?, option3_value = ?,
        price_cents = ?, compare_at_price_cents = ?,
        stock_quantity = ?, track_inventory = ?,
        status = ?, sort_order = ?
      WHERE id = ?
    `).bind(
      merged.variant_name.trim(),
      merged.sku?.trim() || null,
      merged.option1_name?.trim() || null,
      merged.option1_value?.trim() || null,
      merged.option2_name?.trim() || null,
      merged.option2_value?.trim() || null,
      merged.option3_name?.trim() || null,
      merged.option3_value?.trim() || null,
      merged.price_cents,
      merged.compare_at_price_cents,
      merged.stock_quantity,
      merged.track_inventory ? 1 : 0,
      merged.status,
      merged.sort_order,
      variantId
    ).run();
  } catch (error) {
    if (error.message?.includes("UNIQUE")) {
      return json({ error: "Diese SKU ist bereits vergeben." }, 409);
    }
    throw error;
  }

  await audit(env, current.user.id, "shop.product.variant.updated", existing.product_id, {
    variant_id: variantId,
    variant_name: merged.variant_name,
    changed_fields: Object.keys(body)
  });

  return json({ success: true, message: "Variante wurde aktualisiert." });
}

async function deleteVariant(env, current, variantId) {
  if (!can(current, "shop.products.edit")) {
    return json({ error: "Keine Berechtigung zum Bearbeiten von Produkten." }, 403);
  }

  const variant = await env.DB.prepare(`
    SELECT id, product_id, variant_name
    FROM shop_product_variants
    WHERE id = ?
  `).bind(variantId).first();

  if (!variant) return json({ error: "Variante nicht gefunden." }, 404);

  const historicalUse = await env.DB.prepare(`
    SELECT id FROM shop_order_items
    WHERE shop_variant_id = ?
    LIMIT 1
  `).bind(variantId).first();
  if (historicalUse) {
    return json({
      error: "Diese Variante ist bereits Bestandteil einer Bestellung und kann nicht gelöscht werden. Deaktiviere sie stattdessen.",
      code: "VARIANT_HAS_ORDER_HISTORY"
    }, 409);
  }

  await env.DB.prepare(`
    DELETE FROM shop_product_variants WHERE id = ?
  `).bind(variantId).run();

  await audit(env, current.user.id, "shop.product.variant.deleted", variant.product_id, {
    variant_id: variantId,
    variant_name: variant.variant_name
  });

  return json({ success: true, message: "Variante wurde gelöscht." });
}


async function printfulRequest(env, endpoint, storeId = null) {
  if (!env.PRINTFUL_API_TOKEN) {
    return { ok: false, status: 503, error: "Printful ist nicht konfiguriert. Der Worker-Secret PRINTFUL_API_TOKEN fehlt." };
  }

  const response = await fetch("https://api.printful.com" + endpoint, {
    method: "GET",
    headers: {
      "Authorization": "Bearer " + env.PRINTFUL_API_TOKEN,
      "Accept": "application/json",
      ...(storeId ? { "X-PF-Store-Id": String(storeId) } : {})
    }
  });

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok) {
    const reason = data?.error?.message ||
      (typeof data?.result === "string" ? data.result : null) ||
      "Printful API request failed.";
    return {
      ok: false,
      status: response.status === 401 || response.status === 403 ? 502 : response.status,
      error: String(reason).slice(0, 240)
    };
  }

  return { ok: true, data };
}

async function getPrintfulStoreContext(env) {
  const result = await printfulRequest(env, "/stores");
  if (!result.ok) return result;

  const stores = Array.isArray(result.data?.result)
    ? result.data.result.filter(item => item && item.id !== undefined)
    : [];
  const configuredStoreId = String(env.PRINTFUL_STORE_ID || "").trim();

  if (configuredStoreId) {
    const store = stores.find(item => String(item.id) === configuredStoreId) || null;
    if (!store) {
      return {
        ok: false,
        status: 404,
        error: "Der konfigurierte PRINTFUL_STORE_ID wurde im verbundenen Printful-Konto nicht gefunden."
      };
    }
    return { ok: true, store };
  }

  if (stores.length === 1) {
    return { ok: true, store: stores[0] };
  }

  if (stores.length > 1) {
    return {
      ok: false,
      status: 409,
      error: "Mehrere Printful-Stores gefunden. Bitte den gewünschten Store über PRINTFUL_STORE_ID in Cloudflare festlegen."
    };
  }

  return {
    ok: false,
    status: 404,
    error: "Im Printful-Konto wurde kein Store gefunden."
  };
}

async function savePrintfulThumbnail(env, sourceUrl) {
  if (!env.MEDIA || typeof sourceUrl !== "string" || !sourceUrl) return null;

  let url;
  try { url = new URL(sourceUrl); } catch { return null; }
  if (url.protocol !== "https:" || url.hostname !== "files.cdn.printful.com") return null;

  let response;
  try { response = await fetch(url.toString(), { redirect: "manual" }); }
  catch { return null; }
  if (!response.ok) return null;

  const declaredLength = Number(response.headers.get("content-length") || 0);
  if (declaredLength > 8 * 1024 * 1024) return null;
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length || bytes.length > 8 * 1024 * 1024) return null;

  let extension = null;
  let mime = null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    extension = "jpg"; mime = "image/jpeg";
  } else if (
    bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 &&
    bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d &&
    bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    extension = "png"; mime = "image/png";
  } else if (
    bytes.length >= 12 &&
    String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.slice(8, 12)) === "WEBP"
  ) {
    extension = "webp"; mime = "image/webp";
  } else {
    return null;
  }

  const key = "shop/" + crypto.randomUUID() + "." + extension;
  await env.MEDIA.put(key, bytes, {
    httpMetadata: {
      contentType: mime,
      cacheControl: "public, max-age=31536000, immutable"
    },
    customMetadata: { source: "printful" }
  });
  return key;
}

async function handlePrintfulApi(request, env, current, path, method) {
  if (method === "GET" && !can(current, "shop.view")) {
    return json({ error: "Keine Berechtigung zum Anzeigen des Shops." }, 403);
  }

  if (method === "GET" && path === "/api/admin/shop/printful/status") {
    const result = await getPrintfulStoreContext(env);
    if (!result.ok) {
      return json({ connected: false, error: result.error }, result.status);
    }

    const store = result.store;
    return json({
      connected: true,
      store: {
        id: store.id,
        name: store.name,
        type: store.type
      }
    });
  }

  if (method === "GET" && path === "/api/admin/shop/printful/products") {
    const context = await getPrintfulStoreContext(env);
    if (!context.ok) return json({ error: context.error }, context.status);
    const result = await printfulRequest(
      env,
      "/store/products?status=all&offset=0&limit=100",
      context.store.id
    );
    if (!result.ok) return json({ error: result.error }, result.status);

    const products = Array.isArray(result.data?.result) ? result.data.result : [];
    // Nur tatsächlich vorhandene Shop-Produkte gelten als importiert.
    // Verwaiste Mapping-Einträge entstehen z. B. nach älteren Löschvorgängen
    // und dürfen einen erneuten Import nicht dauerhaft blockieren.
    await env.DB.prepare(`
      DELETE FROM shop_printful_product_map
      WHERE NOT EXISTS (
        SELECT 1 FROM shop_products
        WHERE shop_products.id = shop_printful_product_map.shop_product_id
      )
    `).run();

    const importedRows = await env.DB.prepare(
      `SELECT m.printful_sync_product_id
       FROM shop_printful_product_map m
       INNER JOIN shop_products p ON p.id = m.shop_product_id`
    ).all();
    const importedIds = new Set(
      (importedRows.results || []).map(row => Number(row.printful_sync_product_id))
    );

    return json({
      success: true,
      products: products.map(product => ({
        id: product.id,
        name: product.name,
        variants: product.variants,
        synced: product.synced,
        thumbnail_url: product.thumbnail_url,
        imported: importedIds.has(Number(product.id))
      })),
      paging: result.data?.paging || null
    });
  }

  const detailMatch = path.match(/^\/api\/admin\/shop\/printful\/products\/(\d+)$/);
  if (method === "GET" && detailMatch) {
    const context = await getPrintfulStoreContext(env);
    if (!context.ok) return json({ error: context.error }, context.status);
    const result = await printfulRequest(
      env,
      "/store/products/" + detailMatch[1],
      context.store.id
    );
    if (!result.ok) return json({ error: result.error }, result.status);

    const payload = result.data?.result || {};
    return json({
      success: true,
      sync_product: payload.sync_product || null,
      sync_variants: Array.isArray(payload.sync_variants) ? payload.sync_variants : []
    });
  }

  const importMatch = path.match(/^\/api\/admin\/shop\/printful\/products\/(\d+)\/import$/);
  if (method === "POST" && importMatch) {
    if (!can(current, "shop.products.create")) {
      return json({ error: "Keine Berechtigung zum Erstellen von Produkten." }, 403);
    }

    const syncProductId = Number(importMatch[1]);
    const body = await readBody(request);

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json({ error: "Ungültige Anfrage." }, 400);
    }
    if (!validText(body.name, 160, true)) {
      return json({ error: "Der Produktname muss zwischen 1 und 160 Zeichen lang sein." }, 400);
    }
    if (!Number.isInteger(body.price_cents) || body.price_cents < 1 || body.price_cents > 100000000) {
      return json({ error: "Bitte gib einen gültigen Verkaufspreis in Euro an." }, 400);
    }
    if (body.category_id !== undefined && body.category_id !== null && body.category_id !== "") {
      if (!validId(body.category_id)) {
        return json({ error: "Ungültige Kategorie." }, 400);
      }
      const category = await env.DB.prepare(
        "SELECT id FROM shop_categories WHERE id = ? AND status = 'active'"
      ).bind(body.category_id).first();
      if (!category) return json({ error: "Die ausgewählte Kategorie wurde nicht gefunden." }, 404);
    }

    // Verwaiste Zuordnungen gezielt entfernen: Das Printful-Produkt ist
    // nur dann bereits importiert, wenn das verknüpfte Shop-Produkt existiert.
    await env.DB.prepare(`
      DELETE FROM shop_printful_product_map
      WHERE printful_sync_product_id = ?
        AND NOT EXISTS (
          SELECT 1 FROM shop_products
          WHERE shop_products.id = shop_printful_product_map.shop_product_id
        )
    `).bind(syncProductId).run();

    const existingMap = await env.DB.prepare(
      `SELECT m.shop_product_id
       FROM shop_printful_product_map m
       INNER JOIN shop_products p ON p.id = m.shop_product_id
       WHERE m.printful_sync_product_id = ?`
    ).bind(syncProductId).first();
    if (existingMap) {
      return json({
        error: "Dieses Printful-Produkt wurde bereits importiert.",
        product_id: existingMap.shop_product_id
      }, 409);
    }

    const context = await getPrintfulStoreContext(env);
    if (!context.ok) return json({ error: context.error }, context.status);
    const detail = await printfulRequest(
      env,
      "/store/products/" + syncProductId,
      context.store.id
    );
    if (!detail.ok) return json({ error: detail.error }, detail.status);

    const payload = detail.data?.result || {};
    const syncProduct = payload.sync_product || {};
    const syncVariants = Array.isArray(payload.sync_variants) ? payload.sync_variants : [];

    if (Number(syncProduct.id) !== syncProductId) {
      return json({ error: "Printful hat ein unerwartetes Produkt zurückgegeben." }, 502);
    }

    const usableVariants = syncVariants.filter(variant =>
      variant &&
      variant.is_ignored !== true &&
      variant.is_discontinued !== true
    );

    if (!usableVariants.length) {
      return json({ error: "Das Printful-Produkt enthält keine importierbaren Varianten." }, 400);
    }
    if (usableVariants.length > 100) {
      return json({ error: "Das Produkt enthält mehr als 100 Varianten. Bitte reduziere die Varianten in Printful." }, 400);
    }

    // Validate provider IDs before any database writes. A missing/null ID would
    // otherwise become 0 via Number(null), and duplicate sync IDs violate the
    // unique mapping constraint halfway through the batch.
    const seenSyncVariantIds = new Set();
    for (const variant of usableVariants) {
      const syncVariantId = Number(variant.id);
      const catalogVariantId = Number(variant.variant_id);
      if (!Number.isSafeInteger(syncVariantId) || syncVariantId <= 0 ||
          !Number.isSafeInteger(catalogVariantId) || catalogVariantId <= 0) {
        return json({ error: "Printful hat eine Variante ohne gültige Sync- oder Katalog-ID geliefert." }, 502);
      }
      if (seenSyncVariantIds.has(syncVariantId)) {
        return json({ error: "Printful hat doppelte Varianten-IDs geliefert. Bitte prüfe das Produkt im Printful Sync Store." }, 502);
      }
      seenSyncVariantIds.add(syncVariantId);
    }

    const productId = crypto.randomUUID();
    const productName = body.name.trim();
    const baseSlug = slugify(productName);
    if (!baseSlug) return json({ error: "Aus dem Produktnamen konnte kein gültiger URL-Slug erstellt werden." }, 400);

    // Import kann nach vorherigem Löschen erneut erfolgen. Slugs bleiben
    // unabhängig von Printful-Mappings eindeutig, auch falls ein alter
    // Shop-Datensatz oder ein früherer Import denselben Slug hinterlassen hat.
    let slug = baseSlug + "-" + syncProductId;
    const slugExists = await env.DB.prepare(
      "SELECT id FROM shop_products WHERE slug = ? LIMIT 1"
    ).bind(slug).first();
    if (slugExists) slug = slug + "-" + crypto.randomUUID().slice(0, 8);

    let thumbnailKey = null;
    try {
      thumbnailKey = await savePrintfulThumbnail(env, syncProduct.thumbnail_url);
    } catch (imageError) {
      console.error("Printful thumbnail import failed:", imageError);
    }

    const statements = [];
    statements.push(env.DB.prepare(`
      INSERT INTO shop_products (
        id, name, slug, short_description, description,
        price_cents, compare_at_price_cents, currency,
        status, is_featured, sort_order, created_by, updated_by, fulfillment_type
      )
      VALUES (?, ?, ?, ?, ?, ?, NULL, 'EUR', 'draft', 0, 0, ?, ?, 'printful')
    `).bind(
      productId,
      productName,
      slug,
      "Offizielles ULTOR ESPORTS Merchandise.",
      null,
      body.price_cents,
      current.user.id,
      current.user.id
    ));

    if (body.category_id) {
      statements.push(env.DB.prepare(
        "INSERT INTO shop_product_categories (product_id, category_id) VALUES (?, ?)"
      ).bind(productId, body.category_id));
    }

    if (thumbnailKey) {
      statements.push(env.DB.prepare(
        "INSERT INTO shop_product_images " +
        "(id, product_id, image_key, alt_text, sort_order, is_primary) " +
        "VALUES (?, ?, ?, ?, 0, 1)"
      ).bind(
        crypto.randomUUID(),
        productId,
        thumbnailKey,
        productName + " – Printful-Produktbild"
      ));
    }

    // Verwaiste Zuordnungen innerhalb derselben atomaren Import-Batch
    // bereinigen. Schlägt der Import fehl, bleibt auch die Bereinigung zurück.
    statements.push(env.DB.prepare(`
      DELETE FROM shop_printful_variant_map
      WHERE NOT EXISTS (
        SELECT 1 FROM shop_product_variants
        WHERE shop_product_variants.id = shop_printful_variant_map.shop_variant_id
      )
    `));

    const usedSkus = new Set();
    for (let index = 0; index < usableVariants.length; index++) {
      const variant = usableVariants[index];
      const variantId = crypto.randomUUID();
      const variantName = String(variant.name || variant.product?.name || ("Variante " + (index + 1))).slice(0, 160);
      let sku = typeof variant.sku === "string" && variant.sku.trim()
        ? variant.sku.trim().slice(0, 120)
        : null;

      if (sku) {
        const normalizedSku = sku.toLowerCase();
        const duplicateSku = usedSkus.has(normalizedSku) ||
          await env.DB.prepare("SELECT id FROM shop_product_variants WHERE sku = ?").bind(sku).first();
        if (duplicateSku) sku = null;
        else usedSkus.add(normalizedSku);
      }

      const options = [];
      const size = typeof variant.size === "string" ? variant.size.trim() : "";
      const color = typeof variant.color === "string" ? variant.color.trim() : "";
      if (size) options.push({ name: "Größe", value: size.slice(0, 80) });
      if (color) options.push({ name: "Farbe", value: color.slice(0, 80) });

      const rawOptions = Array.isArray(variant.options) ? variant.options : [];
      for (const option of rawOptions) {
        if (options.length >= 3) break;
        const optionId = String(option?.id || option?.name || "").toLowerCase();
        if (optionId === "size" || optionId === "color") continue;
        const value = String(option?.value ?? "").trim().slice(0, 80);
        if (!value) continue;
        const label = optionId === "variant" ? "Ausführung"
          : String(option?.name || option?.id || "Option").slice(0, 80);
        options.push({ name: label, value });
      }

      if (!options.length) options.push({ name: "Ausführung", value: variantName });

      statements.push(env.DB.prepare(
        "INSERT INTO shop_product_variants (" +
        "id, product_id, variant_name, sku, " +
        "option1_name, option1_value, option2_name, option2_value, " +
        "option3_name, option3_value, price_cents, compare_at_price_cents, " +
        "stock_quantity, track_inventory, status, sort_order) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, 'active', ?)"
      ).bind(
        variantId,
        productId,
        variantName,
        sku,
        options[0]?.name || null,
        options[0]?.value || null,
        options[1]?.name || null,
        options[1]?.value || null,
        options[2]?.name || null,
        options[2]?.value || null,
        body.price_cents,
        index
      ));

      statements.push(env.DB.prepare(`
        INSERT INTO shop_printful_variant_map (
          shop_variant_id, printful_sync_variant_id,
          printful_catalog_variant_id, printful_variant_json
        )
        VALUES (?, ?, ?, ?)
      `).bind(
        variantId,
        Number(variant.id),
        Number(variant.variant_id),
        JSON.stringify(variant)
      ));
    }

    statements.push(env.DB.prepare(`
      INSERT INTO shop_printful_product_map (
        shop_product_id, printful_sync_product_id,
        printful_external_id, printful_product_json
      )
      VALUES (?, ?, ?, ?)
    `).bind(
      productId,
      syncProductId,
      syncProduct.external_id || null,
      JSON.stringify(syncProduct)
    ));

    try {
      await env.DB.batch(statements);
    } catch (error) {
      if (thumbnailKey && env.MEDIA) {
        try { await env.MEDIA.delete(thumbnailKey); } catch {}
      }
      if (error.message?.includes("UNIQUE")) {
        return json({ error: "Das Produkt oder eine Variante existiert bereits. Prüfe Slug und SKUs in der Shopverwaltung." }, 409);
      }
      throw error;
    }

    await audit(env, current.user.id, "shop.product.imported_from_printful", productId, {
      printful_sync_product_id: syncProductId,
      variant_count: usableVariants.length
    });

    return json({
      success: true,
      message: "Printful-Produkt wurde als ULTOR-Entwurf importiert.",
      product_id: productId,
      variant_count: usableVariants.length,
      image_url: syncProduct.thumbnail_url || null
    }, 201);
  }

  return json({ error: "Printful-Endpunkt nicht gefunden." }, 404);
}


// =========================================
// GESCHÜTZTE SHOP-API
// =========================================

export async function handleShopApi(request, env, auth) {
  const path = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
  const method = request.method.toUpperCase();

  const current = await getUser(request, env, auth);
  if (current.error) return current.error;

  if (path === "/api/admin/shop/printful/status" ||
      path === "/api/admin/shop/printful/products" ||
      path.startsWith("/api/admin/shop/printful/products/")) {
    return handlePrintfulApi(request, env, current, path, method);
  }


  if (path === "/api/admin/shop/categories" && method === "GET") {
    if (!can(current, "shop.view")) {
      return json({ error: "Keine Berechtigung zum Anzeigen des Shops." }, 403);
    }

    const result = await env.DB.prepare(`
      SELECT * FROM shop_categories
      ORDER BY sort_order ASC, name ASC
    `).all();

    return json({ success: true, categories: result.results });
  }

  if (path === "/api/admin/shop/categories" && method === "POST") {
    return createCategory(request, env, current);
  }

  const categoryMatch = path.match(/^\/api\/admin\/shop\/categories\/([^/]+)$/);

  if (categoryMatch && method === "PATCH") {
    return updateCategory(request, env, current, categoryMatch[1]);
  }

  if (categoryMatch && method === "DELETE") {
    return deleteCategory(env, current, categoryMatch[1]);
  }

  if (path === "/api/admin/shop/products" && method === "GET") {
    if (!can(current, "shop.view")) {
      return json({ error: "Keine Berechtigung zum Anzeigen des Shops." }, 403);
    }

    const result = await env.DB.prepare(`
      SELECT
        p.*,
        (
          SELECT image_key
          FROM shop_product_images i
          WHERE i.product_id = p.id
          ORDER BY i.is_primary DESC, i.sort_order ASC
          LIMIT 1
        ) AS primary_image
      FROM shop_products p
      ORDER BY p.sort_order ASC, p.updated_at DESC
    `).all();

    return json({ success: true, products: result.results });
  }

  const productDetailMatch = path.match(/^\/api\/admin\/shop\/products\/([^/]+)$/);
  if (productDetailMatch && method === "GET") {
    if (!can(current, "shop.view")) {
      return json({ error: "Keine Berechtigung zum Anzeigen des Shops." }, 403);
    }

    const productId = productDetailMatch[1];
    const product = await env.DB.prepare(`
      SELECT * FROM shop_products WHERE id = ?
    `).bind(productId).first();

    if (!product) return json({ error: "Produkt nicht gefunden." }, 404);

    const [categoryRows, imageRows, variantRows] = await Promise.all([
      env.DB.prepare(`
        SELECT category_id
        FROM shop_product_categories
        WHERE product_id = ?
        ORDER BY category_id ASC
      `).bind(productId).all(),
      env.DB.prepare(`
        SELECT id, image_key, alt_text, sort_order, is_primary
        FROM shop_product_images
        WHERE product_id = ?
        ORDER BY is_primary DESC, sort_order ASC
      `).bind(productId).all(),
      env.DB.prepare(`
        SELECT
          id, product_id, variant_name, sku,
          option1_name, option1_value,
          option2_name, option2_value,
          option3_name, option3_value,
          price_cents, compare_at_price_cents,
          stock_quantity, track_inventory, status, sort_order
        FROM shop_product_variants
        WHERE product_id = ?
        ORDER BY sort_order ASC, variant_name ASC
      `).bind(productId).all()
    ]);

    return json({
      success: true,
      product: {
        ...product,
        category_ids: categoryRows.results.map(row => row.category_id),
        images: imageRows.results,
        variants: variantRows.results
      }
    });
  }

  if (path === "/api/admin/shop/products" && method === "POST") {
    return createProduct(request, env, current);
  }

  const productActionMatch = path.match(
    /^\/api\/admin\/shop\/products\/([^/]+)\/(publish|unpublish)$/
  );

  if (productActionMatch && method === "POST") {
    return changeProductStatus(
      env,
      current,
      productActionMatch[1],
      productActionMatch[2]
    );
  }

  const productCategoriesMatch = path.match(
    /^\/api\/admin\/shop\/products\/([^/]+)\/categories$/
  );

  if (productCategoriesMatch && method === "PUT") {
    return setProductCategories(
      request,
      env,
      current,
      productCategoriesMatch[1]
    );
  }

  const productImagesMatch = path.match(
    /^\/api\/admin\/shop\/products\/([^/]+)\/images$/
  );

  if (productImagesMatch && method === "POST") {
    return addProductImage(
      request,
      env,
      current,
      productImagesMatch[1]
    );
  }

  const productVariantsMatch = path.match(
    /^\/api\/admin\/shop\/products\/([^/]+)\/variants$/
  );

  if (productVariantsMatch && method === "POST") {
    return createVariant(
      request,
      env,
      current,
      productVariantsMatch[1]
    );
  }

  const productMatch = path.match(/^\/api\/admin\/shop\/products\/([^/]+)$/);

  if (productMatch && method === "PATCH") {
    return updateProduct(request, env, current, productMatch[1]);
  }

  if (productMatch && method === "DELETE") {
    return deleteProduct(env, current, productMatch[1]);
  }

  const imageMatch = path.match(
    /^\/api\/admin\/shop\/images\/([^/]+)$/
  );

  if (imageMatch && method === "PATCH") {
    return updateProductImage(request, env, current, imageMatch[1]);
  }

  if (imageMatch && method === "DELETE") {
    return deleteProductImage(env, current, imageMatch[1]);
  }

  const variantMatch = path.match(
    /^\/api\/admin\/shop\/variants\/([^/]+)$/
  );

  if (variantMatch && method === "PATCH") {
    return updateVariant(request, env, current, variantMatch[1]);
  }

  if (variantMatch && method === "DELETE") {
    return deleteVariant(env, current, variantMatch[1]);
  }

  return json({ error: "Shop-Endpunkt nicht gefunden." }, 404);
}

// =========================================
// ÖFFENTLICHE SHOP-API
// =========================================

export async function handlePublicShopApi(request, env) {
  if (request.method.toUpperCase() !== "GET") {
    return json({ error: "Methode nicht erlaubt." }, 405);
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");

  if (path === "/api/shop/categories") {
    const result = await env.DB.prepare(`
      SELECT id, parent_id, name, slug, description, image_key, sort_order, homepage_slot
      FROM shop_categories
      WHERE status = 'active'
      ORDER BY sort_order ASC, name ASC
    `).all();

    return json({ success: true, categories: result.results });
  }

  const slugMatch = path.match(/^\/api\/shop\/([^/]+)$/);

  if (slugMatch && slugMatch[1] !== "categories") {
    const product = await env.DB.prepare(`
      SELECT
        id, name, slug, short_description, description,
        price_cents, compare_at_price_cents, currency,
        is_featured
      FROM shop_products
      WHERE slug = ? AND status = 'published'
    `).bind(slugMatch[1]).first();

    if (!product) return json({ error: "Produkt nicht gefunden." }, 404);

    const [images, variants, categories] = await Promise.all([
      env.DB.prepare(`
        SELECT id, image_key, alt_text, sort_order, is_primary
        FROM shop_product_images
        WHERE product_id = ?
        ORDER BY is_primary DESC, sort_order ASC
      `).bind(product.id).all(),

      env.DB.prepare(`
        SELECT
          id, variant_name, sku,
          option1_name, option1_value,
          option2_name, option2_value,
          option3_name, option3_value,
          price_cents, compare_at_price_cents,
          stock_quantity, track_inventory
        FROM shop_product_variants
        WHERE product_id = ? AND status = 'active'
        ORDER BY sort_order ASC, variant_name ASC
      `).bind(product.id).all(),

      env.DB.prepare(`
        SELECT c.id, c.name, c.slug
        FROM shop_product_categories pc
        JOIN shop_categories c ON c.id = pc.category_id
        WHERE pc.product_id = ? AND c.status = 'active'
        ORDER BY c.sort_order ASC, c.name ASC
      `).bind(product.id).all()
    ]);

    return json({
      success: true,
      product: {
        ...product,
        images: images.results,
        variants: variants.results,
        categories: categories.results
      }
    });
  }

  if (path === "/api/shop" || path === "/api/shop/") {
    const result = await env.DB.prepare(`
      SELECT
        p.id, p.name, p.slug, p.short_description,
        p.price_cents, p.compare_at_price_cents,
        p.currency, p.is_featured,
        (
          SELECT image_key
          FROM shop_product_images i
          WHERE i.product_id = p.id
          ORDER BY i.is_primary DESC, i.sort_order ASC
          LIMIT 1
        ) AS primary_image
      FROM shop_products p
      WHERE p.status = 'published'
      ORDER BY p.sort_order ASC, p.published_at DESC
    `).all();

    const products = result.results || [];

    // Kategorien gehören zur Produktübersicht, nicht nur zur Detailansicht.
    // Ein gemeinsamer Join vermeidet eine separate Anfrage pro Produkt.
    const categoryResult = await env.DB.prepare(`
      SELECT
        pc.product_id,
        c.id,
        c.name,
        c.slug
      FROM shop_product_categories pc
      JOIN shop_categories c ON c.id = pc.category_id
      JOIN shop_products p ON p.id = pc.product_id
      WHERE p.status = 'published'
        AND c.status = 'active'
      ORDER BY c.sort_order ASC, c.name ASC
    `).all();

    const categoriesByProduct = new Map();
    for (const row of categoryResult.results || []) {
      if (!categoriesByProduct.has(row.product_id)) {
        categoriesByProduct.set(row.product_id, []);
      }
      categoriesByProduct.get(row.product_id).push({
        id: row.id,
        name: row.name,
        slug: row.slug
      });
    }

    const productsWithCategories = products.map(product => ({
      ...product,
      categories: categoriesByProduct.get(product.id) || []
    }));

    return json({ success: true, products: productsWithCategories });
  }

  return json({ error: "Shop-Endpunkt nicht gefunden." }, 404);
}




