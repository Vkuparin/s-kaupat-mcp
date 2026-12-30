import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { FixtureAuth } from "../auth/fixture-auth.js";
import { HttpCheckoutApi } from "../checkout/http.js";
import { MemoryOrderStore } from "../checkout/order-store.js";
import { FixtureSKaupatClient } from "../client/fixture-client.js";
import type { GraphQLBody } from "../client/http-client.js";
import { DemoCheckout } from "../demo/checkout.js";
import { SKaupatError } from "../errors.js";
import { MemoryStoreSelection } from "../selection.js";
import { createServer } from "../server.js";

const SLOT = "demo-pickup-fixture-store-1-2026-10-09-16";
const MILK = "0000000000017";
const OTHER = "0000000000024";

async function call(mcp: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await mcp.callTool({ name, arguments: args });
  return { isError: res.isError === true, data: res.structuredContent as any };
}

async function placed(options: { ordering?: boolean } = {}) {
  const now = () => new Date("2026-10-08T06:00:00Z");
  const client = new FixtureSKaupatClient(undefined, now);
  const checkout = new DemoCheckout();
  const connect = async (ordering?: boolean) => {
    const server = createServer(client, new FixtureAuth(), {
      selection: new MemoryStoreSelection(), lists: client, delivery: client, now, checkout, orders: new MemoryOrderStore(), ordering,
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "test", version: "0.0.0" });
    await Promise.all([server.connect(b), mcp.connect(a)]);
    await call(mcp, "select_store", { storeId: "fixture-store-1" });
    await call(mcp, "start_login");
    return mcp;
  };
  const mcp = await connect();
  await call(mcp, "select_delivery", { areaId: "demo-pickup-fixture-store-1", slotId: SLOT });
  const draft = { items: [{ productId: MILK, quantity: 2, allowSubstitutes: false, note: "kylmä" }], payment: { method: "on_delivery" } };
  const review = await call(mcp, "review_order", draft);
  const order = await call(mcp, "place_order", { ...draft, confirmationCode: review.data.confirmationCode });
  checkout.calls.length = 0;
  // A second server has not placed the order itself, like an order made on the site.
  return { mcp: options.ordering === false ? await connect(false) : mcp, other: await connect(), checkout, orderId: order.data.order.orderId as string };
}

const quantities = async (mcp: Client, orderId: string) =>
  (await call(mcp, "get_order_items", { orderId })).data.items.map((i: any) => [i.productId, i.quantity]);

test("review changes nothing; update saves exactly it, also for an order placed elsewhere", async () => {
  const { other: mcp, checkout, orderId } = await placed();
  const input = { orderId, changes: [{ productId: MILK, quantity: 3 }, { productId: OTHER, quantity: 1 }] };
  const review = await call(mcp, "review_order_changes", input);
  assert.equal(review.isError, false, JSON.stringify(review.data));
  assert.equal(review.data.ready, true);
  assert.deepEqual(review.data.changes.map((c: any) => [c.productId, c.change, c.from, c.to]), [[MILK, "updated", 2, 3], [OTHER, "added", 0, 1]]);
  assert.ok(review.data.summary.total[0].amount);
  assert.deepEqual(checkout.calls, []);
  assert.deepEqual(await quantities(mcp, orderId), [[MILK, 2]]);

  const saved = await call(mcp, "update_order", { ...input, confirmationCode: review.data.confirmationCode });
  assert.equal(saved.isError, false, JSON.stringify(saved.data));
  assert.equal(saved.data.verified, true);
  assert.deepEqual(checkout.calls, ["update"]);
  assert.doesNotMatch(JSON.stringify([review.data, saved.data]), /demo-token|accessToken|carried/);
  const items = (await call(mcp, "get_order_items", { orderId })).data.items;
  assert.deepEqual(items.map((i: any) => [i.productId, i.quantity]), [[MILK, 3], [OTHER, 1]]);
  assert.equal(items[0].allowSubstitutes, false, "what was not mentioned stays");
  assert.equal(items[0].note, "kylmä");

  const twice = await call(mcp, "update_order", { ...input, confirmationCode: review.data.confirmationCode });
  assert.equal(twice.data.error.code, "confirmation_required");
});

