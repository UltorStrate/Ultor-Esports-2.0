# ULTOR ESPORTS Shop – Launch readiness

This document describes the provider-neutral release boundary. It does not activate payments, submit customer orders to Printful, deploy the Worker, or apply migrations to production.

## Implemented foundation

- Migrations 0006–0009 cover fulfillment split, product fulfillment mode, unique item assignment and transactional inventory reservation/release.
- Regression checks cover migration constraints, inventory decrement/restoration, checkout fail-closed guards and fulfillment permission boundaries; JavaScript syntax is checked in CI. The full migration chain is also applied to an isolated local D1 database through Wrangler.

- Server-side price and product/variant validation from D1; browser-supplied prices are ignored.
- One customer order with separate manual and Printful fulfillment child orders.
- Product-level fulfillment mode with explicit Printful mapping validation.
- Fulfillment item assignment uniqueness and audit/event history.
- CMS fulfillment management, provider references, tracking data and guarded status transitions.
- Checkout idempotency key is mandatory and validated. A unique-key collision fails the complete D1 batch; the retry path returns the already-created order.
- Test checkout remains explicitly non-payment and non-fulfillment. Printful catalog access is for product synchronization only.
- Existing orders and product snapshots remain separate from future provider state.

## Provider integration contracts (future work)

### Payment adapter

Implement only after the operator selects and opens the provider account:
1. Create a provider checkout/payment intent from a server-calculated order amount and currency.
2. Persist provider name, provider payment reference and a pending payment state before redirecting the customer.
3. Verify webhook signatures against the raw request body; reject invalid signatures and replayed event IDs.
4. Process provider events idempotently and reconcile amount, currency, order ID and final paid/cancelled/refunded state.
5. Never mark an order paid from a browser redirect or client request.
6. Only a verified successful payment event may enqueue fulfillment work.
7. Refunds and payment disputes must not silently trigger or repeat fulfillment.

### Printful adapter

Implement only after the Printful store and API credentials are confirmed:
1. Build the Printful payload from immutable order-item snapshots and validated Printful sync variant IDs.
2. Validate recipient/address and every mapped variant before submission.
3. Use a stable external ID/idempotency strategy so retries cannot create duplicate provider orders.
4. Record a durable submission attempt before calling Printful; store provider order ID, request/response metadata and errors.
5. Handle timeout/unknown outcomes by querying/reconciling provider state before retrying.
6. Process Printful webhooks with signature verification and event idempotency; update tracking and fulfillment status.
7. Keep manual items in the manual queue; do not send them to Printful.
8. Do not send any order until payment is confirmed, except an explicitly approved non-payment/manual workflow.

### Notifications

Customer order confirmation, payment confirmation, shipment/tracking and cancellation/refund emails need a mail provider and approved sender identity. Add provider-independent event hooks first, then connect a mail service later. Do not send mail containing customer data to an unconfigured endpoint.

## Release gates

- [ ] Select and configure payment provider; sandbox checkout and signed webhook tests pass.
- [ ] Select and configure Printful store; test order submission, duplicate retry, rejection and webhook/tracking tests pass.
- [ ] Configure mail provider and verify all transactional templates and sender authentication.
- [ ] Confirm legal operator/business details and consumer information for the actual sales model.
- [ ] Update privacy notice with actual payment, fulfillment and mail providers, their data processing roles, purposes and transfer details.
- [ ] Confirm shipping rates, countries, tax/VAT treatment, invoices, returns/withdrawals, cancellation and refund processes.
- [ ] Review product content, prices, stock, variants, shipping weights/dimensions and Printful mappings.
- [ ] Run Cloudflare Worker + D1 integration tests (the local SQLite and mocked permission/guard checks do not replace this).
- [ ] Run end-to-end staging tests for manual-only, Printful-only, mixed carts, payment failure, duplicate webhook, provider timeout, cancellation, refund and tracking.
- [ ] Apply migrations to production D1 only after backup, preflight checks and explicit release approval.
- [ ] Configure production secrets and verify checkout mode is still disabled until final go-live approval.
- [ ] Merge the reviewed PR and deploy the Worker only after all release gates are approved.
- [ ] Run post-deployment smoke tests and a controlled low-value real transaction before public announcement.

## Current safety boundary

The current code intentionally has no live payment provider integration and no Printful customer-order submission. Do not switch a boolean or environment variable to bypass these missing flows. A future adapter must be implemented and tested before any live flag is enabled.
