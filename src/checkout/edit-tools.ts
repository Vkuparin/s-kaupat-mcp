import { createHash } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { SKaupatError, toSKaupatError } from "../errors.js";
import { log } from "../log.js";
import type { CheckoutContext } from "./tools.js";
import type { EditableOrder, EditableOrderRow } from "./types.js";

/** As place_order: how long the user's yes to a review stays valid. */
const REVIEW_VALID_MS = 15 * 60_000;

const changeShape = {
  orderId: z.string().min(1).describe("orderId from get_orders or get_order; also for orders placed on the site."),
  changes: z
    .array(
      z.object({
        productId: z.string().min(1).describe("Product ID (EAN) from get_order_items or search_products."),
        quantity: z.number().min(0).max(99).describe("The new total quantity in the order, not a difference. 0 removes the product."),
        allowSubstitutes: z.boolean().optional().describe("Leave out to keep it as it is (true for a new product)."),
        note: z.string().max(200).nullish().describe("A note to the picker. Leave out to keep it as it is; null removes it."),
      }),
    )
    .min(1)
    .max(100)
    .describe("Only the products that change. Everything else in the order stays as it is."),
};
type Change = z.infer<(typeof changeShape)["changes"]>[number];

interface PlannedChange {
  productId: string;
  name: string | null;
  change: "added" | "removed" | "updated";
  from: number;
  to: number;
}

interface Plan {
  order: EditableOrder;
  rows: EditableOrderRow[];
  changed: PlannedChange[];
  notSoldHere: string[];
}

