import assert from "node:assert/strict";
import { handleCheckoutApi } from "../src/checkout-api.js";

const accessCode = "test-access-code-that-is-long-enough-123456";
const baseEnv = {
  SHOP_CHECKOUT_MODE: "test",
  SHOP_TEST_ACCESS_CODE: accessCode,
  SHOP_TEST_SHIPPING_CENTS: "389"
};

async function call(request, env = baseEnv) {
  const response = await handleCheckoutApi(request, env);
  return { response, body: await response.json() };
}

{
  const { response, body } = await call(
    new Request("https://ultor.test/api/checkout/orders", { method: "POST" }),
    { SHOP_CHECKOUT_MODE: "disabled" }
  );
  assert.equal(response.status, 503);
  assert.equal(body.code, "CHECKOUT_DISABLED");
}

{
  const { response, body } = await call(new Request(
    "https://ultor.test/api/checkout/orders",
    { method: "POST", headers: { "X-Shop-Test-Code": "wrong" }, body: "{}" }
  ));
  assert.equal(response.status, 403);
  assert.equal(body.code, "TEST_ACCESS_DENIED");
}

{
  const { response, body } = await call(new Request(
    "https://ultor.test/api/checkout/orders",
    {
      method: "POST",
      headers: { "X-Shop-Test-Code": accessCode, "Content-Type": "application/json" },
      body: JSON.stringify({
        customer: { name: "Test", email: "test@example.com" },
        shipping: {
          name: "Test", address1: "Teststraße 1", city: "Bonn",
          postal_code: "53111", country_code: "DE"
        },
        items: [{ product_id: "product-1", quantity: 1 }]
      })
    }
  ));
  assert.equal(response.status, 400);
  assert.equal(body.code, "IDEMPOTENCY_KEY_REQUIRED");
}

{
  const { response, body } = await call(
    new Request("https://ultor.test/api/checkout/config"),
    { SHOP_CHECKOUT_MODE: "test", SHOP_TEST_ACCESS_CODE: accessCode, SHOP_TEST_SHIPPING_CENTS: "389" }
  );
  assert.equal(response.status, 200);
  assert.equal(body.checkout_available, false);
  assert.equal(body.database_ready, false);
  assert.equal(body.payments_enabled, false);
  assert.equal(body.printful_submission_enabled, false);
}

console.log("Checkout guard tests passed: disabled mode, access control, required idempotency, fail-closed config.");
