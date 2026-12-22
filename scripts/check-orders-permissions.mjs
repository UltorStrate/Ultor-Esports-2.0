import assert from "node:assert/strict";
import { handleAdminOrdersApi } from "../src/orders-api.js";

function makeEnv(permissionNames = []) {
  const calls = [];
  const env = {
    DB: {
      prepare(sql) {
        return {
          bind(...args) {
            return {
              async first() {
                if (sql.includes("SELECT id, name, email, status, is_owner FROM users")) {
                  return { id: "user-1", name: "Test", email: "test@example.com", status: "approved", is_owner: 0 };
                }
                return null;
              },
              async all() {
                if (sql.includes("FROM user_permissions up")) {
                  return { results: permissionNames.map(name => ({ name })) };
                }
                return { results: [] };
              },
              async run() {
                calls.push({ sql, args });
                return { success: true };
              }
            };
          }
        };
      },
      async batch() {
        calls.push({ batch: true });
        return [];
      }
    }
  };
  return { env, calls };
}

const auth = { api: { async getSession() { return { user: { id: "user-1" } }; } } };
const orderId = "11111111-1111-4111-8111-111111111111";
const fulfillmentId = "22222222-2222-4222-8222-222222222222";

{
  const { env, calls } = makeEnv(["shop.orders.view", "shop.orders.manage"]);
  const response = await handleAdminOrdersApi(new Request(
    `https://ultor.test/api/admin/shop/orders/${orderId}/fulfillment/${fulfillmentId}`,
    { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tracking_number: "TRACK-123" }) }
  ), env, auth);
  assert.equal(response.status, 403);
  assert.equal(calls.length, 0, "unauthorized fulfillment edits must not query or mutate fulfillment records");
}

{
  const { env, calls } = makeEnv(["shop.orders.view", "shop.fulfillment.manage"]);
  const response = await handleAdminOrdersApi(new Request(
    `https://ultor.test/api/admin/shop/orders/${orderId}/fulfillment/${fulfillmentId}`,
    { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tracking_number: "TRACK-123" }) }
  ), env, auth);
  assert.equal(response.status, 404, "authorized users proceed to the record lookup");
  assert.equal(calls.length, 0, "missing fulfillment records must not be mutated");
}

console.log("Order permission tests passed: order managers cannot edit supplier/tracking data; fulfillment managers can reach the guarded record lookup.");
