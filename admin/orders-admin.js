(() => {
  "use strict";

  const root = document.getElementById("ultorOrdersPanel");
  if (!root) return;

  const testModeBanner = document.createElement("div");
  testModeBanner.className = "ultor-test-mode-banner";
  testModeBanner.setAttribute("role", "status");
  testModeBanner.textContent = "Shop-Testmodus wird geprüft …";
  root.prepend(testModeBanner);

  fetch("/api/checkout/config", { credentials: "same-origin", cache: "no-store" })
    .then(response => response.ok ? response.json() : Promise.reject(new Error("Konfiguration nicht verfügbar")))
    .then(config => {
      if (config.mode === "test" && config.checkout_available &&
          config.payments_enabled === false && config.printful_submission_enabled === false) {
        testModeBanner.textContent = "TESTBETRIEB AKTIV · Testbestellungen werden intern gespeichert. Keine Zahlung und keine Übermittlung an Printful.";
        testModeBanner.classList.add("is-active");
      } else {
        testModeBanner.textContent = "CHECKOUT NICHT FREIGESCHALTET · Zahlungen und externe Auftragsübermittlung sind deaktiviert.";
        testModeBanner.classList.add("is-disabled");
      }
    })
    .catch(() => {
      testModeBanner.textContent = "Shop-Konfiguration konnte nicht geprüft werden. Checkout-Status bitte über die Serverkonfiguration kontrollieren.";
      testModeBanner.classList.add("is-disabled");
    });

  const $ = id => document.getElementById(id);
  const list = $("ultorOrdersList");
  const message = $("ultorOrdersMessage");
  const detail = $("ultorOrderDetail");
  const detailBody = $("ultorOrderDetailBody");
  const noteForm = $("ultorOrderNoteForm");
  const noteInput = $("ultorOrderInternalNote");
  let selectedOrderId = null;
  let canManage = false;
  let canManageFulfillment = false;
  let searchTimer = null;

  const labels = {
    pending_payment: "Zahlung ausstehend",
    confirmed: "Bestätigt",
    processing: "In Bearbeitung",
    completed: "Abgeschlossen",
    cancelled: "Storniert",
    on_hold: "Zurückgestellt",
    unpaid: "Nicht bezahlt",
    pending: "Ausstehend",
    paid: "Bezahlt",
    failed: "Fehlgeschlagen",
    refunded: "Erstattet",
    partially_refunded: "Teilweise erstattet",
    unfulfilled: "Nicht erfüllt",
    queued: "Warteschlange",
    awaiting_supplier: "Manuelle Bestellung erforderlich",
    ready_to_ship: "Versandbereit",
    submitted: "An Printful übermittelt",
    in_production: "In Produktion",
    shipped: "Versendet",
    delivered: "Zugestellt",
    not_submitted: "Noch nicht übermittelt"
  };

  function setMessage(text, type = "") {
    message.textContent = text;
    message.className = "message" + (type ? " " + type : "");
  }
  function node(tag, text, className) {
    const el = document.createElement(tag);
    if (text !== undefined && text !== null) el.textContent = text;
    if (className) el.className = className;
    return el;
  }
  function money(cents, currency = "EUR") {
    return new Intl.NumberFormat("de-DE", { style: "currency", currency }).format((Number(cents) || 0) / 100);
  }
  function date(value) {
    if (!value) return "–";
    const normalized = String(value).includes("T") ? value : String(value).replace(" ", "T") + "Z";
    const d = new Date(normalized);
    return Number.isNaN(d.getTime()) ? value : d.toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" });
  }
  function label(value) { return labels[value] || value || "–"; }

  async function api(path, options = {}) {
    const response = await fetch(path, {
      credentials: "same-origin",
      cache: "no-store",
      ...options,
      headers: { "Accept": "application/json", ...(options.headers || {}) }
    });
    const raw = await response.text();
    let data = {};
    try { data = raw ? JSON.parse(raw) : {}; } catch { throw new Error("Ungültige Serverantwort."); }
    if (!response.ok) throw new Error(data.error || data.message || "Fehler " + response.status);
    return data;
  }

  async function loadOrders() {
    list.replaceChildren(node("p", "Bestellungen werden geladen …", "muted"));
    setMessage("");
    const params = new URLSearchParams({ limit: "100" });
    const q = $("ultorOrdersSearch").value.trim();
    const status = $("ultorOrdersStatus").value;
    if (q) params.set("q", q);
    if (status) params.set("status", status);
    try {
      const data = await api("/api/admin/shop/orders?" + params.toString());
      list.replaceChildren();
      if (!data.orders?.length) {
        list.append(node("p", "Keine Bestellungen gefunden.", "muted"));
        return;
      }
      data.orders.forEach(order => {
        const row = node("article", null, "ultor-order-row");
        const identity = node("div");
        identity.append(node("strong", order.order_number), node("small", date(order.created_at)));
        const customer = node("div");
        customer.append(node("strong", order.customer_name), node("small", order.customer_email));
        const total = node("div");
        total.append(node("strong", money(order.total_cents, order.currency)), node("small", (order.item_count || 0) + " Position(en)"));
        const statusBox = node("div");
        statusBox.append(node("span", label(order.order_status), "ultor-order-pill"));
        statusBox.append(node("small", label(order.payment_status) + " · " + label(order.fulfillment_status)));
        if (Number(order.manual_action_count) > 0) {
          statusBox.append(node("span", "Manuelle Bestellung erforderlich", "ultor-order-pill ultor-order-pill-warning"));
        }
        if (Number(order.split_fulfillment_count) > 1) {
          statusBox.append(node("span", "Gemischte Abwicklung", "ultor-order-pill"));
          statusBox.append(node("small", "Aufgeteilt: " + order.split_fulfillment_count + " Teilaufträge"));
        } else if (Number(order.printful_fulfillment_count) > 0) {
          statusBox.append(node("span", "Printful-Abwicklung", "ultor-order-pill"));
        }
        const button = node("button", "Details", "secondary-button");
        button.type = "button";
        button.addEventListener("click", () => loadOrderDetail(order.id));
        row.append(identity, customer, total, statusBox, button);
        list.append(row);
      });
    } catch (error) {
      list.replaceChildren(node("p", "Bestellungen konnten nicht geladen werden.", "muted"));
      setMessage(error.message, "error");
    }
  }

  function detailCard(title, value) {
    const card = node("div", null, "ultor-order-detail-card");
    card.append(node("span", title), node("strong", value || "–"));
    return card;
  }

  async function loadOrderDetail(id) {
    try {
      const data = await api("/api/admin/shop/orders/" + encodeURIComponent(id));
      const order = data.order;
      selectedOrderId = id;
      $("ultorOrderDetailTitle").textContent = order.order_number;
      detailBody.replaceChildren();
      const grid = node("div", null, "ultor-order-detail-grid");
      const address = [order.shipping_name, order.shipping_company, order.shipping_address1, order.shipping_address2, [order.shipping_postal_code, order.shipping_city].filter(Boolean).join(" "), order.shipping_state, order.shipping_country_code, order.shipping_phone].filter(Boolean).join("\n");
      const contact = [order.customer_name, order.customer_email, order.customer_phone].filter(Boolean).join("\n");
      grid.append(
        detailCard("Kunde", contact),
        detailCard("Lieferadresse", address),
        detailCard("Zahlungsstatus", label(order.payment_status)),
        detailCard("Versand / Fulfillment", label(order.fulfillment_status)),
        detailCard("Bestellstatus", label(order.order_status)),
        detailCard("Bestelldatum", date(order.created_at))
      );
      detailBody.append(grid);

      if (canManage && order.order_status !== "cancelled") {
        const statusPanel = node("div", null, "ultor-order-status-editor");
        statusPanel.append(node("h4", "Bestellstatus bearbeiten"));
        const controls = node("div", null, "ultor-order-status-controls");
        const select = node("select");
        select.setAttribute("aria-label", "Neuer Bestellstatus");
        const statusOptions = [
          ["pending_payment", "Zahlung ausstehend"],
          ["confirmed", "Bestätigt"],
          ["processing", "In Bearbeitung"],
          ["completed", "Abgeschlossen"],
          ["on_hold", "Zurückgestellt"]
        ];
        statusOptions.forEach(([value, text]) => {
          const option = node("option", text);
          option.value = value;
          select.append(option);
        });
        select.value = order.order_status;
        const saveStatus = node("button", "Status speichern", "primary-button");
        saveStatus.type = "button";
        saveStatus.addEventListener("click", () => updateOrderStatus(select.value, order.order_number));
        controls.append(select, saveStatus);
        statusPanel.append(controls);
        statusPanel.append(node("p", "Zahlungs- und Versandstatus werden automatisch aus verifizierten Systemmeldungen übernommen.", "muted"));
        detailBody.append(statusPanel);
      }

      if (canManage) {
        const actions = node("div", null, "ultor-order-admin-actions");
        const fulfillmentRows = data.fulfillment_orders || [];
        const splitStarted = fulfillmentRows.some(item =>
          ["submitted", "in_production", "ready_to_ship", "shipped", "delivered"].includes(item.status) ||
          Boolean(item.provider_order_reference)
        );
        const legacyStarted = Boolean(order.printful_order_id) ||
          Boolean(data.fulfillment && (
            data.fulfillment.printful_order_id ||
            data.fulfillment.submitted_at ||
            !["not_submitted", "failed", "cancelled"].includes(data.fulfillment.status)
          ));
        const paymentLocked = ["paid", "refunded", "partially_refunded"].includes(order.payment_status);
        const fulfillmentLocked = splitStarted || legacyStarted;
        const alreadyCancelled = order.order_status === "cancelled";
        const cancelButton = node("button", "Bestellung stornieren", "secondary-button");
        cancelButton.type = "button";
        cancelButton.disabled = alreadyCancelled || paymentLocked || fulfillmentLocked;
        cancelButton.title = alreadyCancelled
          ? "Die Bestellung ist bereits storniert."
          : paymentLocked
            ? "Bei bezahlten oder erstatteten Bestellungen ist eine separate Rückabwicklung erforderlich."
            : fulfillmentLocked
              ? "Mindestens ein Fulfillment-Auftrag wurde bereits an einen Anbieter übergeben."
              : "";
        cancelButton.addEventListener("click", () => changeOrderAction("cancel", order.order_number));
        const deleteButton = node("button", "Endgültig löschen", "danger-button");
        deleteButton.type = "button";
        const deleteAllowed = ["unpaid", "pending", "failed", "cancelled"].includes(order.payment_status) &&
          ["unfulfilled", "cancelled"].includes(order.fulfillment_status) &&
          (alreadyCancelled || order.fulfillment_status === "unfulfilled");
        deleteButton.disabled = !deleteAllowed || paymentLocked || fulfillmentLocked;
        deleteButton.title = deleteButton.disabled
          ? paymentLocked
            ? "Zahlungsvorgänge müssen separat rückabgewickelt werden."
            : fulfillmentLocked
              ? "Bereits übergebene Fulfillment-Aufträge verhindern das Löschen."
              : "Nur unbezahlte, nicht erfüllte oder bereits stornierte Bestellungen können gelöscht werden."
          : "Bestellung und zugehörige Historie endgültig löschen.";
        deleteButton.addEventListener("click", () => changeOrderAction("delete", order.order_number));
        actions.append(cancelButton, deleteButton);
        detailBody.append(actions);
        if (paymentLocked || fulfillmentLocked) {
          detailBody.append(node("p",
            paymentLocked
              ? "Storno/Löschung gesperrt: Für diese Bestellung ist ein Zahlungsvorgang dokumentiert."
              : "Storno/Löschung gesperrt: Mindestens ein Fulfillment-Auftrag wurde bereits an einen Anbieter übergeben.",
            "muted"
          ));
        }
      }

      detailBody.append(node("h4", "Bestellpositionen"));
      const table = node("table", null, "ultor-order-items");
      const thead = node("thead"), header = node("tr");
      ["Produkt", "Variante / SKU", "Menge", "Einzelpreis", "Gesamt"].forEach(t => header.append(node("th", t)));
      thead.append(header); table.append(thead);
      const tbody = node("tbody");
      (data.items || []).forEach(item => {
        const tr = node("tr");
        [item.product_name, [item.variant_name, item.sku].filter(Boolean).join(" · ") || "–", String(item.quantity), money(item.unit_price_cents, order.currency), money(item.line_total_cents, order.currency)].forEach(v => tr.append(node("td", v)));
        tbody.append(tr);
      });
      table.append(tbody); detailBody.append(table);
      if (Array.isArray(data.fulfillment_orders) && data.fulfillment_orders.length) {
        detailBody.append(node("h4", "Fulfillment-Aufträge"));
        data.fulfillment_orders.forEach(fo => {
          const panel = node("section", null, "ultor-order-status-editor");
          const heading = node("div", null, "section-heading");
          heading.append(node("h4", fo.fulfillment_type === "printful" ? "Printful-Abwicklung" : "Manuelle Abwicklung"));
          heading.append(node("span", label(fo.status), "ultor-order-pill"));
          panel.append(heading);
          const itemSummary = (fo.items || []).map(item => item.product_name + (item.variant_name ? " – " + item.variant_name : "") + " × " + item.quantity).join("\n");
          panel.append(node("p", itemSummary || "Keine Positionen zugeordnet."));
          panel.append(node("p", "Anbieter: " + (fo.provider_name || "–") + " · Positionen: " + (fo.item_count || 0), "muted"));
          if (canManageFulfillment) {
            const grid = node("div", null, "shop-form-grid shop-form-grid-two");
            const field = (caption, value, type = "text") => {
              const wrap = node("label", caption);
              const input = node("input");
              input.type = type; input.value = value || "";
              wrap.append(input); grid.append(wrap); return input;
            };
            const statusWrap = node("label", "Fulfillment-Status");
            const statusSelect = node("select");
            [["queued","Warteschlange"],...(fo.fulfillment_type === "manual" ? [["awaiting_supplier","Manuelle Bestellung erforderlich"]] : []),["submitted","Übermittelt / bestellt"],["in_production","In Bearbeitung / Produktion"],["ready_to_ship","Versandbereit"],["shipped","Versendet"],["delivered","Zugestellt"],["failed","Fehlgeschlagen"],["cancelled","Abgebrochen"]].forEach(([value,title]) => {
              const option = node("option", title); option.value = value; statusSelect.append(option);
            });
            statusSelect.value = fo.status; statusWrap.append(statusSelect); grid.append(statusWrap);
            const provider = field("Lieferant / Anbieter", fo.provider_name);
            const reference = field("Lieferanten-Bestellnummer", fo.provider_order_reference);
            const tracking = field("Trackingnummer", fo.tracking_number);
            const trackingUrl = field("Tracking-Link (HTTPS)", fo.tracking_url, "url");
            const note = field("Interne Fulfillment-Notiz", fo.internal_note);
            const save = node("button", "Fulfillment speichern", "primary-button");
            save.type = "button";
            save.addEventListener("click", async () => {
              save.disabled = true;
              try {
                const result = await api("/api/admin/shop/orders/" + encodeURIComponent(id) + "/fulfillment/" + encodeURIComponent(fo.id), {
                  method: "PATCH", headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ status: statusSelect.value, provider_name: provider.value, provider_order_reference: reference.value, tracking_number: tracking.value, tracking_url: trackingUrl.value, internal_note: note.value })
                });
                setMessage(result.message || "Fulfillment gespeichert.", "success");
                await loadOrderDetail(id); await loadOrders();
              } catch (error) { setMessage(error.message, "error"); }
              finally { save.disabled = false; }
            });
            panel.append(grid, save);
          } else {
            panel.append(node("p", "Für Änderungen ist die Berechtigung shop.fulfillment.manage erforderlich.", "muted"));
          }
          detailBody.append(panel);
        });
      }
      const totals = node("div", null, "ultor-order-detail-grid");
      totals.append(detailCard("Zwischensumme", money(order.subtotal_cents, order.currency)), detailCard("Versand", money(order.shipping_cents, order.currency)), detailCard("Rabatt", money(order.discount_cents, order.currency)), detailCard("Gesamt", money(order.total_cents, order.currency)));
      detailBody.append(totals);
      if (order.customer_note) {
        detailBody.append(node("h4", "Kundenhinweis"), node("p", order.customer_note));
      }
      if (order.internal_note) noteInput.value = order.internal_note;
      else noteInput.value = "";
      detailBody.append(node("h4", "Ereignisprotokoll"));
      const events = node("div", null, "ultor-order-events");
      (data.events || []).forEach(event => {
        const item = node("div", null, "ultor-order-event");
        item.append(node("strong", event.message), node("small", label(event.event_type) + " · " + date(event.created_at)));
        events.append(item);
      });
      if (!data.events?.length) events.append(node("p", "Noch keine Ereignisse.", "muted"));
      detailBody.append(events);
      if (data.fulfillment) {
        detailBody.append(node("h4", "Printful-Fulfillment"));
        detailBody.append(node("p", "Status: " + label(data.fulfillment.status) + " · Versuche: " + data.fulfillment.attempt_count));
        if (data.fulfillment.last_error) detailBody.append(node("p", "Letzter Fehler: " + data.fulfillment.last_error));
      }
      noteForm.hidden = !canManage;
      detail.hidden = false;
      detail.scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (error) {
      setMessage(error.message, "error");
    }
  }

  async function updateOrderStatus(orderStatus, orderNumber) {
    if (!selectedOrderId || !canManage) return;
    if (!window.confirm(`Bestellstatus für ${orderNumber} auf „${label(orderStatus)}“ ändern?`)) return;
    try {
      const result = await api("/api/admin/shop/orders/" + encodeURIComponent(selectedOrderId) + "/status", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ order_status: orderStatus })
      });
      setMessage(result.message || "Bestellstatus aktualisiert.", "success");
      await loadOrderDetail(selectedOrderId);
      await loadOrders();
    } catch (error) {
      setMessage(error.message, "error");
    }
  }

  async function changeOrderAction(action, orderNumber) {
    if (!selectedOrderId || !canManage) return;
    const isDelete = action === "delete";
    const prompt = isDelete
      ? `Bestellung ${orderNumber} endgültig löschen? Dieser Vorgang kann nicht rückgängig gemacht werden. Nur unbezahlte, nicht erfüllte Bestellungen sind löschbar.`
      : `Bestellung ${orderNumber} stornieren? Die Bestellung bleibt danach im System dokumentiert.`;
    if (!window.confirm(prompt)) return;

    try {
      const result = await api("/api/admin/shop/orders/" + encodeURIComponent(selectedOrderId) + "/" + action, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}"
      });
      detail.hidden = true;
      selectedOrderId = null;
      setMessage(result.message || (isDelete ? "Bestellung gelöscht." : "Bestellung storniert."), "success");
      await loadOrders();
    } catch (error) {
      setMessage(error.message, "error");
    }
  }

  async function saveNote(event) {
    event.preventDefault();
    if (!selectedOrderId || !canManage) return;
    try {
      await api("/api/admin/shop/orders/" + encodeURIComponent(selectedOrderId) + "/note", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ note: noteInput.value })
      });
      setMessage("Interne Notiz wurde gespeichert.", "success");
      await loadOrderDetail(selectedOrderId);
    } catch (error) {
      setMessage(error.message, "error");
    }
  }

  $("ultorOrdersRefresh").addEventListener("click", loadOrders);
  $("ultorOrdersStatus").addEventListener("change", loadOrders);
  $("ultorOrdersSearch").addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(loadOrders, 250);
  });
  $("ultorOrderDetailClose").addEventListener("click", () => {
    detail.hidden = true;
    selectedOrderId = null;
  });
  noteForm.addEventListener("submit", saveNote);

  async function initialize() {
    try {
      const profile = await api("/api/admin/me");
      const permissions = profile.permissions || [];
      const owner = profile.user?.is_owner === 1 || profile.user?.is_owner === true || profile.user?.is_owner === "1";
      canManage = owner || permissions.includes("*") || permissions.includes("shop.orders.manage");
      canManageFulfillment = owner || permissions.includes("*") || permissions.includes("shop.fulfillment.manage");
      const canView = owner || permissions.includes("*") || permissions.includes("shop.orders.view");
      const ordersNav = document.querySelector('.nav-item[data-view="orders"]');
      if (ordersNav) ordersNav.hidden = !canView;
      if (!canView) {
        root.hidden = true;
        return;
      }
      await loadOrders();
    } catch (error) {
      setMessage("Bestellverwaltung nicht verfügbar: " + error.message, "error");
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initialize, { once: true });
  else initialize();
})();
