import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ERROR_ACTIONS, listNotFound, SKaupatError, storeNotFound, storeNotSelected, toSKaupatError, USER_MESSAGES } from "./errors.js";
import { addItemsToList, type ListWriteResult, type WithToken } from "./lists/service.js";
import type { ShoppingList, ShoppingListApi } from "./lists/types.js";
import { log } from "./log.js";
import type { SKaupatAuth } from "./auth/types.js";
import { PRODUCT_SORTS, STORE_CHAINS, type Category, type SKaupatClient, type Store, type StoreDetails } from "./client/types.js";
import { MemoryStoreSelection, type SavedStore, type StoreSelection } from "./selection.js";
import { chainName, finnishDate, openingHoursOn, openingHoursWeek } from "./stores.js";
import { deliveryInstruction, isExpired, localTime } from "./delivery/format.js";
import type { DeliveryApi, DeliverySlot, SavedDelivery } from "./delivery/types.js";
import { prefillEntries, readSiteChoice, type SitePrefill } from "./browser/site-state.js";
import { registerOrderEditTools } from "./checkout/edit-tools.js";
import { registerCheckoutTools, type CheckoutContext } from "./checkout/tools.js";
import type { CheckoutApi } from "./checkout/types.js";
import { MemoryOrderStore, type OrderStore } from "./checkout/order-store.js";
import { OrderReviews } from "./checkout/reviews.js";

export const SERVER_NAME = "s-kaupat";
export const SERVER_VERSION = "1.3.0";
/** Bumped when tool inputs or result shapes change incompatibly. */
export const SCHEMA_VERSION = "1.0";

const storeId = z
  .string()
  .min(1)
  .optional()
  .describe(
    "S-kaupat store ID. Leave out to use the store the user chose with select_store. " +
      "Prices and availability are per store.",
  );

export interface ServerOptions {
  /** Where the user's chosen store is remembered. Defaults to memory only. */
  selection?: StoreSelection;
  /** Clock, for tests. */
  now?: () => Date;
  /** Shopping-list calls (need a login). Without it the list tools answer unsupported. */
  lists?: ShoppingListApi;
  /** Delivery and pickup times. Without it the delivery tools answer unsupported. */
  delivery?: DeliveryApi;
  /** The server's own S-kaupat window, for finishing on the site. Live mode with the browser transport only. */
  site?: SiteWindow;
  /** demo: sample data, no S-kaupat account (the extension's Demo mode). Reported by get_setup_status. */
  mode?: "live" | "demo";
  /** Checkout calls. Without it the checkout tools are not offered. */
  checkout?: CheckoutApi;
  /** Orders placed through this server and their access tokens. Defaults to memory only. */
  orders?: OrderStore;
  /** Reviews awaiting the user's Order press. Pass the same one to every server of an app. Defaults to this server only. */
  reviews?: OrderReviews;
  /** false turns place_order off. Default true. */
  ordering?: boolean;
}

export interface SiteWindow {
  /** Opens the URL in a visible window of the server's own (logged-in) browser. */
  open(url: string): Promise<void>;
  /** The site's localStorage in that browser, and the path the user's window is on. */
  storage(): Promise<{ entries: [string, string][]; userPagePath: string | null }>;
  /** Sets these localStorage entries of the site in that browser. */
  writeStorage(entries: [string, string][]): Promise<void>;
}

const SITE_URL = "https://www.s-kaupat.fi/";
/** How far ahead times are shown and can be chosen (S-kaupat's own calendar shows about two weeks). */
const BOOKING_WINDOW_DAYS = 28;

/** Read by MCP clients that pass server instructions to the model. */
export const SERVER_INSTRUCTIONS = [
  "S-kaupat (Finnish grocery store) tools. Typical flow:",
  "1. Call get_setup_status first. If nextStep is choose_store, help the user pick a store with search_stores and select_store.",
  "2. Search with search_products (queries in Finnish work best, e.g. 'maito', 'ruisleipä') or browse with list_categories and browse_category.",
  "3. Shopping lists need a login. If a call fails with error.action log_in, ask the user to log in; call start_login only when the user agrees, never on your own.",
  "4. Put products on a list with create_shopping_list or add_to_shopping_list and tell the user what each result says (added, missing with reason, warnings).",
  "5. Optionally let the user pick a pickup time: find_address (their street address) and get_delivery_options with its location (or with just the store), then get_delivery_slots (a calendar with prices), then select_delivery. check_basket then checks a list against that day. Times fill up, so always show fresh slots. Pikatoimitus (express) works the same way: an expressStores entry's areaId goes to get_delivery_slots.",
  "6. Order in the app: get_checkout_options (payment methods, saved cards, packaging, contact details), then review_order and show its summary and total. Call place_order with review_order's confirmationCode only after the user explicitly says yes to that summary. Card payment opens the payment provider's page in this server's window; get_order then shows when it is paid. Never place again after order_uncertain: check get_orders first. get_orders lists the account's orders, also those made on the site; get_order_items gives a past order's products to order again. To change a placed order (isModifiable), call review_order_changes with only the products that change, show its changes and new total, and call update_order only after the user's explicit yes.",
  "7. Or the user finishes on the S-kaupat site: open the list, press 'Lisää kaikki ostoskoriin' (nextStep says exactly what to pick), check out. open_site opens S-kaupat in this server's own window, where the user is already logged in.",
  "log_out forgets the login on this device; call it only when the user asks (log out or switch account).",
  "Every error has code, action, retryable and userMessage {fi, en}; show userMessage to the user in their language and follow action.",
].join("\n");

