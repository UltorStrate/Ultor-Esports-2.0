function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store" }
  });
}

async function getCurrentUser(request, env, auth) {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user) return { error: json({ error: "Nicht angemeldet." }, 401) };

  const user = await env.DB.prepare(
    "SELECT id, name, email, status, is_owner FROM users WHERE id = ?"
  ).bind(session.user.id).first();

  if (!user || user.status !== "approved") {
    return { error: json({ error: "Zugriff nicht freigegeben." }, 403) };
  }

  const rows = await env.DB.prepare(`
    SELECT p.name
    FROM user_permissions up
    JOIN permissions p ON p.id = up.permission_id
    WHERE up.user_id = ?
  `).bind(user.id).all();

  return {
    user,
    permissions: user.is_owner === 1 ? ["*"] : (rows.results || []).map(row => row.name)
  };
}

function can(current, permission) {
  return current.user.is_owner === 1 ||
    current.permissions.includes("*") ||
    current.permissions.includes(permission);
}

async function audit(env, userId, action, orderId, details = null) {
  await env.DB.prepare(`
    INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details)
    VALUES (?, ?, ?, 'shop_order', ?, ?)
  `).bind(
    crypto.randomUUID(),
    userId,
    action,
    orderId,
    details ? JSON.stringify(details) : null
  ).run();
}