test("other changes, or an order changed meanwhile, need a new review", async () => {
  const { mcp, other, checkout, orderId } = await placed();
  const a = { orderId, changes: [{ productId: MILK, quantity: 3 }] };
  const first = await call(mcp, "review_order_changes", a);
  const different = await call(mcp, "update_order", { orderId, changes: [{ productId: MILK, quantity: 9 }], confirmationCode: first.data.confirmationCode });
  assert.equal(different.data.error.code, "confirmation_required");

  const mine = await call(mcp, "review_order_changes", a);
  const b = { orderId, changes: [{ productId: OTHER, quantity: 1 }] };
  const theirs = await call(other, "review_order_changes", b);
  assert.equal((await call(other, "update_order", { ...b, confirmationCode: theirs.data.confirmationCode })).data.saved, true);
  const stale = await call(mcp, "update_order", { ...a, confirmationCode: mine.data.confirmationCode });
  assert.equal(stale.data.error.code, "confirmation_required");
  assert.deepEqual(checkout.calls, ["update"]);
  assert.deepEqual(await quantities(mcp, orderId), [[MILK, 2], [OTHER, 1]]);
});

test("a double press saves once", async () => {
  const { mcp, checkout, orderId } = await placed();
  const input = { orderId, changes: [{ productId: MILK, quantity: 1 }] };
  const { data } = await call(mcp, "review_order_changes", input);
  const args = { ...input, confirmationCode: data.confirmationCode };
  const both = await Promise.all([call(mcp, "update_order", args), call(mcp, "update_order", args)]);
  assert.equal(both.filter((r) => r.isError).length, 1);
  assert.deepEqual(checkout.calls, ["update"]);
});

test("changes that make no sense are refused", async () => {
  const { mcp, orderId } = await placed();
  const code = async (changes: unknown[]) => (await call(mcp, "review_order_changes", { orderId, changes })).data.error?.code;
  assert.equal(await code([{ productId: MILK, quantity: 2 }]), "invalid_argument");
  assert.equal(await code([{ productId: MILK, quantity: 0 }]), "invalid_argument");
  assert.equal(await code([{ productId: OTHER, quantity: 0 }]), "invalid_argument");
  assert.equal(await code([{ productId: MILK, quantity: 1 }, { productId: MILK, quantity: 3 }]), "invalid_argument");
  const unsold = await call(mcp, "review_order_changes", { orderId, changes: [{ productId: "9999999999999", quantity: 1 }] });
  assert.equal(unsold.data.ready, false);
  assert.equal(unsold.data.confirmationCode, null);
  assert.equal(unsold.data.problems[0].code, "products_not_sold_here");
  assert.equal((await call(mcp, "review_order_changes", { orderId: "nope", changes: [{ productId: MILK, quantity: 1 }] })).data.error.code, "order_not_found");
  await call(mcp, "cancel_order", { orderId });
  assert.equal(await code([{ productId: MILK, quantity: 1 }]), "order_not_modifiable");
});

test("ordering: false turns saving off too", async () => {
  const { mcp, orderId } = await placed({ ordering: false });
  const res = await call(mcp, "update_order", { orderId, changes: [{ productId: MILK, quantity: 1 }], confirmationCode: "x" });
  assert.equal(res.data.error.code, "orders_disabled");
});

const RAW_ORDER = {
  id: "o1", orderNumber: 1, orderStatus: "NEW", paymentStatus: "CARD_AUTHORIZED", paymentMethod: "CARD_PAYMENT", storeId: "s1",
  deliveryMethod: "HOME_DELIVERY", deliverySlotId: "slot1", isModifiable: true, accessToken: "order-secret", modifiedAt: "m1", cartId: "cart1",
  additionalInfo: "ovikoodi", discountCode: "ALE",
  deliverySlot: { areaId: "a1", isClosed: false, isModifiable: true, modificationTimestamp: "2026-12-31T04:00:00+02:00" },
  customer: {
    firstName: "A", lastName: "B", phone: "1", email: "e", companyName: null, companyIdentityCode: null, addressLine1: "Tie 1", addressLine2: null,
    postalCode: "00100", city: "Helsinki", geocodedAddress: { position: { lat: 60.1, lng: 24.9 } }, invoiceNumber: null, invoiceDetails: null,
  },
  cartItems: [
    { ean: "e1", itemCount: 2, name: "Maito", price: 1.5, replace: false, additionalInfo: "kylmä", productType: "PRODUCT", basicQuantityUnit: "PCE" },
    { ean: "bag", itemCount: 1, name: "Pakkaus", price: 0.85, replace: null, additionalInfo: null, productType: "PACKAGING_PRODUCT", basicQuantityUnit: null },
    { ean: "fee", itemCount: 1, name: "Toimitus", price: 7.9, replace: null, additionalInfo: null, productType: "DELIVERY_PRODUCT", basicQuantityUnit: null },
  ],
};