export function createServer(client: SKaupatClient, auth: SKaupatAuth, options: ServerOptions = {}): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: SERVER_INSTRUCTIONS });
  const selection = options.selection ?? new MemoryStoreSelection();
  const reviews = options.reviews ?? new OrderReviews();
  const now = options.now ?? (() => new Date());
  /** Stores seen in search results, so select_store can save the address the user saw. */
  const seenStores = new Map<string, Store>();

  const resolveStoreId = (id: string | undefined): string => {
    const resolved = id ?? selection.get()?.id;
    if (!resolved) throw storeNotSelected();
    return resolved;
  };

  server.registerTool(
    "get_setup_status",
    {
      title: "Check what is set up",
      description:
        "One call for an app's first screen: whether a store is chosen, whether the user is logged in, and " +
        "nextStep: choose_store, log_in, choose_delivery (a chosen pickup time has passed) or null when everything is ready. Searching works once a store is " +
        "chosen; shopping lists also need a login. delivery is the chosen pickup or delivery time, or null. mode is demo when the server uses sample data. Never opens " +
        "a login window.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () =>
      run("get_setup_status", async () => {
        const store = selection.get() ?? null;
        let login: { status: string; displayName: string | null; accountId: string | null };
        try {
          login = await auth.status();
        } catch (err) {
          // Login state is one part of the answer; a hiccup there must not hide the rest.
          log.warn("Could not read the login status", { code: toSKaupatError(err).code });
          login = { status: "unknown", displayName: null, accountId: null };
        }
        // "unknown" counts as logged in: a list call will say if it is not, and the app shouldn't nag.
        const loggedIn = login.status === "logged_in" || login.status === "unknown";
        const delivery = selection.getDelivery();
        const deliveryExpired = delivery !== null && isExpired(delivery.slot, now());
        return {
          mode: options.mode ?? "live",
          store: store ? { id: store.id, name: store.name, chainName: store.chainName } : null,
          login: { status: login.status, displayName: login.displayName, accountId: login.accountId },
          // Optional: null until the user picks a time. An expired choice asks for a new one.
          delivery: delivery ? deliveryView(delivery, now()) : null,
          canSearch: store !== null,
          canUseLists: store !== null && loggedIn,
          nextStep: store === null ? "choose_store" : !loggedIn ? "log_in" : deliveryExpired ? "choose_delivery" : null,
        };
      }),
  );

  server.registerTool(
    "search_stores",
    {
      title: "Search S-kaupat stores",
      description:
        "Find S-kaupat stores (Prisma, S-market, Alepa, Sale…) by name, city or postal code, optionally " +
        "filtered by chain. Built for a store picker: each store has a display name, chain, address, " +
        "coordinates and today's opening hours. Pass the chosen store's id to select_store.",
      inputSchema: {
        query: z
          .string()
          .min(1)
          .optional()
          .describe("Store name, city or postal code, e.g. 'Tampere', 'Kamppi' or '00100'."),
        chain: z.enum(STORE_CHAINS).optional().describe("Only stores of this chain."),
        limit: z.number().int().min(1).max(50).default(20).describe("Maximum stores to return."),
        includeOpeningHours: z
          .boolean()
          .default(true)
          .describe("Add today's opening hours to each store (one extra request)."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ query, chain, limit, includeOpeningHours }) =>
      run("search_stores", async () => {
        const result = await client.searchStores({ query, chain, limit });
        for (const store of result.stores) seenStores.set(store.id, store);
        const details = includeOpeningHours ? await tryGetStores(client, result.stores.map((s) => s.id)) : null;
        const today = finnishDate(now());
        const selectedId = selection.get()?.id ?? null;
        return {
          total: result.total,
          selectedStoreId: selectedId,
          stores: result.stores.map((store) => ({
            ...store,
            isSelected: store.id === selectedId,
            openingHoursToday: openingHoursOn(details?.get(store.id)?.openingHours, today),
          })),
        };
      }),
  );

  server.registerTool(
    "select_store",
    {
      title: "Choose the user's store",
      description:
        "Save the store the user picked (an id from search_stores). It is remembered across restarts, and " +
        "search_products and get_products use it when no storeId is given. Returns the saved store with " +
        "opening hours for the coming week.",
      inputSchema: {
        storeId: z.string().min(1).describe("Store ID from search_stores."),
      },
      annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ storeId }) =>
      run("select_store", async () => {
        const details = (await client.getStores([storeId])).get(storeId);
        if (!details) throw storeNotFound(storeId);
        const store: SavedStore = {
          ...(details.store ?? seenStores.get(storeId) ?? storeFromDetails(details)),
          selectedAt: now().toISOString(),
        };
        selection.set(store);
        return { selectedStore: storeView(store, details, now()) };
      }),
  );

  server.registerTool(
    "get_selected_store",
    {
      title: "Get the user's chosen store",
      description:
        "Return the store the user chose with select_store, with opening hours, or selectedStore: null when " +
        "none is chosen yet (show the store picker then).",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () =>
      run("get_selected_store", async () => {
        const saved = selection.get();
        if (!saved) return { selectedStore: null };
        let details: StoreDetails | null | undefined;
        try {
          details = (await client.getStores([saved.id])).get(saved.id) ?? null;
        } catch (err) {
          // The choice itself is still valid offline; only the opening hours are missing.
          log.warn("Could not refresh the selected store", { code: toSKaupatError(err).code });
        }
        if (details === null) throw storeNotFound(saved.id);
        return { selectedStore: storeView(saved, details ?? undefined, now()) };
      }),
  );

  server.registerTool(
    "search_products",
    {
      title: "Search S-kaupat products",
      description:
        "Search products in one S-kaupat store (the user's chosen store unless storeId is given). Returns " +
        "product IDs (EAN barcodes), prices, campaign prices, comparison prices, category, shelf location and " +
        "an image URL. Fields S-kaupat did not report are null rather than guessed. Use offset to page through " +
        "more results. Fails with store_not_selected when no store is chosen.",
      inputSchema: {
        storeId,
        query: z.string().min(1).describe("Search text in Finnish, e.g. 'maito' or 'ruisleipä'."),
        limit: z.number().int().min(1).max(50).default(20).describe("Maximum products to return."),
        offset: z.number().int().min(0).max(1000).default(0).describe("Products to skip, for the next page."),
        sort: z
          .enum(PRODUCT_SORTS)
          .default("relevance")
          .describe(
            "relevance (S-kaupat's own ranking), price_asc or price_desc. A price sort orders the 50 most " +
              "relevant matches, so 'cheapest milk' stays milk; for a whole category by price use browse_category.",
          ),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ storeId, query, limit, offset, sort }) =>
      run("search_products", () =>
        client.searchProducts({ storeId: resolveStoreId(storeId), query, limit, offset, sort }),
      ),
  );

  server.registerTool(
    "get_products",
    {
      title: "Get S-kaupat products by ID",
      description:
        "Refresh exact products by ID (EAN) in one store (the user's chosen store unless storeId is given), in " +
        "one request. Each ID comes back as found (with current price) or not_found (not sold in that store, " +
        "or not a known barcode).",
      inputSchema: {
        storeId,
        ids: z.array(z.string().min(1)).min(1).max(20).describe("Product IDs from search_products."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ storeId, ids }) =>
      run("get_products", () => client.getProducts({ storeId: resolveStoreId(storeId), ids: [...new Set(ids)] })),
  );

  server.registerTool(
    "login_status",
    {
      title: "S-kaupat login status",
      description:
        "Whether the user is logged in to S-kaupat on this device: logged_in (with the account holder's name), " +
        "logged_out or expired. accountId is a stable ID for the logged-in S-kaupat account (the same on any device, " +
        "different for another account; null when logged out), for keeping the app's own data per account. " +
        "Never opens a window. Catalogue tools work without logging in.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => run("login_status", () => auth.status()),
  );

  server.registerTool(
    "start_login",
    {
      title: "Log in to S-kaupat",
      description:
        "Opens a small S-kaupat login window on the user's screen and waits until they log in, close the window " +
        "or the time runs out. Call it only when the user asks to log in, for example from a 'Log in' button; " +
        "never call it on your own in the middle of another task. Returns logged_in, cancelled or timed_out, " +
        "with messages in Finnish and English to show the user. If already logged in, returns at once.",
      inputSchema: {
        timeoutSeconds: z
          .number()
          .int()
          .min(30)
          .max(900)
          .default(300)
          .describe("How long to wait for the user to finish logging in."),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async ({ timeoutSeconds }) =>
      run("start_login", async () => {
        const result = await auth.startLogin({ timeoutSeconds });
        return { ...result, userMessage: LOGIN_MESSAGES[result.status] };
      }),
  );

  server.registerTool(
    "log_out",
    {
      title: "Log out of S-kaupat on this device",
      description:
        "Forgets the S-kaupat login on this device, for a 'Log out' or 'Switch account' button: the saved login, " +
        "the session in this server's own browser, and the orders remembered for pay_order and cancel_order. The " +
        "next start_login asks for the account again. Shopping lists and orders stay on the S-kaupat account. Call " +
        "it only when the user asks. Other apps using the same login on this device are logged out too.",
      inputSchema: {},
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () =>
      run("log_out", async () => {
        // The orders go with the login, before the browser part, which may fail and can be pressed again.
        await auth.logout({
          forgetLocal: () => {
            options.orders?.clear();
            reviews.clear();
          },
        });
        return { status: "logged_out" as const, userMessage: { fi: "Olet kirjautunut ulos.", en: "You are logged out." } };
      }),
  );

  server.registerTool(
    "get_product_details",
    {
      title: "Get S-kaupat product details",
      description:
        "The product page for one product in the user's store: everything search_products returns plus " +
        "description, ingredients, allergens (contains, may_contain or free_from), nutrition per 100 g or 100 ml, " +
        "country of origin, supplier and net weight. Texts are in Finnish as S-kaupat gives them. Fails with " +
        "product_unavailable when the store does not know the product.",
      inputSchema: {
        productId: z.string().min(1).describe("Product ID (EAN) from search_products or browse_category."),
        storeId,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ productId, storeId }) =>
      run("get_product_details", async () => {
        const store = resolveStoreId(storeId);
        const product = await client.getProductDetails(store, productId);
        if (!product) {
          throw new SKaupatError("product_unavailable", `Product ${productId} was not found in store ${store}.`, {
            productId,
          });
        }
        return { product };
      }),
  );

  server.registerTool(
    "list_categories",
    {
      title: "List S-kaupat product categories",
      description:
        "The store's product categories in Finnish, for a category menu. Without parent, returns the top level; " +
        "with parent (a category slug), returns that category's subcategories. Each category has a slug for " +
        "browse_category and a childCount. The tree has three levels.",
      inputSchema: {
        storeId,
        parent: z
          .string()
          .min(1)
          .optional()
          .describe("Slug of the category whose subcategories to list, e.g. 'maito-munat-ja-rasvat'."),
        depth: z
          .number()
          .int()
          .min(1)
          .max(3)
          .default(1)
          .describe("How many levels to include below the starting point."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ storeId, parent, depth }) =>
      run("list_categories", async () => {
        const store = resolveStoreId(storeId);
        const tree = await client.getCategories(store);
        let level = tree;
        let parentCategory: Category | null = null;
        if (parent) {
          parentCategory = findCategory(tree, parent);
          if (!parentCategory) {
            throw new SKaupatError("invalid_argument", `No category with slug ${parent} in store ${store}.`, { parent });
          }
          level = parentCategory.children;
        }
        return {
          storeId: store,
          parent: parentCategory ? { id: parentCategory.id, name: parentCategory.name, slug: parentCategory.slug } : null,
          categories: level.map((c) => categoryView(c, depth)),
        };
      }),
  );

  server.registerTool(
    "browse_category",
    {
      title: "Browse an S-kaupat category",
      description:
        "Products in one category of the user's store (slug from list_categories, or a product's categorySlug), " +
        "with the same product fields as search_products. Use offset to page and sort for cheapest first.",
      inputSchema: {
        storeId,
        slug: z.string().min(1).describe("Category slug, e.g. 'maito-munat-ja-rasvat/maidot-ja-piimat/maidot'."),
        limit: z.number().int().min(1).max(50).default(20).describe("Maximum products to return."),
        offset: z.number().int().min(0).max(1000).default(0).describe("Products to skip, for the next page."),
        sort: z.enum(PRODUCT_SORTS).default("relevance").describe("relevance, price_asc or price_desc."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ storeId, slug, limit, offset, sort }) =>
      run("browse_category", () => client.browseCategory({ storeId: resolveStoreId(storeId), slug, limit, offset, sort })),
  );

  const storeNameFor = (id: string): string | null => {
    const saved = selection.get();
    return saved?.id === id ? saved.name : seenStores.get(id)?.name ?? null;
  };
  /** The chosen time, when it is for this store and still ahead. */
  const currentDelivery = (store: string): SavedDelivery | null => {
    const saved = selection.getDelivery();
    return saved && saved.area.storeId === store && !isExpired(saved.slot, now()) ? saved : null;
  };
  const withToken: WithToken = (fn) => (auth.withAccessToken ? auth.withAccessToken(fn) : auth.getAccessToken().then(fn));
  const requireLists = (): ShoppingListApi => {
    if (!options.lists) throw new SKaupatError("unsupported", "Shopping lists are not available in this server.");
    return options.lists;
  };
  const getListOrThrow = async (listId: string, store: string): Promise<ShoppingList> => {
    const list = await withToken((t) => requireLists().getList(t, listId, store));
    if (!list) throw listNotFound(listId);
    return list;
  };

  const listItems = z
    .array(
      z.object({
        productId: z.string().min(1).describe("Product ID (EAN) from search_products."),
        quantity: z
          .number()
          .positive()
          .max(99)
          .default(1)
          .describe("How many (pieces), or kilograms for products sold by weight (priceBasis per_weight)."),
        allowSubstitutes: z
          .boolean()
          .default(true)
          .describe("Whether the store may pick a similar product if this one is out of stock."),
      }),
    )
    .max(50);
  const listStoreId = storeId.describe(
    "Store whose prices to show for list items. Leave out to use the store the user chose with select_store.",
  );

  server.registerTool(
    "get_shopping_lists",
    {
      title: "Get the user's S-kaupat shopping lists",
      description:
        "All of the logged-in user's S-kaupat shopping lists, with their items and current prices in the user's " +
        "store. Needs a login: fails with login_required or session_expired, then the app shows its 'Log in' " +
        "button (start_login).",
      inputSchema: { storeId: listStoreId },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ storeId }) =>
      run("get_shopping_lists", async () => {
        const store = resolveStoreId(storeId);
        const lists = await withToken((t) => requireLists().getLists(t, store));
        return { storeId: store, lists: lists.map(listView) };
      }),
  );

  server.registerTool(
    "get_shopping_list",
    {
      title: "Get one S-kaupat shopping list",
      description:
        "One shopping list with its items, current prices in the user's store and an estimated total. Fails with " +
        "list_not_found if it was deleted. Needs a login.",
      inputSchema: { listId: z.string().min(1).describe("List ID from get_shopping_lists."), storeId: listStoreId },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ listId, storeId }) =>
      run("get_shopping_list", async () => {
        const store = resolveStoreId(storeId);
        return { list: listView(await getListOrThrow(listId, store)) };
      }),
  );

  server.registerTool(
    "create_shopping_list",
    {
      title: "Create an S-kaupat shopping list",
      description:
        "Create a new shopping list on the user's S-kaupat account, optionally with products. Returns the list " +
        "and, per product, whether it was added or is missing (with a reason and Finnish and English messages). " +
        "The user finishes on the S-kaupat site: open the list and press 'Lisää kaikki ostoskoriin' (add all to " +
        "cart), then check out. Needs a login.",
      inputSchema: {
        name: z
          .string()
          .trim()
          .min(1)
          .max(60)
          .describe("List name, e.g. 'Viikonloppu'. Plain words work best; the site rejects some punctuation."),
        items: listItems.default([]).describe("Products to put on the new list."),
        storeId: listStoreId,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ name, items, storeId }) =>
      run("create_shopping_list", async () => {
        const store = resolveStoreId(storeId);
        const lists = requireLists();
        const list = await withToken((t) => lists.createList(t, name, store));
        // The list exists now: whatever happens with the products, the caller gets the list back.
        const delivery = basketDelivery(currentDelivery(store));
        const result = await addItemsToList({ client, lists, withToken, storeId: store, list, items, newList: true, delivery }).catch(
          (err): ListWriteResult => {
            const e = toSKaupatError(err);
            return {
              list,
              results: items.map((i) => ({
                productId: i.productId,
                requestedQuantity: i.quantity,
                status: "missing",
                name: null,
                error: { code: e.code, reason: "write_failed", userMessage: USER_MESSAGES[e.code] },
              })),
            };
          },
        );
        return listWriteView(result, storeNameFor(store), currentDelivery(store));
      }),
  );

  server.registerTool(
    "add_to_shopping_list",
    {
      title: "Add products to an S-kaupat shopping list",
      description:
        "Put products on an existing shopping list. A product already on the list gets the quantity given here " +
        "(it is not added twice). Returns, per product, added, updated, unchanged, missing (not sold in this " +
        "store or unknown barcode) or uncertain, so the app can show exactly what happened. Products S-kaupat " +
        "says are out of stock are still added, with a warning. Needs a login.",
      inputSchema: {
        listId: z.string().min(1).describe("List ID from get_shopping_lists or create_shopping_list."),
        items: listItems.min(1),
        storeId: listStoreId,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ listId, items, storeId }) =>
      run("add_to_shopping_list", async () => {
        const store = resolveStoreId(storeId);
        const lists = requireLists();
        const list = await getListOrThrow(listId, store);
        return listWriteView(
          await addItemsToList({ client, lists, withToken, storeId: store, list, items, delivery: basketDelivery(currentDelivery(store)) }),
          storeNameFor(store),
          currentDelivery(store),
        );
      }),
  );

  server.registerTool(
    "remove_from_shopping_list",
    {
      title: "Remove products from an S-kaupat shopping list",
      description:
        "Take products off a shopping list by product ID. Returns the list afterwards and which products were " +
        "removed or were not on the list; failed lists any that could not be removed (with the error), checked " +
        "against the list as it is now. Needs a login.",
      inputSchema: {
        listId: z.string().min(1).describe("List ID from get_shopping_lists."),
        productIds: z.array(z.string().min(1)).min(1).max(50).describe("Product IDs (EANs) to remove."),
        storeId: listStoreId,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ listId, productIds, storeId }) =>
      run("remove_from_shopping_list", async () => {
        const store = resolveStoreId(storeId);
        const lists = requireLists();
        let list = await getListOrThrow(listId, store);
        const removed: string[] = [];
        const notOnList: string[] = [];
        const failed: { productId: string; error: { code: string; userMessage: { fi: string; en: string } } }[] = [];
        let stop: SKaupatError | null = null;
        for (const productId of new Set(productIds)) {
          const rows = list.items.filter((i) => i.productId === productId);
          if (rows.length === 0) {
            notOnList.push(productId);
            continue;
          }
          if (stop) {
            failed.push({ productId, error: { code: stop.code, userMessage: stop.userMessage } });
            continue;
          }
          try {
            for (const row of rows) list = await withToken((t) => lists.removeItem(t, list.id, row.itemId, store));
            removed.push(productId);
          } catch (err) {
            // Report what was done so far instead of losing it; a lost login stops the rest.
            const e = toSKaupatError(err);
            if (removed.length === 0 && failed.length === 0 && ["login_required", "session_expired", "list_not_found"].includes(e.code)) throw e;
            if (["login_required", "session_expired", "list_not_found"].includes(e.code)) stop = e;
            failed.push({ productId, error: { code: e.code, userMessage: e.userMessage } });
          }
        }
        if (failed.length > 0) list = (await withToken((t) => lists.getList(t, list.id, store)).catch(() => null)) ?? list;
        return { list: listView(list), removed, notOnList, ...(failed.length > 0 ? { failed } : {}) };
      }),
  );

  server.registerTool(
    "delete_shopping_list",
    {
      title: "Delete an S-kaupat shopping list",
      description:
        "Permanently delete a whole shopping list from the user's S-kaupat account. Only call this when the user " +
        "has clearly asked to delete that list. Needs a login.",
      inputSchema: { listId: z.string().min(1).describe("List ID from get_shopping_lists.") },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ listId }) =>
      run("delete_shopping_list", async () => {
        const lists = requireLists();
        await withToken((t) => lists.deleteList(t, listId));
        return { deletedListId: listId };
      }),
  );

  const requireDelivery = (): DeliveryApi => {
    if (!options.delivery) throw new SKaupatError("unsupported", "Delivery times are not available in this server.");
    return options.delivery;
  };

  server.registerTool(
    "find_address",
    {
      title: "Find an address for pickup or delivery",
      description:
        "Searches addresses the way the site's 'Valitse toimitustapa' search box does: a street address with the " +
        "city works best, e.g. 'Mannerheimintie 1, Helsinki' (a city name alone finds nothing). Each match has a " +
        "title to show and a location (postalCode, latitude, longitude) to pass to get_delivery_options. Street " +
        "addresses (kind houseNumber or street) come first; S-kaupat also suggests pickup places (kind place). The " +
        "address is not saved by this server; the app may keep it for the user.",
      inputSchema: {
        query: z.string().trim().min(3).max(120).describe("What the user typed, e.g. 'Kauppakartanonkatu 7, Helsinki'."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ query }) =>
      run("find_address", async () => {
        const found = await requireDelivery().findAddresses(query);
        const addresses = found.map((a) => ({
          addressId: a.addressId,
          title: a.title,
          street: a.street,
          postalCode: a.postalCode,
          city: a.city,
          kind: a.kind,
          location:
            a.postalCode && a.latitude != null && a.longitude != null
              ? { postalCode: a.postalCode, latitude: a.latitude, longitude: a.longitude }
              : null,
        }));
        return {
          addresses,
          ...(addresses.length === 0
            ? { hint: { fi: "Kirjoita katuosoite ja kaupunki, esim. Mannerheimintie 1, Helsinki.", en: "Type a street address and city, e.g. Mannerheimintie 1, Helsinki." } }
            : {}),
        };
      }),
  );

  server.registerTool(
    "get_delivery_options",
    {
      title: "Get pickup and delivery options",
      description:
        "Ways to get an order, for the first step of choosing a time (the site's 'Valitse toimitustapa'). " +
        "Without location: the pickup places of the user's store. With location (from find_address): which " +
        "methods are offered there (pickup, home_delivery, express, each with S-kaupat's own Finnish summary such " +
        "as '8,90–14,90 € • Huomenna'); pickupOptions, the pickup places nearest to it with distanceMeters; " +
        "homeDeliveryOptions, the stores delivering there; and expressStores, stores that deliver within about an " +
        "hour. Each option, express stores included, has an areaId for get_delivery_slots; pickup and home " +
        "delivery options also have nextSlot, so the app can show 'next free: tomorrow 10–12' at once. All methods " +
        "can be chosen and ordered in the app (siteOnlyMethods is kept empty for older apps).",
      inputSchema: {
        storeId,
        location: z
          .object({
            postalCode: z.string().regex(/^\d{5}$/),
            latitude: z.number().min(59).max(71),
            longitude: z.number().min(19).max(32),
          })
          .optional()
          .describe("A location from find_address. The user's home address: don't log it."),
        date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("First day of the times counted with a location (freeTimesOnDate). Default today."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ storeId, location, date }) =>
      run("get_delivery_options", async () => {
        if (location) {
          const api = requireDelivery();
          const day = date ?? finnishDate(now());
          // Each part is useful alone; fail only when all fail.
          const [methodsResult, pickupResult, homeResult] = await Promise.allSettled([
            api.getDeliveryMethods(location),
            api.getPickupPlacesNear(location, day, 8),
            api.getHomeDeliveryNear(location.postalCode, day, dateRange(day, 3)[2]!),
          ]);
          const results = { methods: methodsResult, pickup: pickupResult, homeDelivery: homeResult };
          const failed = Object.entries(results).filter(([, r]) => r.status === "rejected");
          if (failed.length === 3) throw (pickupResult as PromiseRejectedResult).reason;
          for (const [part, r] of failed) {
            log.warn("Part of the delivery options failed", { part, message: String((r as PromiseRejectedResult).reason?.message ?? (r as PromiseRejectedResult).reason) });
          }
          const answer = methodsResult.status === "fulfilled" ? methodsResult.value : { methods: [], expressStores: [] };
          const onDay = (slots: DeliverySlot[]) => slots.filter((x) => x.date === day && x.status === "available").length;
          const pickupOptions = (pickupResult.status === "fulfilled" ? pickupResult.value : []).map((p) => ({
            ...p.area,
            distanceMeters: p.distanceMeters,
            freeTimesOnDate: onDay(p.slots),
            expressTimesOnDate: onDay(p.expressSlots),
          }));
          const homeDeliveryOptions = (homeResult.status === "fulfilled" ? homeResult.value : []).map((h) => ({
            ...h.area,
            freeTimesOnDate: onDay(h.slots),
            expressTimesOnDate: onDay(h.expressSlots),
          }));
          return {
            location: { postalCode: location.postalCode },
            date: day,
            selectedAreaId: selection.getDelivery()?.area.areaId ?? null,
            methods: answer.methods,
            pickupOptions,
            homeDeliveryOptions,
            expressStores: answer.expressStores,
            ...(failed.length > 0 ? { partial: Object.fromEntries(failed.map(([part]) => [part, true])) } : {}),
            siteOnlyMethods: [] as string[],
          };
        }
        const store = resolveStoreId(storeId);
        const known = selection.get()?.id === store ? selection.get() : seenStores.get(store);
        const name = known?.name ?? (await client.getStores([store])).get(store)?.name ?? null;
        const options = await requireDelivery().getPickupAreas(store, [name, known?.postalCode, known?.city].filter((t): t is string => !!t));
        return {
          storeId: store,
          storeName: storeNameFor(store),
          selectedAreaId: selection.getDelivery()?.area.areaId ?? null,
          options,
          methodsNeedingLocation: ["home_delivery", "express"],
        };
      }),
  );

  server.registerTool(
    "get_delivery_slots",
    {
      title: "Get pickup or delivery times",
      description:
        "The calendar for one option from get_delivery_options: one entry per day from fromDate, each with its " +
        "times (start, end, fee in euros, status available, full, closed or unknown, and closesAt, when ordering " +
        "for it closes). Only available times can be chosen; show the others greyed out. Times fill up, so call " +
        "this again right before the user chooses rather than reusing an old answer.",
      inputSchema: {
        areaId: z.string().min(1).describe("areaId from get_delivery_options."),
        fromDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("First day, YYYY-MM-DD. Defaults to today in Finland."),
        days: z.number().int().min(1).max(14).default(7).describe("How many days to return."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ areaId, fromDate, days }) =>
      run("get_delivery_slots", async () => {
        const start = fromDate ?? finnishDate(now());
        const dates = dateRange(start, days);
        // select_delivery looks a slot up within the same window, so every time shown here can be chosen.
        if (dates[dates.length - 1]! > dateRange(finnishDate(now()), BOOKING_WINDOW_DAYS).at(-1)!) {
          throw new SKaupatError("invalid_argument", `Times can be shown up to ${BOOKING_WINDOW_DAYS} days ahead.`);
        }
        const calendar = await requireDelivery().getDeliveryCalendar(areaId, start, dates[dates.length - 1]!);
        if (!calendar) throw deliveryAreaNotFound(areaId);
        const selectedSlotId = selection.getDelivery()?.slot.slotId ?? null;
        return {
          area: calendar.area,
          selectedSlotId,
          days: dates.map((date) => {
            const slots = calendar.slots.filter((slot) => slot.date === date);
            return { date, availableCount: slots.filter((slot) => slot.status === "available").length, slots };
          }),
          observedAt: now().toISOString(),
        };
      }),
  );

  server.registerTool(
    "select_delivery",
    {
      title: "Choose a pickup or delivery time",
      description:
        "Save the time the user picked (areaId and slotId from get_delivery_slots), after checking it is still " +
        "free. It is remembered like the store choice, check_basket checks lists against that day, and the " +
        "finishing instructions say exactly what to pick on the site. It does not reserve the time on S-kaupat: " +
        "place_order does that when the user orders in the app (or the user confirms it on the site). Fails with " +
        "slot_unavailable if it was taken meanwhile.",
      inputSchema: {
        areaId: z.string().min(1).describe("areaId from get_delivery_options."),
        slotId: z.string().min(1).describe("slotId from get_delivery_slots."),
      },
      annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ areaId, slotId }) =>
      run("select_delivery", async () => {
        const today = finnishDate(now());
        const dates = dateRange(today, BOOKING_WINDOW_DAYS);
        const calendar = await requireDelivery().getDeliveryCalendar(areaId, today, dates[dates.length - 1]!);
        if (!calendar) throw deliveryAreaNotFound(areaId);
        const slot = calendar.slots.find((s) => s.slotId === slotId);
        if (!slot || slot.status !== "available") {
          throw new SKaupatError("slot_unavailable", `Slot ${slotId} is ${slot?.status ?? "not offered"} in area ${areaId}.`, {
            areaId,
            slotId,
          });
        }
        const { nextSlot: _next, ...area } = calendar.area;
        if (area.storeId && area.storeId !== selection.get()?.id) {
          // The chosen store follows the chosen pickup place, so prices and lists match it.
          const details = (await client.getStores([area.storeId])).get(area.storeId);
          if (!details) {
            // Saving the time without its store would leave a choice every other tool ignores.
            throw new SKaupatError("unavailable", `The store ${area.storeId} of this option could not be read; try again.`);
          }
          selection.set({ ...(seenStores.get(area.storeId) ?? storeFromDetails(details)), selectedAt: now().toISOString() });
        }
        const saved: SavedDelivery = { area, slot, selectedAt: now().toISOString() };
        selection.setDelivery(saved);
        return { delivery: deliveryView(saved, now()) };
      }),
  );

  server.registerTool(
    "clear_delivery",
    {
      title: "Forget the chosen time",
      description: "Forget the pickup or delivery time chosen with select_delivery. The store choice stays.",
      inputSchema: {},
      annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () =>
      run("clear_delivery", async () => {
        selection.setDelivery(null);
        return { delivery: null };
      }),
  );

  server.registerTool(
    "check_basket",
    {
      title: "Check that products can be ordered",
      description:
        "Ask S-kaupat whether these products can be ordered from the user's store, for the time chosen with " +
        "select_delivery when there is one (otherwise for the store in general). Pass a listId (needs a login) " +
        "or items. Per product: ok, unavailable (with S-kaupat's own Finnish label, e.g. out of stock), " +
        "not_in_store, not_found or unknown. Read-only: nothing is added anywhere.",
      inputSchema: {
        listId: z.string().min(1).optional().describe("Check this shopping list."),
        items: z
          .array(z.object({ productId: z.string().min(1), quantity: z.number().positive().max(99).default(1) }))
          .min(1)
          .max(50)
          .optional()
          .describe("Or check these products."),
        storeId,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ listId, items, storeId }) =>
      run("check_basket", async () => {
        if (!listId === !items) throw new SKaupatError("invalid_argument", "Give either listId or items.");
        const store = resolveStoreId(storeId);
        let rows: { productId: string; name: string | null; quantity: number }[];
        if (listId) {
          const list = await getListOrThrow(listId, store);
          rows = list.items.map((i) => ({ productId: i.productId, name: i.name, quantity: i.quantity }));
        } else {
          rows = items!.map((i) => ({ productId: i.productId, name: null, quantity: i.quantity }));
        }
        const delivery = currentDelivery(store);
        const checks =
          rows.length === 0
            ? new Map()
            : await client.checkBasket(
                store,
                rows.map((r) => ({ id: r.productId, quantity: r.quantity })),
                basketDelivery(delivery),
              );
        const results = rows.map((r) => {
          const check = checks.get(r.productId);
          return { ...r, status: check?.status ?? "unknown", label: check?.label ?? null };
        });
        return {
          storeId: store,
          checkedFor: delivery ? deliveryView(delivery, now()) : null,
          items: results,
          summary: {
            ok: results.filter((r) => r.status === "ok").length,
            problems: results.filter((r) => r.status !== "ok").length,
          },
        };
      }),
  );

  const requireSite = (): SiteWindow => {
    if (!options.site) throw new SKaupatError("unsupported", "The S-kaupat window is only available in live mode.");
    return options.site;
  };

  server.registerTool(
    "open_site",
    {
      title: "Open S-kaupat to finish the order",
      description:
        "Opens S-kaupat in a window of this server's own browser, where the user is already logged in, so they " +
        "can open their list, press 'Lisää kaikki ostoskoriin' and check out there. Call it when the user asks to " +
        "finish or check out, for example from a 'Go to checkout' button. Returns what to tell the user, " +
        "including the pickup time to pick on the site when one was chosen. A pickup time chosen with " +
        "select_delivery is filled in on the site (prefilled true), so the user only checks it; the site still " +
        "confirms it at checkout. Never places an order or reserves a time.",
      inputSchema: {
        applyChoice: z
          .boolean()
          .default(true)
          .describe("Fill in the chosen pickup time on the site. false opens the site as it is."),
      },
      annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ applyChoice }) =>
      run("open_site", async () => {
        const site = requireSite();
        const store = selection.get();
        const delivery = store ? currentDelivery(store.id) : null;
        let prefilled = false;
        if (applyChoice && store && delivery && delivery.area.method === "pickup") {
          try {
            const { entries } = await site.storage();
            await site.writeStorage(prefillEntries(entries, sitePrefill(store, delivery)));
            prefilled = true;
          } catch (err) {
            if (err instanceof SKaupatError && err.code === "login_in_progress") throw err;
            log.warn("Could not fill in the pickup time on the site", { message: err instanceof Error ? err.message.split("\n")[0] : String(err) });
          }
        }
        await site.open(SITE_URL);
        return { opened: true, prefilled, nextStep: listNextStep(store?.name ?? null, delivery, prefilled) };
      }),
  );

  server.registerTool(
    "get_site_choice",
    {
      title: "Read the S-kaupat site's own choice",
      description:
        "What the S-kaupat site in this server's own browser has as its store and pickup or delivery choice " +
        "(the site keeps it in the browser), and whether that matches the time chosen with select_delivery. " +
        "Fields the site has not set are null. includeStorageShape adds the site's storage layout (key names and " +
        "value types only, never values) for diagnosing changes on the site.",
      inputSchema: {
        includeStorageShape: z.boolean().default(false).describe("Add the storage layout, for developers."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ includeStorageShape }) =>
      run("get_site_choice", async () => {
        const { entries, userPagePath } = await requireSite().storage();
        const { choice, storage } = readSiteChoice(entries);
        const saved = selection.getDelivery();
        const siteSlot = choice.deliverySlotId;
        return {
          siteChoice: choice,
          matchesSelection: saved && siteSlot ? siteSlot === saved.slot.slotId : null,
          openWindowPath: userPagePath,
          ...(includeStorageShape ? { storage } : {}),
        };
      }),
  );

  if (options.checkout) {
    const checkoutContext: CheckoutContext = {
      client,
      auth,
      checkout: options.checkout,
      orders: options.orders ?? new MemoryOrderStore(),
      reviews,
      selection,
      lists: options.lists,
      withToken,
      resolveStoreId,
      currentDelivery,
      deliveryView: (d) => deliveryView(d, now()),
      storeName: storeNameFor,
      openWindow: options.site ? (url) => options.site!.open(url) : undefined,
      orderingEnabled: options.ordering ?? true,
      now,
      run,
    };
    registerCheckoutTools(server, checkoutContext);
    registerOrderEditTools(server, checkoutContext);
  }

  return server;
}

function sitePrefill(store: SavedStore, d: SavedDelivery): SitePrefill {
  return {
    storeId: store.id,
    storeName: store.name,
    chain: store.chain,
    areaId: d.area.areaId,
    slotId: d.slot.slotId,
    date: d.slot.date,
    time: localTime(d.slot.start),
    price: d.slot.price ?? d.area.price,
    postalCode: d.area.address?.postalCode ?? null,
    city: d.area.address?.city ?? null,
  };
}

function basketDelivery(d: SavedDelivery | null): { date: string; slotId: string; areaId: string } | undefined {
  return d ? { date: d.slot.date, slotId: d.slot.slotId, areaId: d.area.areaId } : undefined;
}

function deliveryAreaNotFound(areaId: string): SKaupatError {
  return new SKaupatError("delivery_area_not_found", `Delivery area ${areaId} was not found.`, { areaId });
}

/** `count` consecutive dates from `start` (YYYY-MM-DD). */
function dateRange(start: string, count: number): string[] {
  const dates: string[] = [];
  const d = new Date(`${start}T12:00:00Z`);
  for (let i = 0; i < count; i++) {
    dates.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return dates;
}

/** The saved choice as apps show it, with what to pick on the site to match it. */
function deliveryView(d: SavedDelivery, now: Date) {
  const slot: DeliverySlot = d.slot;
  return {
    status: isExpired(slot, now) ? ("expired" as const) : ("chosen" as const),
    method: d.area.method,
    areaId: d.area.areaId,
    areaName: d.area.name,
    storeId: d.area.storeId,
    storeName: d.area.storeName,
    address: d.area.address,
    slotId: slot.slotId,
    date: slot.date,
    start: slot.start,
    end: slot.end,
    price: slot.price,
    closesAt: slot.closesAt,
    siteInstruction: deliveryInstruction(d),
  };
}

const LOGIN_MESSAGES = {
  logged_in: { fi: "Olet kirjautunut S-kaupat-tilillesi.", en: "You are logged in to your S-kaupat account." },
  cancelled: { fi: "Kirjautuminen keskeytettiin.", en: "Login was cancelled." },
  timed_out: { fi: "Kirjautuminen aikakatkaistiin. Yritä uudelleen.", en: "Login timed out. Please try again." },
};

function findCategory(tree: Category[], slug: string): Category | null {
  for (const c of tree) {
    if (c.slug === slug) return c;
    const found = findCategory(c.children, slug);
    if (found) return found;
  }
  return null;
}

interface CategoryView {
  id: string;
  name: string;
  slug: string;
  childCount: number;
  children?: CategoryView[];
}

function categoryView(c: Category, depth: number): CategoryView {
  return {
    id: c.id,
    name: c.name,
    slug: c.slug,
    childCount: c.children.length,
    ...(depth > 1 ? { children: c.children.map((child) => categoryView(child, depth - 1)) } : {}),
  };
}

/**
 * Where the user finishes: the site turns a list into a cart with one button. The site keeps its own
 * store choice in the browser, so the first time it asks for a store and a delivery method before
 * the button works (seen live 2026-10-08).
 */
function listNextStep(storeName: string | null, delivery: SavedDelivery | null, prefilled = false) {
  if (delivery && prefilled) {
    const pick = deliveryInstruction(delivery);
    return {
      fi: `Avaa ostoslista S-kaupat-sivulla ja paina "Lisää kaikki ostoskoriin". Valittu aika on valmiina sivulla; tarkista se. ${pick.fi} Tilaus vahvistetaan sivulla.`,
      en: `Open the list on the S-kaupat site and press "Lisää kaikki ostoskoriin" (add all to cart). The chosen time is already filled in on the site; check it. ${pick.en} Then check out there.`,
    };
  }
  if (delivery) {
    const pick = deliveryInstruction(delivery);
    return {
      fi: `Avaa ostoslista S-kaupat-sivulla ja paina "Lisää kaikki ostoskoriin". ${pick.fi} Tilaus vahvistetaan sivulla.`,
      en: `Open the list on the S-kaupat site and press "Lisää kaikki ostoskoriin" (add all to cart). ${pick.en} Then check out there.`,
    };
  }
  const fiStore = storeName ? `kaupaksi ${storeName}` : "kauppasi";
  const enStore = storeName ? `${storeName} as the store` : "your store";
  return {
    fi:
      "Avaa ostoslista S-kaupat-sivulla ja paina \"Lisää kaikki ostoskoriin\". Jos sivu kysyy, valitse " +
      `${fiStore} sekä nouto tai kotiinkuljetus. Tilaus vahvistetaan sivulla.`,
    en:
      "Open the list on the S-kaupat site and press \"Lisää kaikki ostoskoriin\" (add all to cart). If the site " +
      `asks, choose ${enStore} and pickup or home delivery. Then check out there.`,
  };
}

function listView(list: ShoppingList) {
  let amount = 0;
  let complete = true;
  for (const item of list.items) {
    const price = item.product?.price;
    if (price == null) complete = false;
    else amount += price * item.quantity;
    if (item.product?.approximatePrice) complete = false;
  }
  return {
    ...list,
    itemCount: list.items.length,
    // Euros at current shelf prices; complete is false when a price is missing or approximate (weighed goods).
    estimatedTotal: { amount: Math.round(amount * 100) / 100, complete },
  };
}

function listWriteView({ list, results }: ListWriteResult, storeName: string | null, delivery: SavedDelivery | null) {
  const count = (status: string) => results.filter((r) => r.status === status).length;
  return {
    list: listView(list),
    // The full product is already in list.items; a result names the row so the answer stays small.
    results: results.map((r) =>
      "item" in r ? { ...r, item: { itemId: r.item.itemId, name: r.item.name, quantity: r.item.quantity, allowSubstitutes: r.item.allowSubstitutes } } : r,
    ),
    summary: {
      added: count("added"),
      updated: count("updated"),
      unchanged: count("unchanged"),
      missing: count("missing"),
      uncertain: count("uncertain"),
      withWarnings: results.filter((r) => "warning" in r && r.warning).length,
    },
    nextStep: listNextStep(storeName, delivery),
  };
}

/** Opening hours are a nice-to-have in search results; a failure must not hide the stores. */
async function tryGetStores(client: SKaupatClient, ids: string[]): Promise<Map<string, StoreDetails> | null> {
  if (ids.length === 0) return new Map();
  try {
    return await client.getStores(ids);
  } catch (err) {
    log.warn("Could not fetch opening hours for search results", { code: toSKaupatError(err).code });
    return null;
  }
}

function storeFromDetails(d: StoreDetails): Store {
  if (d.store) return d.store;
  return {
    id: d.id,
    name: d.name,
    chain: d.chain,
    chainName: chainName(d.chain),
    street: null,
    postalCode: null,
    city: null,
    coordinates: null,
    onlineOrdering: null,
  };
}

function storeView(store: SavedStore, details: StoreDetails | undefined, now: Date) {
  const today = finnishDate(now);
  return {
    ...store,
    openingHoursToday: openingHoursOn(details?.openingHours, today),
    openingHoursWeek: details ? openingHoursWeek(details.openingHours, today) : null,
  };
}

export async function run(tool: string, fn: () => Promise<object>): Promise<CallToolResult> {
  try {
    const result = { schemaVersion: SCHEMA_VERSION, ...(await fn()) };
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      structuredContent: result,
    };
  } catch (err) {
    const e = toSKaupatError(err);
    log.error(`${tool} failed`, { code: e.code, message: e.message });
    const error = {
      schemaVersion: SCHEMA_VERSION,
      error: { code: e.code, ...ERROR_ACTIONS[e.code], message: e.message, userMessage: USER_MESSAGES[e.code], ...e.details },
    };
    return {
      content: [{ type: "text", text: JSON.stringify(error, null, 2) }],
      structuredContent: error,
      isError: true,
    };
  }
}