/** Changing an order after it was placed: review_order_changes (reads only), then update_order with the user's yes. */
export function registerOrderEditTools(server: McpServer, ctx: CheckoutContext): void {
  const savedToken = (orderId: string): string | null => ctx.orders.get(orderId)?.accessToken ?? null;

  const readOrder = async (token: string, orderId: string): Promise<EditableOrder> => {
    const order = await ctx.checkout.getEditableOrder(token, orderId, savedToken(orderId));
    if (!order) throw new SKaupatError("order_not_found", `Order ${orderId} was not found.`, { orderId });
    return order;
  };

  const plan = async (token: string, orderId: string, changes: Change[]): Promise<Plan> => {
    if (new Set(changes.map((c) => c.productId)).size !== changes.length) {
      throw new SKaupatError("invalid_argument", "Give each product once in changes.");
    }
    const order = await readOrder(token, orderId);
    if (order.info.isModifiable !== true || order.slotClosed) {
      throw new SKaupatError("order_not_modifiable", `Order ${orderId} can no longer be changed.`, { orderId, modifiableUntil: order.modifiableUntil });
    }
    const unknown = changes.filter((c) => c.quantity === 0 && !order.rows.some((r) => r.kind === "product" && r.productId === c.productId));
    if (unknown.length > 0) {
      throw new SKaupatError("invalid_argument", "The order does not have a product that was to be removed.", { productIds: unknown.map((c) => c.productId) });
    }
    const ids = new Set([...order.rows.filter((r) => r.kind === "product").map((r) => r.productId), ...changes.map((c) => c.productId)]);
    const products = await ctx.client.getListableProducts(order.storeId, [...ids]);

    const changed: PlannedChange[] = [];
    const notSoldHere: string[] = [];
    const rows: EditableOrderRow[] = [];
    const handled = new Set<string>();
    for (const row of order.rows) {
      // The site also shows today's price for what is already in the order.
      const price = products.get(row.productId)?.product?.price ?? row.price;
      const c = row.kind === "product" ? changes.find((x) => x.productId === row.productId) : undefined;
      if (!c) {
        rows.push(row.kind === "product" ? { ...row, price } : row);
        continue;
      }
      // A product on two rows: the change gives its total, so the first row takes it all.
      const first = !handled.has(row.productId);
      handled.add(row.productId);
      if (!first) continue;
      const from = order.rows.filter((r) => r.kind === "product" && r.productId === row.productId).reduce((s, r) => s + r.quantity, 0);
      const next = {
        ...row,
        price,
        quantity: c.quantity,
        allowSubstitutes: c.allowSubstitutes ?? row.allowSubstitutes,
        note: c.note === undefined ? row.note : c.note,
      };
      if (c.quantity > 0) rows.push(next);
      if (from !== c.quantity || next.allowSubstitutes !== row.allowSubstitutes || (next.note ?? "") !== (row.note ?? "")) {
        changed.push({ productId: row.productId, name: row.name, change: c.quantity === 0 ? "removed" : "updated", from, to: c.quantity });
      }
    }
    for (const c of changes.filter((x) => !handled.has(x.productId))) {
      const p = products.get(c.productId)?.product;
      if (!p || p.price === null) notSoldHere.push(c.productId);
      rows.push({
        productId: c.productId,
        name: p?.name ?? null,
        quantity: c.quantity,
        kind: "product",
        price: p?.price ?? null,
        allowSubstitutes: c.allowSubstitutes ?? true,
        unit: p?.quantityUnit ?? null,
        note: c.note ?? null,
      });
      changed.push({ productId: c.productId, name: p?.name ?? null, change: "added", from: 0, to: c.quantity });
    }
    if (changed.length === 0) throw new SKaupatError("invalid_argument", "The order already is like that; nothing to change.");
    if (!rows.some((r) => r.kind === "product")) {
      throw new SKaupatError("invalid_argument", "That would remove every product. Use cancel_order to cancel the order.");
    }
    return { order, rows, changed, notSoldHere };
  };

  const productRows = (p: Plan) => p.rows.filter((r) => r.kind === "product");

  /** S-kaupat's own check and total for the changed order. No estimate: the user must see the real total. */
  const check = async (token: string, p: Plan) => {
    const products = productRows(p);
    const [validation, summary] = await Promise.all([
      ctx.checkout.validateOrder(p.order.storeId, p.order.slotId, null, products, p.order.areaId, p.order.info.orderId),
      ctx.checkout.getOrderSummary(token, {
        orderId: p.order.info.orderId,
        slotId: p.order.slotId,
        reservationId: null,
        items: products.filter((r) => r.price !== null).map((r) => ({ productId: r.productId, price: r.price!, quantity: r.quantity })),
        packagingId: p.rows.find((r) => r.kind === "packaging")?.productId ?? null,
      }),
    ]);
    if (!summary.total[0]?.amount) throw new SKaupatError("upstream_error", "S-kaupat gave no total for the changed order.");
    return { validation, summary };
  };

  /** Covers the order as it was too: a change made on the site meanwhile must be reviewed, not overwritten. */
  const fingerprint = (p: Plan, total: string | null | undefined): string =>
    createHash("sha256")
      .update(
        JSON.stringify([
          ctx.reviews.secret,
          "update",
          p.order.info.orderId,
          p.order.modifiedAt,
          p.order.slotId,
          p.order.carried,
          p.order.rows.map((r) => [r.productId, r.quantity, r.allowSubstitutes, r.note]),
          p.rows.map((r) => [r.productId, r.quantity, r.allowSubstitutes, r.note]),
          total ?? null,
        ]),
      )
      .digest("hex");

  server.registerTool(
    "review_order_changes",
    {
      title: "Review changes to a placed order",
      description:
        "Shows what an already placed order would become: the changed products, every product with S-kaupat's check for " +
        "the order's time, and S-kaupat's new summary next to the old total. Give only the products that change, with " +
        "their new total quantity (0 removes). The time, address, payment method and packaging stay as they are. Works " +
        "for orders placed here or on the site while isModifiable is true. When ready, confirmationCode lets " +
        "update_order save exactly this (valid 15 minutes). Collect all changes first and save once. Read-only: the " +
        "order does not change. Needs a login.",
      inputSchema: changeShape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ orderId, changes }) =>
      ctx.run("review_order_changes", async () => {
        const { p, validation, summary } = await ctx.withToken(async (token) => {
          const p = await plan(token, orderId, changes);
          return { p, ...(await check(token, p)) };
        });
        const problems: { code: string; detail?: unknown }[] = [];
        if (p.notSoldHere.length > 0) problems.push({ code: "products_not_sold_here", detail: { productIds: p.notSoldHere } });
        if (!validation.orderingPossible) {
          const blocked = validation.items.filter((v) => v.status !== "ok" && v.status !== "unknown").map((v) => v.productId);
          problems.push({ code: "ordering_not_possible", detail: { productIds: blocked } });
        }
        const ready = problems.length === 0;
        const now = ctx.now().getTime();
        const until = now + REVIEW_VALID_MS;
        return {
          ready,
          problems,
          confirmationCode: ready ? ctx.reviews.add({ fingerprint: fingerprint(p, summary.total[0]?.amount), until }, now) : null,
          expiresAt: ready ? new Date(until).toISOString() : null,
          orderId,
          orderNumber: p.order.info.orderNumber,
          deliveryDate: p.order.info.deliveryDate,
          deliveryTime: p.order.info.deliveryTime,
          modifiableUntil: p.order.modifiableUntil,
          changes: p.changed,
          items: productRows(p).map((r) => {
            const v = validation.items.find((x) => x.productId === r.productId);
            return {
              productId: r.productId,
              name: r.name,
              quantity: r.quantity,
              unitPrice: r.price,
              allowSubstitutes: r.allowSubstitutes,
              note: r.note || null,
              status: v?.status ?? "unknown",
              label: v?.label ?? null,
            };
          }),
          previousTotal: p.order.info.summary?.total[0]?.amount ?? null,
          summary,
        };
      }),
  );

  server.registerTool(
    "update_order",
    {
      title: "Save changes to a placed order",
      description:
        "Saves the changes the user just confirmed to an already placed order. Call it only after showing " +
        "review_order_changes and getting the user's explicit yes, with the same orderId and changes and its " +
        "confirmationCode. If the order changed meanwhile (also on the site) or its total did, it fails with " +
        "confirmation_required: review again. Afterwards the order is read back: verified is true when it has exactly " +
        "the confirmed products. After order_uncertain check get_order_items before trying again. Needs a login.",
      inputSchema: { ...changeShape, confirmationCode: z.string().min(1).describe("confirmationCode from review_order_changes.") },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ orderId, changes, confirmationCode }) =>
      ctx.run("update_order", async () => {
        if (!ctx.orderingEnabled) throw new SKaupatError("orders_disabled", "Changing orders is turned off in this server's settings.");
        // Used up at once, as in place_order: a double press saves once.
        const review = ctx.reviews.take(confirmationCode);
        if (!review || review.until < ctx.now().getTime()) {
          throw new SKaupatError("confirmation_required", "Unknown, used or expired confirmationCode; review the changes again.");
        }
        // One token for the whole change: a retried login must never send it twice.
        const token = await ctx.auth.getAccessToken();
        const p = await plan(token, orderId, changes);
        const { validation, summary } = await check(token, p);
        if (fingerprint(p, summary.total[0]?.amount) !== review.fingerprint) {
          throw new SKaupatError("confirmation_required", "The order or its total changed after review_order_changes.");
        }
        if (!validation.orderingPossible) {
          throw new SKaupatError("ordering_not_possible", "S-kaupat does not accept these products for the order's time.", {
            items: validation.items.filter((v) => v.status !== "ok"),
          });
        }
        const saved = await ctx.checkout.updateOrder(token, p.order, p.rows);
        log.info("Order changed", { orderNumber: saved.orderNumber, changes: p.changed.length });

        // The change is saved; a failed read-back must not look like a failed save.
        const after = await readOrder(token, orderId).catch((err) => {
          log.warn("The changed order could not be read back", { code: toSKaupatError(err).code });
          return null;
        });
        const key = (rows: EditableOrderRow[]) =>
          JSON.stringify(rows.filter((r) => r.kind === "product").map((r) => `${r.productId}:${r.quantity}`).sort());
        const order = after?.info ?? { ...saved, summary };
        const unpaid = order.payment === "awaiting_payment" || order.payment === "payment_failed";
        return {
          saved: true,
          verified: after ? key(after.rows) === key(p.rows) : null,
          changes: p.changed,
          order,
          nextStep: unpaid
            ? { code: "pay", message: { fi: "Muutokset on tallennettu. Tilaus odottaa vielä maksua.", en: "The changes are saved. The order still needs to be paid." } }
            : { code: "placed", message: { fi: "Muutokset tilaukseen on tallennettu.", en: "The changes to the order are saved." } },
        };
      }),
  );
}