function api(answers: Record<string, GraphQLBody | Error>, seen: { op: string; vars: any; opts: any }[] = []) {
  return new HttpCheckoutApi({
    async graphql(op, _q, vars, opts = {}) {
      seen.push({ op, vars, opts });
      const a = answers[op];
      if (a instanceof Error || !a) throw a ?? new Error(`unexpected ${op}`);
      return a;
    },
  });
}

test("HTTP adapter: the whole order goes back, without fees, with its own token", async () => {
  const seen: { op: string; vars: any; opts: any }[] = [];
  const http = api({ GetOrderForEdit: { data: { order: RAW_ORDER } }, UpdateOrder: { data: { updateOrder: { ...RAW_ORDER, orderStatus: "MODIFIED" } } } }, seen);
  const order = (await http.getEditableOrder("tok", "o1", null))!;
  assert.equal(order.modifiableUntil, "2026-12-31T04:00:00+02:00");
  const saved = await http.updateOrder("tok", order, order.rows);
  assert.equal(saved.payment, "paid");
  assert.equal("accessToken" in saved, false);
  assert.equal(seen[1]!.opts.orderToken, "order-secret");
  assert.deepEqual(seen[1]!.vars, {
    id: "o1",
    order: {
      cartId: "cart1", storeId: "s1", deliverySlotId: "slot1", reservationId: null, paymentMethod: "CARD_PAYMENT", discountCode: "ALE", additionalInfo: "ovikoodi",
      customer: {
        firstName: "A", lastName: "B", phone: "1", email: "e", companyName: null, companyIdentityCode: null, invoiceNumber: "",
        // null here is what made the site itself refuse to save.
        addressLine1: "Tie 1", addressLine2: "", postalCode: "00100", city: "Helsinki", addressCoordinates: { latitude: 60.1, longitude: 24.9 },
      },
      cartItems: [
        { ean: "e1", itemCount: "2", replace: false, additionalInfo: "kylmä", basicQuantityUnit: "PCE" },
        { ean: "bag", itemCount: "1", replace: true, additionalInfo: null, basicQuantityUnit: null },
      ],
    },
  });
});

test("HTTP adapter: half an order is never read as a whole one", async () => {
  const partial = api({ GetOrderForEdit: { data: { order: RAW_ORDER }, errors: [{ message: "customer failed" }] } });
  await assert.rejects(partial.getEditableOrder("t", "o1", null), (e: any) => e.code === "upstream_error");
  const odd = api({ GetOrderForEdit: { data: { order: { ...RAW_ORDER, cartItems: [{ productType: "PRODUCT", ean: "x", itemCount: null }] } } } });
  await assert.rejects(odd.getEditableOrder("t", "o1", null), (e: any) => e.code === "unsupported");
});

test("HTTP adapter: refused changes are definite, lost answers uncertain", async () => {
  const read = { GetOrderForEdit: { data: { order: RAW_ORDER } } };
  const code = async (answer: GraphQLBody | Error) => {
    const http = api({ ...read, UpdateOrder: answer });
    const order = (await http.getEditableOrder("t", "o1", null))!;
    return http.updateOrder("t", order, order.rows).then(() => "ok", (e: any) => e.code);
  };
  for (const errorType of ["SlotClosedError", "InvalidOrderStatusError", "OrderAlreadyCapturedError"]) {
    assert.equal(await code({ data: null, errors: [{ message: "x", extensions: { errorType } }] }), "order_not_modifiable");
  }
  assert.equal(await code(new SKaupatError("unavailable", "timeout")), "order_uncertain");
  assert.equal(await code(new SKaupatError("upstream_error", "HTTP 400", { httpStatus: 400 })), "upstream_error");
  assert.equal(await code({ data: null, errors: [{ message: "Request timed out" }] }), "order_uncertain");
  assert.equal(await code({ data: { updateOrder: null } }), "order_uncertain");
});