export async function handleAdminOrdersApi(request, env, auth) {
  const current = await getCurrentUser(request, env, auth);
  if (current.error) return current.error;

  if (!can(current, "shop.orders.view")) {
    return json({ error: "Keine Berechtigung zum Anzeigen von Bestellungen." }, 403);
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method.toUpperCase();

  if (path === "/api/admin/shop/orders" && method === "GET") {
    const status = url.searchParams.get("status");
    const query = (url.searchParams.get("q") || "").trim().slice(0, 120);
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 50, 1), 100);
    const offset = Math.max(Number(url.searchParams.get("offset")) || 0, 0);

    const rows = await env.DB.prepare(`
      SELECT
        o.id, o.order_number, o.customer_email, o.customer_name,
        o.currency, o.total_cents, o.payment_status,
        CASE
          WHEN EXISTS (SELECT 1 FROM shop_fulfillment_orders fo WHERE fo.order_id = o.id AND fo.status = 'failed') THEN 'failed'
          WHEN EXISTS (SELECT 1 FROM shop_fulfillment_orders fo WHERE fo.order_id = o.id)
            AND NOT EXISTS (SELECT 1 FROM shop_fulfillment_orders fo WHERE fo.order_id = o.id AND fo.status <> 'cancelled') THEN 'cancelled'
          WHEN EXISTS (SELECT 1 FROM shop_fulfillment_orders fo WHERE fo.order_id = o.id)
            AND NOT EXISTS (SELECT 1 FROM shop_fulfillment_orders fo WHERE fo.order_id = o.id AND fo.status <> 'delivered') THEN 'delivered'
          WHEN EXISTS (SELECT 1 FROM shop_fulfillment_orders fo WHERE fo.order_id = o.id)
            AND EXISTS (SELECT 1 FROM shop_fulfillment_orders fo WHERE fo.order_id = o.id AND fo.status IN ('shipped','delivered'))
            AND NOT EXISTS (SELECT 1 FROM shop_fulfillment_orders fo WHERE fo.order_id = o.id AND fo.status NOT IN ('shipped','delivered','cancelled')) THEN 'shipped'
          WHEN EXISTS (SELECT 1 FROM shop_fulfillment_orders fo WHERE fo.order_id = o.id AND fo.status IN ('in_production','ready_to_ship')) THEN 'in_production'
          WHEN EXISTS (SELECT 1 FROM shop_fulfillment_orders fo WHERE fo.order_id = o.id AND fo.status = 'submitted') THEN 'submitted'
          WHEN EXISTS (SELECT 1 FROM shop_fulfillment_orders fo WHERE fo.order_id = o.id) THEN 'queued'
          ELSE o.fulfillment_status
        END AS fulfillment_status,
        o.order_status, o.tracking_number,
        o.created_at, o.updated_at,
        (SELECT COUNT(*) FROM shop_order_items i WHERE i.order_id = o.id) AS item_count,
        (SELECT COUNT(*) FROM shop_fulfillment_orders fo
          WHERE fo.order_id = o.id AND fo.fulfillment_type = 'manual'
            AND fo.status IN ('awaiting_supplier', 'queued', 'failed')) AS manual_action_count,
        (SELECT COUNT(*) FROM shop_fulfillment_orders fo
          WHERE fo.order_id = o.id AND fo.fulfillment_type = 'printful') AS printful_fulfillment_count,
        (SELECT COUNT(*) FROM shop_fulfillment_orders fo
          WHERE fo.order_id = o.id) AS split_fulfillment_count
      FROM shop_orders o
      WHERE (? IS NULL OR o.order_status = ?)
        AND (? = '' OR o.order_number LIKE ? OR o.customer_email LIKE ? OR o.customer_name LIKE ?)
      ORDER BY o.created_at DESC
      LIMIT ? OFFSET ?
    `).bind(
      status || null, status || null,
      query, `%${query}%`, `%${query}%`, `%${query}%`,
      limit, offset
    ).all();

    return json({ success: true, orders: rows.results || [], limit, offset });
  }

  const detailMatch = path.match(/^\/api\/admin\/shop\/orders\/([0-9a-f-]+)$/i);
  if (detailMatch && method === "GET") {
    const orderId = detailMatch[1];
    const order = await env.DB.prepare(
      "SELECT * FROM shop_orders WHERE id = ?"
    ).bind(orderId).first();
    if (!order) return json({ error: "Bestellung nicht gefunden." }, 404);

    const [items, events, fulfillment, fulfillmentOrders] = await Promise.all([
      env.DB.prepare(
        "SELECT * FROM shop_order_items WHERE order_id = ? ORDER BY created_at ASC"
      ).bind(orderId).all(),
      env.DB.prepare(
        "SELECT id, event_type, message, details_json, actor_user_id, created_at FROM shop_order_events WHERE order_id = ? ORDER BY created_at DESC"
      ).bind(orderId).all(),
      env.DB.prepare(
        "SELECT status, printful_order_id, last_error, attempt_count, next_retry_at, submitted_at, updated_at FROM shop_printful_fulfillments WHERE order_id = ?"
      ).bind(orderId).first(),
      env.DB.prepare(`
        SELECT fo.*,
          (SELECT COUNT(*) FROM shop_fulfillment_items fi WHERE fi.fulfillment_order_id = fo.id) AS item_count
        FROM shop_fulfillment_orders fo
        WHERE fo.order_id = ?
        ORDER BY fo.created_at ASC
      `).bind(orderId).all()
    ]);

    const fulfillmentItems = await Promise.all((fulfillmentOrders.results || []).map(async fo => {
      const rows = await env.DB.prepare(`
        SELECT fi.id, fi.quantity, oi.product_name, oi.variant_name, oi.sku
        FROM shop_fulfillment_items fi
        JOIN shop_order_items oi ON oi.id = fi.order_item_id
        WHERE fi.fulfillment_order_id = ?
        ORDER BY oi.created_at ASC
      `).bind(fo.id).all();
      return { ...fo, items: rows.results || [] };
    }));

    return json({
      success: true,
      order,
      items: items.results || [],
      events: events.results || [],
      fulfillment: fulfillment || null,
      fulfillment_orders: fulfillmentItems
    });
  }

  const fulfillmentMatch = path.match(/^\/api\/admin\/shop\/orders\/([0-9a-f-]+)\/fulfillment\/([0-9a-f-]+)$/i);
  if (fulfillmentMatch && method === "PATCH") {
    if (!can(current, "shop.fulfillment.manage")) {
      return json({ error: "Keine Berechtigung zur Fulfillment-Verwaltung." }, 403);
    }
    let body;
    try { body = await request.json(); } catch { body = null; }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json({ error: "Ungültige Fulfillment-Daten." }, 400);
    }
    const fulfillmentOrderId = fulfillmentMatch[2];
    const orderId = fulfillmentMatch[1];
    const existing = await env.DB.prepare(
      "SELECT * FROM shop_fulfillment_orders WHERE id = ? AND order_id = ?"
    ).bind(fulfillmentOrderId, orderId).first();
    if (!existing) return json({ error: "Fulfillment-Auftrag nicht gefunden." }, 404);

    const allowed = ["queued", "awaiting_supplier", "submitted", "in_production", "ready_to_ship", "shipped", "delivered", "failed", "cancelled"];
    const status = body.status === undefined ? existing.status : String(body.status);
    if (!allowed.includes(status)) return json({ error: "Ungültiger Fulfillment-Status." }, 400);
    if (existing.fulfillment_type === "printful" && status === "awaiting_supplier") {
      return json({ error: "Der Status „Manuelle Bestellung erforderlich“ ist nur für manuelle Fulfillment-Aufträge zulässig." }, 400);
    }

    // Fulfillment progress must not silently move backwards. A failed order
    // may be retried only from the unsubmitted state and without a provider ref.
    const transitionMap = {
      queued: ["queued", "awaiting_supplier", "submitted", "in_production", "ready_to_ship", "shipped", "delivered", "failed", "cancelled"],
      awaiting_supplier: ["awaiting_supplier", "submitted", "in_production", "ready_to_ship", "shipped", "delivered", "failed", "cancelled"],
      submitted: ["submitted", "in_production", "ready_to_ship", "shipped", "delivered", "failed"],
      in_production: ["in_production", "ready_to_ship", "shipped", "delivered", "failed"],
      ready_to_ship: ["ready_to_ship", "shipped", "delivered", "failed"],
      shipped: ["shipped", "delivered", "failed"],
      delivered: ["delivered"],
      failed: ["failed", "cancelled"],
      cancelled: ["cancelled"]
    };
    const retryFromFailed = existing.status === "failed" &&
      !existing.provider_order_reference &&
      ["queued", "awaiting_supplier"].includes(status);
    if (!transitionMap[existing.status]?.includes(status) && !retryFromFailed) {
      return json({
        error: "Dieser Statuswechsel ist nicht zulässig. Fulfillment-Fortschritt kann nicht zurückgesetzt werden.",
        code: "FULFILLMENT_INVALID_STATUS_TRANSITION"
      }, 409);
    }

    const providerName = body.provider_name === undefined ? existing.provider_name : String(body.provider_name).trim().slice(0, 160) || null;
    const providerReference = body.provider_order_reference === undefined ? existing.provider_order_reference : String(body.provider_order_reference).trim().slice(0, 160) || null;
    const trackingNumber = body.tracking_number === undefined ? existing.tracking_number : String(body.tracking_number).trim().slice(0, 160) || null;
    const trackingUrl = body.tracking_url === undefined ? existing.tracking_url : String(body.tracking_url).trim().slice(0, 1000) || null;
    if (trackingUrl && !/^https:\/\//i.test(trackingUrl)) return json({ error: "Tracking-Links müssen mit https:// beginnen." }, 400);
    const internalNote = body.internal_note === undefined ? existing.internal_note : String(body.internal_note).trim().slice(0, 4000) || null;
    const eventMessage = body.message === undefined ? "Fulfillment-Auftrag aktualisiert." : String(body.message).trim().slice(0, 500);

    // Prevent statuses that imply a confirmed supplier hand-off or dispatch
    // without the corresponding operational details.
    if (status === "cancelled" &&
        (["submitted", "in_production", "ready_to_ship", "shipped", "delivered"].includes(existing.status) ||
         Boolean(existing.provider_order_reference))) {
      return json({
        error: "Dieser Fulfillment-Auftrag wurde bereits an den Anbieter übergeben oder weiterverarbeitet und kann nicht mehr im CMS abgebrochen werden.",
        code: "FULFILLMENT_CANNOT_CANCEL_AFTER_HANDOFF"
      }, 409);
    }
    if (["submitted", "in_production", "ready_to_ship", "shipped", "delivered"].includes(status) &&
        !providerReference) {
      return json({
        error: "Bitte hinterlege zuerst die Bestellreferenz des Lieferanten bzw. die Printful-Auftragsreferenz.",
        code: "FULFILLMENT_PROVIDER_REFERENCE_REQUIRED"
      }, 400);
    }
    if (["shipped", "delivered"].includes(status) && !trackingNumber && !trackingUrl) {
      return json({
        error: "Für den Status „Versendet“ oder „Zugestellt“ muss eine Sendungsnummer oder ein Tracking-Link hinterlegt sein.",
        code: "FULFILLMENT_TRACKING_REQUIRED"
      }, 400);
    }

    await env.DB.batch([
      env.DB.prepare(`
        UPDATE shop_fulfillment_orders SET
          status = ?, provider_name = ?, provider_order_reference = ?,
          tracking_number = ?, tracking_url = ?, internal_note = ?,
          submitted_at = CASE WHEN ? IN ('submitted','in_production','ready_to_ship','shipped','delivered') THEN COALESCE(submitted_at, CURRENT_TIMESTAMP) ELSE submitted_at END,
          shipped_at = CASE WHEN ? IN ('shipped','delivered') THEN COALESCE(shipped_at, CURRENT_TIMESTAMP) ELSE shipped_at END,
          delivered_at = CASE WHEN ? = 'delivered' THEN COALESCE(delivered_at, CURRENT_TIMESTAMP) ELSE delivered_at END,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND order_id = ?
      `).bind(status, providerName, providerReference, trackingNumber, trackingUrl, internalNote, status, status, status, fulfillmentOrderId, orderId),
      env.DB.prepare(`
        UPDATE shop_orders SET fulfillment_status = (
          SELECT CASE
            WHEN SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) > 0 THEN 'failed'
            WHEN COUNT(*) > 0 AND SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) = COUNT(*) THEN 'cancelled'
            WHEN COUNT(*) > 0 AND SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) = COUNT(*) THEN 'delivered'
            WHEN COUNT(*) > 0 AND SUM(CASE WHEN status IN ('shipped','delivered','cancelled') THEN 1 ELSE 0 END) = COUNT(*) AND SUM(CASE WHEN status IN ('shipped','delivered') THEN 1 ELSE 0 END) > 0 THEN 'shipped'
            WHEN SUM(CASE WHEN status IN ('in_production','ready_to_ship') THEN 1 ELSE 0 END) > 0 THEN 'in_production'
            WHEN SUM(CASE WHEN status = 'submitted' THEN 1 ELSE 0 END) > 0 THEN 'submitted'
            ELSE 'queued'
          END
          FROM shop_fulfillment_orders WHERE order_id = ?
        ), updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).bind(orderId, orderId),
      env.DB.prepare(`
        INSERT INTO shop_fulfillment_events (id, fulfillment_order_id, event_type, message, details_json, actor_user_id)
        VALUES (?, ?, 'admin_updated', ?, ?, ?)
      `).bind(crypto.randomUUID(), fulfillmentOrderId, eventMessage || "Fulfillment-Auftrag aktualisiert.", JSON.stringify({
        previous_status: existing.status,
        status,
        previous_provider_name: existing.provider_name,
        provider_name: providerName,
        previous_provider_order_reference: existing.provider_order_reference,
        provider_order_reference: providerReference,
        previous_tracking_number: existing.tracking_number,
        tracking_number: trackingNumber,
        previous_tracking_url: existing.tracking_url,
        tracking_url: trackingUrl
      }), current.user.id),
      env.DB.prepare(`
        INSERT INTO shop_order_events (id, order_id, event_type, message, details_json, actor_user_id)
        VALUES (?, ?, 'fulfillment_updated', ?, ?, ?)
      `).bind(crypto.randomUUID(), orderId, "Fulfillment aktualisiert: " + existing.status + " → " + status + ".", JSON.stringify({
        fulfillment_order_id: fulfillmentOrderId,
        previous_status: existing.status,
        status,
        provider_name: providerName,
        provider_order_reference: providerReference,
        tracking_number: trackingNumber,
        tracking_url: trackingUrl
      }), current.user.id)
    ]);
    await audit(env, current.user.id, "shop.fulfillment.updated", fulfillmentOrderId, {
      order_id: orderId,
      previous_status: existing.status,
      status,
      previous_provider_order_reference: existing.provider_order_reference,
      provider_order_reference: providerReference,
      tracking_number: trackingNumber,
      tracking_url: trackingUrl
    });
    return json({ success: true, message: "Fulfillment-Auftrag wurde aktualisiert." });
  }

  const statusMatch = path.match(/^\/api\/admin\/shop\/orders\/([0-9a-f-]+)\/status$/i);
  if (statusMatch && method === "POST") {
    if (!can(current, "shop.orders.manage")) {
      return json({ error: "Keine Berechtigung zum Bearbeiten von Bestellungen." }, 403);
    }
    let body;
    try { body = await request.json(); } catch { body = null; }
    const nextStatus = typeof body?.order_status === "string" ? body.order_status : "";
    const allowedStatuses = ["pending_payment", "confirmed", "processing", "completed", "on_hold"];
    if (!allowedStatuses.includes(nextStatus)) return json({ error: "Ungültiger Bestellstatus. Stornierungen bitte über die Stornoaktion ausführen." }, 400);
    const orderId = statusMatch[1];
    const order = await env.DB.prepare("SELECT id, order_number, order_status FROM shop_orders WHERE id = ?").bind(orderId).first();
    if (!order) return json({ error: "Bestellung nicht gefunden." }, 404);
    if (order.order_status === "cancelled") return json({ error: "Eine stornierte Bestellung kann nicht erneut aktiviert werden." }, 409);
    if (order.order_status === nextStatus) return json({ success: true, message: "Der Bestellstatus ist bereits aktuell." });

    const statusLabels = { pending_payment: "Zahlung ausstehend", confirmed: "Bestätigt", processing: "In Bearbeitung", completed: "Abgeschlossen", on_hold: "Zurückgestellt" };
    await env.DB.batch([
      env.DB.prepare("UPDATE shop_orders SET order_status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(nextStatus, orderId),
      env.DB.prepare("INSERT INTO shop_order_events (id, order_id, event_type, message, details_json, actor_user_id) VALUES (?, ?, 'admin_status_changed', ?, ?, ?)").bind(
        crypto.randomUUID(), orderId,
        "Bestellstatus geändert: " + (statusLabels[order.order_status] || order.order_status) + " → " + statusLabels[nextStatus] + ".",
        JSON.stringify({ from: order.order_status, to: nextStatus }), current.user.id
      )
    ]);
    await audit(env, current.user.id, "shop.order.status_updated", orderId, { order_number: order.order_number, from: order.order_status, to: nextStatus });
    return json({ success: true, message: "Bestellstatus wurde aktualisiert." });
  }

  const noteMatch = path.match(/^\/api\/admin\/shop\/orders\/([0-9a-f-]+)\/note$/i);
  if (noteMatch && method === "POST") {
    if (!can(current, "shop.orders.manage")) {
      return json({ error: "Keine Berechtigung zum Bearbeiten von Bestellungen." }, 403);
    }
    let body;
    try { body = await request.json(); } catch { body = null; }
    const note = typeof body?.note === "string" ? body.note.trim() : "";
    if (!note || note.length > 4000) {
      return json({ error: "Die interne Notiz muss zwischen 1 und 4.000 Zeichen lang sein." }, 400);
    }

    const orderId = noteMatch[1];
    const order = await env.DB.prepare(
      "SELECT id FROM shop_orders WHERE id = ?"
    ).bind(orderId).first();
    if (!order) return json({ error: "Bestellung nicht gefunden." }, 404);

    await env.DB.batch([
      env.DB.prepare(
        "UPDATE shop_orders SET internal_note = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
      ).bind(note, orderId),
      env.DB.prepare(`
        INSERT INTO shop_order_events (id, order_id, event_type, message, actor_user_id)
        VALUES (?, ?, 'admin_note', ?, ?)
      `).bind(crypto.randomUUID(), orderId, "Interne Notiz aktualisiert.", current.user.id)
    ]);
    await audit(env, current.user.id, "shop.order.note_updated", orderId);
    return json({ success: true, message: "Interne Notiz gespeichert." });
  }


  const orderActionMatch = path.match(/^\/api\/admin\/shop\/orders\/([0-9a-f-]+)\/(cancel|delete)$/i);
  if (orderActionMatch && method === "POST") {
    if (!can(current, "shop.orders.manage")) {
      return json({ error: "Keine Berechtigung zum Verwalten von Bestellungen." }, 403);
    }

    const orderId = orderActionMatch[1];
    const action = orderActionMatch[2].toLowerCase();
    const order = await env.DB.prepare(`
      SELECT id, order_number, payment_status, fulfillment_status,
             order_status, printful_order_id
      FROM shop_orders WHERE id = ?
    `).bind(orderId).first();
    if (!order) return json({ error: "Bestellung nicht gefunden." }, 404);

    const fulfillment = await env.DB.prepare(`
      SELECT status, printful_order_id, submitted_at
      FROM shop_printful_fulfillments WHERE order_id = ?
    `).bind(orderId).first();

    const splitFulfillments = await env.DB.prepare(`
      SELECT id, fulfillment_type, status, provider_order_reference
      FROM shop_fulfillment_orders
      WHERE order_id = ?
    `).bind(orderId).all();
    const splitRows = splitFulfillments.results || [];
    const fulfillmentAlreadyStarted = splitRows.some(row =>
      ["submitted", "in_production", "ready_to_ship", "shipped", "delivered"].includes(row.status) ||
      Boolean(row.provider_order_reference)
    );

    const alreadySentToPrintful =
      order.printful_order_id !== null ||
      (fulfillment && (
        fulfillment.printful_order_id !== null ||
        fulfillment.submitted_at !== null ||
        !["not_submitted", "failed", "cancelled"].includes(fulfillment.status)
      ));

    if (order.payment_status === "paid" ||
        order.payment_status === "refunded" ||
        order.payment_status === "partially_refunded") {
      return json({ error: "Diese Bestellung hat einen Zahlungsvorgang. Bitte nicht löschen oder hier stornieren; eine ordnungsgemäße Rückabwicklung ist erforderlich." }, 409);
    }

    if (alreadySentToPrintful || fulfillmentAlreadyStarted) {
      return json({
        error: "Mindestens eine Teillieferung wurde bereits an einen Anbieter übergeben oder weiterverarbeitet. Die Gesamtbestellung kann hier nicht storniert bzw. gelöscht werden.",
        code: "FULFILLMENT_ALREADY_STARTED"
      }, 409);
    }

    if (action === "cancel") {
      if (order.order_status === "cancelled") {
        return json({ success: true, message: "Die Bestellung ist bereits storniert." });
      }
      await env.DB.batch([
        env.DB.prepare(`
          UPDATE shop_orders
          SET order_status = 'cancelled',
              payment_status = CASE WHEN payment_status IN ('unpaid','pending','failed') THEN 'cancelled' ELSE payment_status END,
              fulfillment_status = 'cancelled',
              cancelled_at = CURRENT_TIMESTAMP,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).bind(orderId),
        env.DB.prepare(`
          UPDATE shop_fulfillment_orders
          SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP
          WHERE order_id = ? AND status IN ('queued', 'awaiting_supplier', 'failed')
        `).bind(orderId),
        env.DB.prepare(`
          INSERT INTO shop_order_events (id, order_id, event_type, message, actor_user_id)
          VALUES (?, ?, 'admin_cancelled', 'Bestellung wurde im CMS storniert.', ?)
        `).bind(crypto.randomUUID(), orderId, current.user.id)
      ]);
      await audit(env, current.user.id, "shop.order.cancelled", orderId, { order_number: order.order_number });
      return json({ success: true, message: "Bestellung wurde storniert." });
    }

    if (action === "delete") {
      if (!["unpaid", "pending", "failed", "cancelled"].includes(order.payment_status) ||
          !["unfulfilled", "cancelled"].includes(order.fulfillment_status)) {
        return json({ error: "Nur unbezahlte und nicht erfüllte Bestellungen können endgültig gelöscht werden." }, 409);
      }
      await env.DB.batch([
        env.DB.prepare(`
          INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details)
          VALUES (?, ?, 'shop.order.deleted', 'shop_order', ?, ?)
        `).bind(
          crypto.randomUUID(), current.user.id, orderId,
          JSON.stringify({ order_number: order.order_number, reason: "admin_delete" })
        ),
        // Release tracked inventory through the cancellation trigger before
        // deleting the order and its item history.
        env.DB.prepare("UPDATE shop_orders SET order_status = 'cancelled', cancelled_at = COALESCE(cancelled_at, CURRENT_TIMESTAMP), updated_at = CURRENT_TIMESTAMP WHERE id = ? AND order_status <> 'cancelled'").bind(orderId),
        env.DB.prepare("DELETE FROM shop_orders WHERE id = ?").bind(orderId)
      ]);
      return json({ success: true, message: "Unbezahlte Testbestellung wurde endgültig gelöscht." });
    }
  }

  // Payment and fulfillment states are deliberately not editable via the CMS.
  // They must be changed only by verified payment-provider webhooks and the
  // idempotent Printful fulfillment worker added in a later phase.
  return json({ error: "Bestell-Endpunkt nicht gefunden." }, 404);
}
