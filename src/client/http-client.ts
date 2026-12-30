import { z } from "zod";
import { isProductUnavailableError, listNotFound, SKaupatError, storeNotFound } from "../errors.js";
import { log } from "../log.js";
import { chainCode, chainName, toOpeningDay } from "../stores.js";
import type { ListItemInput, ShoppingList, ShoppingListApi, ShoppingListItem } from "../lists/types.js";
import { deliveryMethod, euros, rawHandover, isoTime, slotDate, slotStatus } from "../delivery/format.js";
import type {
  AddressSuggestion,
  DeliveryApi,
  DeliveryArea,
  DeliveryCalendar,
  DeliveryLocation,
  DeliveryMethodAvailability,
  DeliveryMethodsAnswer,
  DeliverySlot,
  ExpressStore,
  NearbyHomeDelivery,
  NearbyPickup,
} from "../delivery/types.js";
import type {
  Allergen,
  AllergenLevel,
  BasketCheck,
  BasketDelivery,
  BrowseCategoryInput,
  Category,
  CategoryProductsResult,
  GetProductsInput,
  ListableProduct,
  Product,
  ProductDetails,
  ProductLookup,
  ProductSearchResult,
  ProductSort,
  ProductsResult,
  SearchProductsInput,
  SearchStoresInput,
  SKaupatClient,
  Store,
  StoreDetails,
  StoreSearchResult,
} from "./types.js";

/**
 * Direct HTTP client for S-kaupat's public catalogue API.
 *
 * The API accepts this client's own GraphQL query text without login (live-
 * verified 2026-10-07, see docs/s-kaupat-api.md), so every call sends its own
 * query and no persisted-query hashes are needed. Response shapes follow the
 * captured samples in docs/samples.
 */

export interface HttpClientOptions {
  apiUrl?: string;
  origin?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/** searchStores returns 24 stores per page. Cap paging so one call stays a few requests. */
const STORE_PAGE_SIZE = 24;
const MAX_STORE_PAGES = 3;

const STORE_SEARCH_QUERY = `query RemoteStoreSearch($query: String, $brand: StoreBrand, $cursor: String) {
  searchStores(query: $query, brand: $brand, cursor: $cursor) {
    totalCount cursor
    stores { id name brand domains
      location { address { street { default } postcode postcodeName { default } } coordinates { lat lon } } }
  }
}`;

/** The same Store type as in searchStores, so the address comes with it (select_store may run without a search). */
const STORE_DETAIL_FIELDS =
  "id name brand domains location { address { street { default } postcode postcodeName { default } } coordinates { lat lon } } weeklyOpeningHours { openingTimes { date day mode ranges { open close } } }";

/** Product fields shared by search, category browsing and lookups by EAN (all seen in docs/samples). */
const PRODUCT_FIELDS =
  "id ean name price brandName approxPrice priceUnit basicQuantityUnit quantityMultiplier isAgeLimitedByAlcohol frozen packagingLabels " +
  "availability { label date } location { aisle shelf } hierarchyPath { id name slug } " +
  "pricing { currentPrice regularPrice campaignPrice campaignPriceValidUntil lowest30DayPrice comparisonPrice " +
  "comparisonUnit depositPrice isApproximatePrice } " +
  "productDetails { productImages { mainImage { urlTemplate } } }";

const PRODUCT_LIST_QUERY = `query RemoteFilteredProducts($storeId: ID!, $queryString: String, $from: Int, $limit: Int, $orderBy: SortKey, $order: SortOrder) {
  store(id: $storeId) { id
    products(queryString: $queryString, from: $from, limit: $limit, orderBy: $orderBy, order: $order) {
      total productListItems { product { ${PRODUCT_FIELDS} } }
    }
  }
}`;

const CATEGORY_PRODUCTS_QUERY = `query RemoteFilteredProducts($storeId: ID!, $slug: String, $from: Int, $limit: Int, $orderBy: SortKey, $order: SortOrder) {
  store(id: $storeId) { id
    products(slug: $slug, from: $from, limit: $limit, orderBy: $orderBy, order: $order) {
      total productListItems { product { ${PRODUCT_FIELDS} } }
    }
  }
}`;

/** Product page fields on top of PRODUCT_FIELDS (all seen in docs/samples/product-detail.json and category-browse.json). */
const PRODUCT_DETAIL_QUERY = `query RemoteProductInfo($id: ID!, $storeId: ID!) {
  product(id: $id, storeId: $storeId) { ${PRODUCT_FIELDS}
    description ingredientStatement supplierName countryName { fi }
    nutrients { name value ri kcal } allergens { allergenTypeCode allergenTypeText levelOfContainmentCode }
    measurement { netWeight }
  }
}`;

const NAVIGATION_QUERY = `query RemoteNavigation($id: ID!) {
  store(id: $id) { id navigation { id name slug children { id name slug children { id name slug } } } }
}`;

/** The category tree is about 160 KB per store and changes rarely. */
const CATEGORY_CACHE_MS = 6 * 60 * 60_000;

const PRODUCTS_BY_EAN_QUERY = `query RemoteProductsByEans($storeId: ID!, $eans: [String!]) {
  store(id: $storeId) { id
    products(eans: $eans) { total productListItems { product { ${PRODUCT_FIELDS} } } }
  }
}`;

/** Same lookup through ProductList.items, which also exposes the per-store sokId (docs/samples/availability-with-date.json). */
const LISTABLE_PRODUCTS_QUERY = `query RemoteListableProducts($storeId: ID!, $eans: [String!]) {
  store(id: $storeId) { id
    products(eans: $eans) { items { ${PRODUCT_FIELDS} store(storeId: $storeId) { sokId } } }
  }
}`;

const CHECK_BASKET_QUERY = `query RemoteCheckBasket($items: [PartialCartItemInput!]!, $storeId: ID!, $deliveryDate: String, $slotId: ID, $areaId: ID) {
  validateCart(partialCartItems: $items, storeId: $storeId, deliveryDate: $deliveryDate, slotId: $slotId, areaId: $areaId) {
    cartValidationItems { ean labels { labelText } validationError { __typename
      ... on ProductAvailabilityError { labelText } } }
  }
}`;

/** Delivery fields, all seen in the site's own deliveryArea and deliverySlot queries (docs/s-kaupat-api.md section 5). */
const AREA_FIELDS =
  "areaId name storeId price description deliveryMethod isFastTrack alcoholSellingAllowed " +
  "store { id name } address { street postalCode city }";
const NEXT_SLOT_FIELDS = "nextDeliverySlot { slotId startDateTime price availability isClosed isFastTrack }";
const SLOT_FIELDS = "slotId areaId isClosed availability startDateTime endDateTime closingTimestamp price isFastTrack";
/*
 * The site's own delivery picker works from an address (seen live 2026-10-08; it sends only hashes of
 * its queries, so these are this server's own, from the field names in its responses). Values go
 * into the query text as literals, already validated, so no S-kaupat type names are needed.
 */
function addressSearchQuery(text: string): string {
  return `query AddressSearch { addressAutosuggest(countryCode: "FIN", query: ${JSON.stringify(text)}, searchContext: DELIVERY_METHOD_SELECTION) {
    id title streetAddress postalCode city latitude longitude resultType } }`;
}

function locationLiteral(l: DeliveryLocation): string {
  return `{ latitude: ${Number(l.latitude)}, longitude: ${Number(l.longitude)} }`;
}

/** Type and field names as in the site's own DeliveryMethodSelection and StoreSelection queries. */
function deliveryMethodsQuery(l: DeliveryLocation): string {
  return `query DeliveryMethods { lookupLocationDeliveryAvailability(input: { postalCode: ${JSON.stringify(l.postalCode)}, coordinates: ${locationLiteral(l)} }) {
    deliveryOptions { deliveryOptionType name deliveryMethods { id deliveryType name }
      ... on OnDemandDeliveryOption { storeDeliveryOptionAvailability { status summary } }
      ... on SlotBasedDeliveryOption { slotsDeliveryOptionAvailability { status summary } } }
    storeDeliveryAvailabilities { oneHour { ...ExpressStore } robot { ...ExpressStore } } } }
  fragment ExpressStore on StoreDeliveryAvailability { deliveryAreaId status shortSummary longSummary deliveryFee { formatted } store { id name brand } }`;
}

const COORDINATE_SLOT_FIELDS = "id price closingTime deliveryTimeStart deliveryTimeEnd isAlcoholSellingAllowed";

function homeDeliveryQuery(postalCode: string, startDate: string, endDate: string): string {
  return `query HomeDeliverySlots { homeDeliverySlotsForPostalCode(postalCode: ${JSON.stringify(postalCode)}, startDate: ${JSON.stringify(startDate)}, endDate: ${JSON.stringify(endDate)}) {
    homeDeliverySlotsInStores { groupInfo { storeId storeName storeBrand isForContractCustomers deliveryAreaIds }
      slots { ${COORDINATE_SLOT_FIELDS} } fastTrackSlots { ${COORDINATE_SLOT_FIELDS} } } } }`;
}

function nearbyPickupQuery(l: DeliveryLocation, date: string, limit: number): string {
  return `query NearbyPickup { pickupSlotsForCoordinates(startDate: ${JSON.stringify(date)}, endDate: ${JSON.stringify(date)}, closeToCoordinates: ${locationLiteral(l)}, limit: ${Math.trunc(limit)}) {
    slotsInPickupPoints { distance store { id brand name } pickupPoint { id name description address { street city postalCode } }
      slots { ${COORDINATE_SLOT_FIELDS} } fastTrackSlots { ${COORDINATE_SLOT_FIELDS} } } } }`;
}

/** At most this many pickup areas are described per store, in one request. */
const MAX_PICKUP_AREAS = 6;

/**
 * The store's pickup areas. Live 2026-10-08, a search without text found nothing for Prisma
 * Herttoniemi, so the same search also runs with the store's name, postal code and city, one alias each.
 */
function pickupAreasQuery(texts: number): string {
  const vars = Array.from({ length: texts }, (_, i) => `, $t${i}: String`).join("");
  const field = (alias: string, text: string) =>
    `${alias}: searchPickupDeliveryAreas(storeId: $storeId, freetext: ${text}, pageSize: ${MAX_PICKUP_AREAS}) { areas { areaId store { id } } }`;
  const fields = [field("s", "null"), ...Array.from({ length: texts }, (_, i) => field(`s${i}`, `$t${i}`))].join(" ");
  return `query SearchPickupDeliveryAreas($storeId: ID!${vars}) { ${fields} }`;
}

const DELIVERY_CALENDAR_QUERY = `query GetDeliveryArea($id: ID!, $startDate: String, $endDate: String) {
  deliveryArea(id: $id) { ${AREA_FIELDS} deliverySlots(startDate: $startDate, endDate: $endDate) { date deliveryTimes { ${SLOT_FIELDS} } } }
}`;

/** Several areas with their next free slot in one request, each under its own alias. */
function deliveryAreasQuery(count: number): string {
  const vars = Array.from({ length: count }, (_, i) => `$a${i}: ID!`).join(", ");
  const fields = Array.from({ length: count }, (_, i) => `a${i}: deliveryArea(id: $a${i}) { ${AREA_FIELDS} ${NEXT_SLOT_FIELDS} }`).join(" ");
  return `query GetDeliveryAreaWithNextSlot(${vars}) { ${fields} }`;
}

/** One shopping list with each item's product priced in $storeId. Items are a union in S-kaupat's schema. */
const LIST_FIELDS =
  "id name createdAt items { ... on ShoppingListItem { id ean sokId quantity isReplaceable name " +
  `product(storeId: $storeId) { ${PRODUCT_FIELDS} } } }`;

const LIST_QUERIES = {
  getLists: `query RemoteGetUserLists($storeId: ID!) { shoppingLists { ${LIST_FIELDS} } }`,
  getList: `query RemoteGetUserListById($id: ID!, $storeId: ID!) { shoppingList(id: $id) { ${LIST_FIELDS} } }`,
  createList: `mutation RemoteCreateUserList($name: String!, $storeId: ID!) { createShoppingList(name: $name) { ${LIST_FIELDS} } }`,
  addItem: `mutation RemoteAddToShoppingList($storeId: ID!, $shoppingListId: ID!, $item: ShoppingListItemInput!) {
    createShoppingListItem(shoppingListId: $shoppingListId, item: $item) { ${LIST_FIELDS} } }`,
  removeItem: `mutation RemoteRemoveShoppingListItem($storeId: ID!, $shoppingListId: ID!, $itemId: ID!) {
    deleteShoppingListItem(shoppingListId: $shoppingListId, itemId: $itemId) { ${LIST_FIELDS} } }`,
  deleteList: "mutation RemoteRemoveUserList($id: ID!) { deleteShoppingList(id: $id) { id } }",
} as const;

/** GraphQL error codes that mean the access token was not accepted. */
const AUTH_ERROR_CODES = ["UNAUTHENTICATED", "UNAUTHORIZED", "FORBIDDEN"];

/** A price-sorted search orders this many of the most relevant matches. */
export const PRICE_SORT_POOL = 50;

const SORTS: Record<ProductSort, { orderBy?: string; order?: string }> = {
  relevance: {},
  price_asc: { orderBy: "price", order: "asc" },
  price_desc: { orderBy: "price", order: "desc" },
};

const PricingSchema = z
  .object({
    currentPrice: z.number().nullish(),
    regularPrice: z.number().nullish(),
    campaignPrice: z.number().nullish(),
    campaignPriceValidUntil: z.string().nullish(),
    lowest30DayPrice: z.number().nullish(),
    comparisonPrice: z.number().nullish(),
    comparisonUnit: z.string().nullish(),
    depositPrice: z.number().nullish(),
    isApproximatePrice: z.boolean().nullish(),
  })
  .passthrough();

const ApiProductSchema = z
  .object({
    ean: z.string(),
    name: z.string(),
    price: z.number().nullish(),
    brandName: z.string().nullish(),
    priceUnit: z.string().nullish(),
    basicQuantityUnit: z.string().nullish(),
    quantityMultiplier: z.number().nullish(),
    approxPrice: z.boolean().nullish(),
    isAgeLimitedByAlcohol: z.boolean().nullish(),
    frozen: z.boolean().nullish(),
    packagingLabels: z.array(z.string()).nullish(),
    location: z
      .object({ aisle: z.coerce.string().nullish(), shelf: z.coerce.string().nullish() })
      .passthrough()
      .nullish(),
    pricing: PricingSchema.nullish(),
    hierarchyPath: z.array(z.object({ name: z.string(), slug: z.string().nullish() }).passthrough()).nullish(),
    productDetails: z
      .object({
        productImages: z
          .object({ mainImage: z.object({ urlTemplate: z.string() }).passthrough().nullish() })
          .passthrough()
          .nullish(),
      })
      .passthrough()
      .nullish(),
  })
  .passthrough();

const ProductListResponseSchema = z.object({
  data: z.object({
    store: z
      .object({
        products: z.object({
          total: z.number().nullish(),
          productListItems: z.array(z.object({ product: ApiProductSchema }).passthrough()),
        }),
      })
      .nullable(),
  }),
});

const GraphQLErrorsSchema = z.object({
  errors: z.array(
    z
      .object({
        message: z.string().optional(),
        extensions: z.object({ code: z.string().optional() }).passthrough().optional(),
      })
      .passthrough(),
  ),
});

export class HttpSKaupatClient implements SKaupatClient, ShoppingListApi, DeliveryApi {
  private readonly apiUrl: string;
  private readonly origin: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly categoryCache = new Map<string, { categories: Category[]; until: number }>();

  constructor(private readonly options: HttpClientOptions = {}) {
    this.apiUrl = options.apiUrl ?? "https://api.s-kaupat.fi/";
    this.origin = options.origin ?? "https://www.s-kaupat.fi";
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async searchStores({ query, chain, limit }: SearchStoresInput): Promise<StoreSearchResult> {
    const stores: Store[] = [];
    let total: number | null = null;
    let cursor: string | null = null;
    for (let page = 0; page < MAX_STORE_PAGES && stores.length < limit; page++) {
      const raw = await this.post("RemoteStoreSearch", STORE_SEARCH_QUERY, {
        query: query ?? null,
        brand: chain ?? null,
        cursor,
      });
      const parsed = StoreSearchResponseSchema.safeParse(raw);
      if (!parsed.success) {
        log.warn("Unexpected store search response", { issues: parsed.error.issues.slice(0, 3) });
        throw new SKaupatError("upstream_error", "S-kaupat returned an unexpected store search response.");
      }
      const result = parsed.data.data.searchStores;
      total = result.totalCount ?? total;
      stores.push(...result.stores.map(mapStore));
      cursor = result.cursor ?? null;
      if (!cursor || result.stores.length < STORE_PAGE_SIZE) break;
    }
    return { total, stores: stores.slice(0, limit) };
  }

  /** Fetches several stores in one request using GraphQL aliases (s0, s1, …). */
  async getStores(ids: string[]): Promise<Map<string, StoreDetails>> {
    const unique = [...new Set(ids)];
    const found = new Map<string, StoreDetails>();
    if (unique.length === 0) return found;
    const params = unique.map((_, i) => `$s${i}: ID!`).join(", ");
    const fields = unique.map((_, i) => `s${i}: store(id: $s${i}) { ${STORE_DETAIL_FIELDS} }`).join(" ");
    const variables = Object.fromEntries(unique.map((id, i) => [`s${i}`, id]));
    const raw = await this.post("RemoteStores", `query RemoteStores(${params}) { ${fields} }`, variables);
    const data = (raw as { data?: Record<string, unknown> | null }).data ?? {};
    unique.forEach((id, i) => {
      const parsed = ApiStoreDetailSchema.nullish().safeParse(data[`s${i}`]);
      if (!parsed.success) {
        log.warn("Unexpected store response", { storeId: id, issues: parsed.error.issues.slice(0, 3) });
        return;
      }
      const s = parsed.data;
      if (!s) return;
      found.set(id, {
        id: s.id,
        name: s.name,
        chain: chainCode(s.brand),
        ...(s.location ? { store: mapStore(s) } : {}),
        openingHours: (s.weeklyOpeningHours ?? []).flatMap((w) => w.openingTimes.map(toOpeningDay)),
      });
    });
    return found;
  }

  async searchProducts({ storeId, query, limit, offset = 0, sort = "relevance" }: SearchProductsInput): Promise<ProductSearchResult> {
    if (sort !== "relevance") {
      // S-kaupat's own price sort ranks every loose text match ("maito" -> yeast, margarine,
      // lollipops), so a price sort reorders only the most relevant matches.
      const { products, total, observedAt } = await this.listProducts(storeId, "RemoteFilteredProducts", PRODUCT_LIST_QUERY, {
        queryString: query,
        from: 0,
        limit: PRICE_SORT_POOL,
      });
      const sign = sort === "price_asc" ? 1 : -1;
      const sorted = products
        .filter((p) => p.price != null)
        .sort((a, b) => sign * (a.price! - b.price!))
        .concat(products.filter((p) => p.price == null));
      return {
        storeId,
        query,
        total: total == null ? sorted.length : Math.min(total, sorted.length),
        offset,
        sort,
        products: sorted.slice(offset, offset + limit),
        observedAt,
      };
    }
    const { products, total, observedAt } = await this.listProducts(storeId, "RemoteFilteredProducts", PRODUCT_LIST_QUERY, {
      queryString: query,
      from: offset,
      limit,
    });
    return { storeId, query, total, offset, sort, products, observedAt };
  }

  /**
   * Looks up exact EANs in one request. An EAN the store does not return is
   * not_found: either the barcode is unknown or the store does not sell it.
   */
  async getProducts({ storeId, ids }: GetProductsInput): Promise<ProductsResult> {
    const { products, observedAt } = await this.listProducts(storeId, "RemoteProductsByEans", PRODUCTS_BY_EAN_QUERY, {
      eans: ids,
    });
    const byId = new Map(products.map((p) => [p.id, p]));
    const results: ProductLookup[] = ids.map((id) => {
      const product = byId.get(id);
      return product
        ? { id, status: "found", product }
        : { id, status: "not_found", reason: "Not sold in this store, or not a known barcode." };
    });
    return { storeId, results, observedAt };
  }

  async getProductDetails(storeId: string, id: string): Promise<ProductDetails | null> {
    const raw = await this.post("RemoteProductInfo", PRODUCT_DETAIL_QUERY, { id, storeId });
    const parsed = ProductDetailResponseSchema.safeParse(raw);
    if (!parsed.success) {
      log.warn("Unexpected product detail response", { issues: parsed.error.issues.slice(0, 3) });
      throw new SKaupatError("upstream_error", "S-kaupat returned an unexpected product response.");
    }
    const p = parsed.data.data.product;
    return p ? mapProductDetails(p, storeId, new Date().toISOString()) : null;
  }

  async getCategories(storeId: string): Promise<Category[]> {
    const cached = this.categoryCache.get(storeId);
    if (cached && cached.until > Date.now()) return cached.categories;
    const raw = await this.post("RemoteNavigation", NAVIGATION_QUERY, { id: storeId });
    const parsed = NavigationResponseSchema.safeParse(raw);
    if (!parsed.success) {
      log.warn("Unexpected category response", { issues: parsed.error.issues.slice(0, 3) });
      throw new SKaupatError("upstream_error", "S-kaupat returned an unexpected category response.");
    }
    const store = parsed.data.data.store;
    if (!store) throw storeNotFound(storeId);
    const categories = (store.navigation ?? []).map(mapCategory);
    this.categoryCache.set(storeId, { categories, until: Date.now() + CATEGORY_CACHE_MS });
    return categories;
  }

  async browseCategory({ storeId, slug, limit, offset = 0, sort = "relevance" }: BrowseCategoryInput): Promise<CategoryProductsResult> {
    const { products, total, observedAt } = await this.listProducts(storeId, "RemoteFilteredProducts", CATEGORY_PRODUCTS_QUERY, {
      slug,
      from: offset,
      limit,
      ...SORTS[sort],
    });
    return { storeId, slug, total, offset, sort, products, observedAt };
  }

  async getListableProducts(storeId: string, ids: string[]): Promise<Map<string, ListableProduct>> {
    const raw = await this.post("RemoteListableProducts", LISTABLE_PRODUCTS_QUERY, { storeId, eans: ids });
    const parsed = ListableProductsResponseSchema.safeParse(raw);
    if (!parsed.success) {
      log.warn("Unexpected listable products response", { issues: parsed.error.issues.slice(0, 3) });
      throw new SKaupatError("upstream_error", "S-kaupat returned an unexpected product response.");
    }
    const store = parsed.data.data.store;
    if (!store) throw storeNotFound(storeId);
    const observedAt = new Date().toISOString();
    const found = new Map<string, ListableProduct>();
    for (const p of store.products.items) {
      found.set(p.ean, { product: mapProduct(p, storeId, observedAt), sokId: p.store?.sokId ?? null });
    }
    return found;
  }

  async checkBasket(
    storeId: string,
    items: { id: string; quantity: number }[],
    delivery?: BasketDelivery,
  ): Promise<Map<string, BasketCheck>> {
    const raw = await this.post("RemoteCheckBasket", CHECK_BASKET_QUERY, {
      storeId,
      deliveryDate: delivery?.date ?? null,
      slotId: delivery?.slotId ?? null,
      areaId: delivery?.areaId ?? null,
      // PartialCartItemInput.itemCount is a string.
      items: items.map((i) => ({ ean: i.id, itemCount: String(i.quantity) })),
    });
    const parsed = CheckBasketResponseSchema.safeParse(raw);
    if (!parsed.success) {
      log.warn("Unexpected cart check response", { issues: parsed.error.issues.slice(0, 3) });
      throw new SKaupatError("upstream_error", "S-kaupat returned an unexpected cart check response.");
    }
    const checks = new Map<string, BasketCheck>();
    for (const item of parsed.data.data.validateCart.cartValidationItems) {
      const error = item.validationError;
      const status: BasketCheck["status"] = !error
        ? "ok"
        : error.__typename === "ProductNotFoundError"
          ? "not_found"
          : error.__typename === "ProductNotInAssortmentError"
            ? "not_in_store"
            : "unavailable";
      checks.set(item.ean, {
        id: item.ean,
        status,
        label: error?.labelText ?? item.labels?.find((l) => l.labelText)?.labelText ?? null,
      });
    }
    return checks;
  }

  // Delivery and pickup (no login needed).

  async getPickupAreas(storeId: string, searchTexts: string[] = []): Promise<DeliveryArea[]> {
    const texts = [...new Set(searchTexts.map((t) => t.trim()).filter(Boolean))];
    const raw = await this.post("SearchPickupDeliveryAreas", pickupAreasQuery(texts.length), {
      storeId,
      ...Object.fromEntries(texts.map((t, i) => [`t${i}`, t])),
    });
    const parsed = PickupAreasResponseSchema.safeParse(raw);
    if (!parsed.success) {
      log.warn("Unexpected pickup area response", { issues: parsed.error.issues.slice(0, 3) });
      throw new SKaupatError("upstream_error", "S-kaupat returned an unexpected pickup area response.");
    }
    const found = Object.values(parsed.data.data).flatMap((search) => search?.areas ?? []);
    log.info("Pickup area search", { storeId, searches: texts.length + 1, found: found.length });
    // The store's own areas first; a text search may also find other stores' pickup points.
    const ordered = [...found.filter((a) => a.store?.id === storeId), ...found.filter((a) => a.store?.id !== storeId)];
    const ids = [...new Set(ordered.map((a) => a.areaId))].slice(0, MAX_PICKUP_AREAS);
    if (ids.length === 0) return [];
    const variables = Object.fromEntries(ids.map((id, i) => [`a${i}`, id]));
    const details = await this.post("GetDeliveryAreaWithNextSlot", deliveryAreasQuery(ids.length), variables);
    const areas = DeliveryAreasResponseSchema.safeParse(details);
    if (!areas.success) {
      log.warn("Unexpected delivery area response", { issues: areas.error.issues.slice(0, 3) });
      throw new SKaupatError("upstream_error", "S-kaupat returned an unexpected delivery area response.");
    }
    const now = new Date();
    return ids.flatMap((_, i) => {
      const area = areas.data.data[`a${i}`];
      return area ? [mapDeliveryArea(area, now)] : [];
    });
  }

  async getDeliveryCalendar(areaId: string, startDate: string, endDate: string): Promise<DeliveryCalendar | null> {
    const raw = await this.post("GetDeliveryArea", DELIVERY_CALENDAR_QUERY, { id: areaId, startDate, endDate });
    const parsed = DeliveryCalendarResponseSchema.safeParse(raw);
    if (!parsed.success) {
      log.warn("Unexpected delivery calendar response", { issues: parsed.error.issues.slice(0, 3) });
      throw new SKaupatError("upstream_error", "S-kaupat returned an unexpected delivery calendar response.");
    }
    const area = parsed.data.data.deliveryArea;
    if (!area) return null;
    const now = new Date();
    const slots = (area.deliverySlots ?? [])
      .flatMap((day) => day.deliveryTimes ?? [])
      .flatMap((t) => {
        const slot = mapSlot(t, area.areaId, now);
        return slot ? [slot] : [];
      })
      .sort((a, b) => a.start.localeCompare(b.start));
    return { area: mapDeliveryArea(area, now), slots };
  }

  async findAddresses(text: string): Promise<AddressSuggestion[]> {
    // The user's address is in these query texts: private keeps S-kaupat's error text about them out of the log.
    const raw = await this.post("AddressSearch", addressSearchQuery(text), {}, undefined, { private: true });
    const parsed = AddressSearchResponseSchema.safeParse(raw);
    if (!parsed.success) {
      log.warn("Unexpected address search response", { issues: parsed.error.issues.slice(0, 3) });
      throw new SKaupatError("upstream_error", "S-kaupat returned an unexpected address search response.");
    }
    return (parsed.data.data.addressAutosuggest ?? []).map((a) => ({
      addressId: String(a.id),
      title: a.title?.trim() || [a.streetAddress, a.city].filter(Boolean).join(", "),
      street: trimmed(a.streetAddress),
      postalCode: trimmed(a.postalCode),
      city: trimmed(a.city),
      latitude: a.latitude ?? null,
      longitude: a.longitude ?? null,
      kind: a.resultType ?? null,
    }))
      // S-kaupat puts a few suggested pickup places first whatever was typed (seen live 2026-10-08);
      // the addresses that match come after them.
      .sort((x, y) => Number(x.kind === "place") - Number(y.kind === "place"));
  }

  async getDeliveryMethods(location: DeliveryLocation): Promise<DeliveryMethodsAnswer> {
    const raw = await this.post("DeliveryMethods", deliveryMethodsQuery(location), {}, undefined, { private: true });
    const parsed = DeliveryMethodsResponseSchema.safeParse(raw);
    if (!parsed.success) {
      log.warn("Unexpected delivery methods response", { issues: parsed.error.issues.slice(0, 3) });
      throw new SKaupatError("upstream_error", "S-kaupat returned an unexpected delivery methods response.");
    }
    const lookup = parsed.data.data.lookupLocationDeliveryAvailability;
    const methods = (lookup?.deliveryOptions ?? []).map((o) => {
      const availability = o.slotsDeliveryOptionAvailability ?? o.storeDeliveryOptionAvailability ?? null;
      return {
        method: optionMethod(o.deliveryOptionType),
        available: availableStatus(availability?.status),
        name: o.name?.trim() || null,
        summary: availability?.summary?.trim() || null,
        variants: (o.deliveryMethods ?? []).map((m) => m.deliveryType ?? m.id ?? "").filter(Boolean),
      };
    });
    const stores = lookup?.storeDeliveryAvailabilities;
    const expressStores: ExpressStore[] = (["oneHour", "robot"] as const).flatMap((key) =>
      asList(stores?.[key]).map((e) => ({
        kind: key === "oneHour" ? ("one_hour" as const) : ("robot" as const),
        areaId: e.deliveryAreaId ?? null,
        storeId: e.store?.id ?? null,
        storeName: e.store?.name?.trim() || null,
        available: availableStatus(e.status),
        summary: e.shortSummary?.trim() || null,
        details: e.longSummary?.trim() || null,
        fee: e.deliveryFee?.formatted?.trim() || null,
      })),
    );
    return { methods, expressStores };
  }

  async getHomeDeliveryNear(postalCode: string, startDate: string, endDate: string): Promise<NearbyHomeDelivery[]> {
    const raw = await this.post("HomeDeliverySlots", homeDeliveryQuery(postalCode, startDate, endDate), {}, undefined, { private: true });
    const parsed = HomeDeliveryResponseSchema.safeParse(raw);
    if (!parsed.success) {
      log.warn("Unexpected home delivery response", { issues: parsed.error.issues.slice(0, 3) });
      throw new SKaupatError("upstream_error", "S-kaupat returned an unexpected home delivery response.");
    }
    const now = new Date();
    return (parsed.data.data.homeDeliverySlotsForPostalCode?.homeDeliverySlotsInStores ?? []).flatMap((group) => {
      const info = group.groupInfo;
      // Contract-customer deliveries are for businesses.
      if (!info || info.isForContractCustomers) return [];
      const areaId = info.deliveryAreaIds?.[0];
      if (!areaId) return [];
      const slots = coordinateSlots(group.slots, areaId, now, false);
      const area: DeliveryArea = {
        areaId,
        name: info.storeName?.trim() || null,
        method: "home_delivery",
        storeId: info.storeId ?? null,
        storeName: info.storeName?.trim() || null,
        price: null,
        description: null,
        address: null,
        alcoholAllowed: group.slots?.[0]?.isAlcoholSellingAllowed ?? null,
        nextSlot: slots.find((x) => x.status === "available") ?? null,
      };
      return [{ area, slots, expressSlots: coordinateSlots(group.fastTrackSlots, areaId, now, true) }];
    });
  }

  async getPickupPlacesNear(location: DeliveryLocation, date: string, limit: number): Promise<NearbyPickup[]> {
    const raw = await this.post("NearbyPickup", nearbyPickupQuery(location, date, limit), {}, undefined, { private: true });
    const parsed = NearbyPickupResponseSchema.safeParse(raw);
    if (!parsed.success) {
      log.warn("Unexpected nearby pickup response", { issues: parsed.error.issues.slice(0, 3) });
      throw new SKaupatError("upstream_error", "S-kaupat returned an unexpected nearby pickup response.");
    }
    const now = new Date();
    return (parsed.data.data.pickupSlotsForCoordinates?.slotsInPickupPoints ?? []).flatMap((p) => {
      const point = p.pickupPoint;
      const pointId = point?.id;
      if (!point || !pointId) return [];
      const slots = coordinateSlots(p.slots, pointId, now, false);
      const area: DeliveryArea = {
        areaId: pointId,
        name: point.name?.trim() || null,
        method: "pickup",
        storeId: p.store?.id ?? null,
        storeName: p.store?.name?.trim() || null,
        price: null,
        description: point.description?.trim() || null,
        address: point.address
          ? { street: trimmed(point.address.street), postalCode: trimmed(point.address.postalCode), city: trimmed(point.address.city) }
          : null,
        alcoholAllowed: p.slots?.[0]?.isAlcoholSellingAllowed ?? null,
        nextSlot: slots.find((x) => x.status === "available") ?? null,
      };
      return [
        {
          area,
          distanceMeters: p.distance == null ? null : Math.round(p.distance),
          slots,
          expressSlots: coordinateSlots(p.fastTrackSlots, pointId, now, true),
        },
      ];
    });
  }

  // Shopping lists (need a login).

  async getLists(accessToken: string, storeId: string): Promise<ShoppingList[]> {
    const data = await this.listCall("RemoteGetUserLists", LIST_QUERIES.getLists, { storeId }, accessToken);
    return z.array(ApiListSchema).parse(data.shoppingLists ?? []).map((l) => mapList(l, storeId));
  }

  async getList(accessToken: string, listId: string, storeId: string): Promise<ShoppingList | null> {
    const data = await this.listCall("RemoteGetUserListById", LIST_QUERIES.getList, { id: listId, storeId }, accessToken).catch(
      (err: unknown) => {
        if (err instanceof SKaupatError && err.code === "list_not_found") return { shoppingList: null };
        throw err;
      },
    );
    const list = ApiListSchema.nullish().parse(data.shoppingList);
    return list ? mapList(list, storeId) : null;
  }

  async createList(accessToken: string, name: string, storeId: string): Promise<ShoppingList> {
    const data = await this.listCall("RemoteCreateUserList", LIST_QUERIES.createList, { name, storeId }, accessToken);
    return mapList(ApiListSchema.parse(data.createShoppingList), storeId);
  }

  async addItem(accessToken: string, listId: string, item: ListItemInput, storeId: string): Promise<ShoppingList> {
    const data = await this.listCall(
      "RemoteAddToShoppingList",
      LIST_QUERIES.addItem,
      { storeId, shoppingListId: listId, item },
      accessToken,
    );
    return mapList(ApiListSchema.parse(data.createShoppingListItem), storeId);
  }

  async removeItem(accessToken: string, listId: string, itemId: string, storeId: string): Promise<ShoppingList> {
    const data = await this.listCall(
      "RemoteRemoveShoppingListItem",
      LIST_QUERIES.removeItem,
      { storeId, shoppingListId: listId, itemId },
      accessToken,
    );
    return mapList(ApiListSchema.parse(data.deleteShoppingListItem), storeId);
  }

  async deleteList(accessToken: string, listId: string): Promise<void> {
    await this.listCall("RemoteRemoveUserList", LIST_QUERIES.deleteList, { id: listId }, accessToken);
  }

  /** An authenticated list call; returns `data`. A response that does not match the schema throws, which tools report as upstream_error. */
  private async listCall(
    operationName: string,
    query: string,
    variables: Record<string, unknown>,
    accessToken: string,
  ): Promise<Record<string, unknown>> {
    let raw: { data?: Record<string, unknown> | null; errors?: { message?: string }[] };
    try {
      raw = (await this.post(operationName, query, variables, accessToken)) as typeof raw;
      // The call's own field null next to an error is a failure too, not an empty answer.
      const fields = Object.values(raw.data ?? {});
      if (raw.errors?.length && fields.length > 0 && fields.every((v) => v === null)) {
        throw new SKaupatError("upstream_error", raw.errors[0]?.message ?? "S-kaupat returned a GraphQL error.");
      }
    } catch (err) {
      // A list deleted elsewhere (e.g. on the site) comes back as a GraphQL "Not Found" error (live 2026-10-08).
      const listId = variables.shoppingListId ?? variables.id;
      if (err instanceof SKaupatError && err.code === "upstream_error" && typeof listId === "string" && /not found/i.test(err.message)) {
        throw listNotFound(listId);
      }
      throw err;
    }
    return raw.data ?? {};
  }

  private async listProducts(
    storeId: string,
    operationName: string,
    query: string,
    variables: Record<string, unknown>,
  ): Promise<{ products: Product[]; total: number | null; observedAt: string }> {
    const raw = await this.post(operationName, query, { storeId, ...variables });
    const observedAt = new Date().toISOString();
    const parsed = ProductListResponseSchema.safeParse(raw);
    if (!parsed.success) {
      log.warn("Unexpected product list response", { operationName, issues: parsed.error.issues.slice(0, 3) });
      throw new SKaupatError("upstream_error", "S-kaupat returned an unexpected product response.");
    }
    const store = parsed.data.data.store;
    if (!store) throw storeNotFound(storeId);
    return {
      products: store.products.productListItems.map((item) => mapProduct(item.product, storeId, observedAt)),
      total: store.products.total ?? null,
      observedAt,
    };
  }

  /**
   * A GraphQL call for the checkout adapter (src/checkout/http.ts). Its variables hold the user's
   * name, phone and address, so they are never logged, nor is S-kaupat's answer to a rejected query.
   * With rawErrors, GraphQL errors come back in the body (errors[].extensions.errorType) instead of
   * being thrown, so the adapter can map S-kaupat's order errors.
   */
  async graphql(
    operationName: string,
    query: string,
    variables: Record<string, unknown>,
    options: { accessToken?: string | null; orderToken?: string | null; rawErrors?: boolean } = {},
  ): Promise<GraphQLBody> {
    const headers: Record<string, string> = {};
    if (options.orderToken) headers["x-order-access-token"] = options.orderToken;
    return (await this.post(operationName, query, variables, options.accessToken ?? undefined, {
      headers,
      rawErrors: options.rawErrors,
      private: true,
    })) as GraphQLBody;
  }

  /** POST with this client's own query text. The access token, when given, is never logged. */
  private async post(
    operationName: string,
    query: string,
    variables: Record<string, unknown>,
    accessToken?: string,
    options: { headers?: Record<string, string>; rawErrors?: boolean; private?: boolean } = {},
  ): Promise<unknown> {
    log.debug("GraphQL request", {
      operationName,
      ...(options.private ? {} : { variables }),
      authenticated: Boolean(accessToken),
    });
    const headers: Record<string, string> = {
      Accept: "application/json",
      "Content-Type": "application/json",
      Origin: this.origin,
      Referer: `${this.origin}/`,
      ...options.headers,
    };
    // The site sends the raw JWT, with no "Bearer" prefix.
    if (accessToken) headers.authorization = accessToken;
    return this.send(
      operationName,
      new URL(this.apiUrl),
      { method: "POST", headers, body: JSON.stringify({ operationName, query, variables }) },
      options,
    );
  }

  private async send(
    operationName: string,
    url: URL,
    init: RequestInit,
    options: { rawErrors?: boolean; private?: boolean } = {},
  ): Promise<unknown> {
    const response = await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(this.timeoutMs) });
    const authenticated = Boolean((init.headers as Record<string, string> | undefined)?.authorization);

    if (authenticated && response.status === 401) {
      throw new SKaupatError("session_expired", "S-kaupat answered HTTP 401 to an authenticated call.");
    }
    if (response.status === 403 || response.status === 429) {
      throw new SKaupatError("blocked", `S-kaupat refused the request (HTTP ${response.status}).`);
    }
    if (!response.ok) {
      // A rejected query (HTTP 400) means S-kaupat changed its API; the body names the field.
      if (response.status === 400) {
        // A private call's rejection may echo the user's details back; log only the field names it complains about.
        const body = await safeText(response);
        log.warn("S-kaupat rejected a query", { operationName, body: options.private ? redactValues(body) : body });
      }
      throw new SKaupatError("upstream_error", `S-kaupat API returned HTTP ${response.status}.`, { httpStatus: response.status });
    }

    const body: unknown = await response.json();
    if (options.rawErrors) return body;
    const errors = GraphQLErrorsSchema.safeParse(body);
    if (errors.success && errors.data.errors.length > 0) {
      const first = errors.data.errors[0];
      if (authenticated && errors.data.errors.some((e) => AUTH_ERROR_CODES.includes(e.extensions?.code ?? ""))) {
        throw new SKaupatError("session_expired", `S-kaupat did not accept the login for ${operationName}.`);
      }
      // Partial data with errors is still usable (e.g. one product of many missing); only fail
      // when there is no data at all.
      if (!(body as { data?: unknown }).data) {
        const productError = errors.data.errors.find(isProductUnavailableError);
        if (productError) {
          throw new SKaupatError("product_unavailable", productError.message ?? "Product is not available.");
        }
        throw new SKaupatError("upstream_error", first?.message ?? "S-kaupat returned a GraphQL error.");
      }
    }
    return body;
  }
}

function mapProduct(p: z.infer<typeof ApiProductSchema>, storeId: string, observedAt: string): Product {
  const pricing = p.pricing;
  const unit = p.priceUnit?.toUpperCase() ?? null;
  const priceBasis = unit === "KPL" ? "per_item" : unit === "KG" ? "per_weight" : "unknown";
  const imageTemplate = p.productDetails?.productImages?.mainImage?.urlTemplate;
  // hierarchyPath is ordered leaf first.
  const leaf = p.hierarchyPath?.[0];
  return {
    id: p.ean,
    storeId,
    name: p.name,
    brand: p.brandName ?? null,
    price: pricing?.currentPrice ?? p.price ?? null,
    regularPrice: pricing?.regularPrice ?? null,
    campaignPrice: pricing?.campaignPrice ?? null,
    campaignValidUntil: pricing?.campaignPriceValidUntil ?? null,
    lowest30DayPrice: pricing?.lowest30DayPrice ?? null,
    depositPrice: pricing?.depositPrice || null,
    priceBasis,
    approximatePrice: pricing?.isApproximatePrice ?? p.approxPrice ?? null,
    comparisonPrice: pricing?.comparisonPrice ?? null,
    comparisonUnit: pricing?.comparisonUnit ?? null,
    packSize: null,
    quantityUnit: p.basicQuantityUnit?.toUpperCase() ?? unit,
    quantityMultiplier: p.quantityMultiplier ?? 1,
    // availability is null for ordinary in-stock products; what a label means is not mapped yet.
    availability: "unknown",
    category: leaf?.name ?? null,
    categorySlug: leaf?.slug ?? null,
    labels: p.packagingLabels ?? [],
    ageLimited: p.isAgeLimitedByAlcohol ?? null,
    frozen: p.frozen ?? null,
    shelfLocation: p.location ? { aisle: p.location.aisle ?? null, shelf: p.location.shelf ?? null } : null,
    imageUrl: imageTemplate
      ? imageTemplate.replace("{MODIFIERS}", "w_300,h_300").replace("{EXTENSION}", "jpg")
      : null,
    observedAt,
  };
}

/**
 * GraphQL's validation messages repeat the rejected value ("got invalid value {...}; Field \"x\" ...").
 * Keep the wording and field names, drop the values.
 */
export function redactValues(text: string): string {
  return text
    .replace(/got invalid value .*?; /g, "got invalid value …; ")
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "…@…")
    .replace(/\+?\d[\d\s-]{6,}\d/g, "…");
}

export interface GraphQLBody {
  data?: Record<string, unknown> | null;
  errors?: { message?: string; path?: unknown[]; extensions?: Record<string, unknown> }[];
}

async function safeText(response: Response): Promise<string> {
  try {
    // Validation errors name the field S-kaupat rejected; keep enough to see all of them.
    return (await response.text()).slice(0, 2000);
  } catch {
    return "";
  }
}

const ApiStoreSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    brand: z.string().nullish(),
    domains: z.array(z.string()).nullish(),
    location: z
      .object({
        address: z
          .object({
            street: z.object({ default: z.string().nullish() }).passthrough().nullish(),
            postcode: z.string().nullish(),
            postcodeName: z.object({ default: z.string().nullish() }).passthrough().nullish(),
          })
          .passthrough()
          .nullish(),
        // S-kaupat sends coordinates as strings, e.g. "61.492234".
        coordinates: z.object({ lat: z.coerce.number(), lon: z.coerce.number() }).passthrough().nullish(),
      })
      .passthrough()
      .nullish(),
  })
  .passthrough();

const StoreSearchResponseSchema = z.object({
  data: z.object({
    searchStores: z.object({
      totalCount: z.number().nullish(),
      cursor: z.string().nullish(),
      stores: z.array(ApiStoreSchema),
    }),
  }),
});

const ApiStoreDetailSchema = ApiStoreSchema
  .extend({
    weeklyOpeningHours: z
      .array(
        z.object({
          openingTimes: z.array(
            z.object({
              date: z.string(),
              day: z.string(),
              mode: z.string().nullish(),
              ranges: z.array(z.object({ open: z.string(), close: z.string() })).nullish(),
            }),
          ),
        }),
      )
      .nullish(),
  })
  .passthrough();

function mapStore(s: z.infer<typeof ApiStoreSchema>): Store {
  const address = s.location?.address;
  const coords = s.location?.coordinates;
  const chain = chainCode(s.brand);
  return {
    id: s.id,
    name: s.name,
    chain,
    chainName: chainName(chain),
    street: address?.street?.default ?? null,
    postalCode: address?.postcode ?? null,
    city: address?.postcodeName?.default ?? null,
    coordinates:
      coords && Number.isFinite(coords.lat) && Number.isFinite(coords.lon) ? { lat: coords.lat, lon: coords.lon } : null,
    // domains is ["S_KAUPAT"] for some stores and [] for others; most likely online ordering (unconfirmed).
    onlineOrdering: s.domains ? s.domains.includes("S_KAUPAT") : null,
  };
}

const ListableProductsResponseSchema = z.object({
  data: z.object({
    store: z
      .object({
        products: z.object({
          items: z.array(
            ApiProductSchema.extend({ store: z.object({ sokId: z.string().nullish() }).passthrough().nullish() }),
          ),
        }),
      })
      .nullable(),
  }),
});

const CheckBasketResponseSchema = z.object({
  data: z.object({
    validateCart: z.object({
      cartValidationItems: z.array(
        z
          .object({
            ean: z.string(),
            labels: z.array(z.object({ labelText: z.string().nullish() }).passthrough()).nullish(),
            validationError: z
              .object({ __typename: z.string(), labelText: z.string().nullish() })
              .passthrough()
              .nullish(),
          })
          .passthrough(),
      ),
    }),
  }),
});

const ApiListItemSchema = z
  .object({
    id: z.string(),
    ean: z.string(),
    name: z.string().nullish(),
    quantity: z.number().nullish(),
    isReplaceable: z.boolean().nullish(),
    // A product S-kaupat can't fully describe must not hide the row itself.
    product: ApiProductSchema.nullish().catch(null),
  })
  .passthrough();

const ApiListSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    createdAt: z.string().nullish(),
    // Items are a union; members other than ShoppingListItem come back as {} and are skipped.
    items: z.array(z.union([ApiListItemSchema, z.object({}).passthrough()])).nullish(),
  })
  .passthrough();

function mapList(l: z.infer<typeof ApiListSchema>, storeId: string): ShoppingList {
  const observedAt = new Date().toISOString();
  const items: ShoppingListItem[] = [];
  for (const raw of l.items ?? []) {
    const item = ApiListItemSchema.safeParse(raw);
    if (!item.success) continue;
    const i = item.data;
    items.push({
      itemId: i.id,
      productId: i.ean,
      name: i.name ?? i.product?.name ?? i.ean,
      quantity: i.quantity ?? 1,
      allowSubstitutes: i.isReplaceable ?? false,
      product: i.product ? mapProduct(i.product, storeId, observedAt) : null,
    });
  }
  return { id: l.id, name: l.name, createdAt: l.createdAt ?? null, storeId, items };
}

const ApiProductDetailSchema = ApiProductSchema.extend({
  description: z.string().nullish(),
  ingredientStatement: z.string().nullish(),
  supplierName: z.string().nullish(),
  countryName: z.object({ fi: z.string().nullish() }).passthrough().nullish(),
  nutrients: z
    .array(
      z
        .object({ name: z.string(), value: z.string().nullish(), ri: z.string().nullish(), kcal: z.number().nullish() })
        .passthrough(),
    )
    .nullish(),
  allergens: z
    .array(
      z
        .object({
          allergenTypeCode: z.string(),
          allergenTypeText: z.string().nullish(),
          levelOfContainmentCode: z.string().nullish(),
        })
        .passthrough(),
    )
    .nullish(),
  measurement: z.object({ netWeight: z.number().nullish() }).passthrough().nullish(),
});

const ProductDetailResponseSchema = z.object({ data: z.object({ product: ApiProductDetailSchema.nullable() }) });

interface ApiCategory {
  id: string;
  name: string;
  slug: string;
  children?: ApiCategory[] | null;
}

const ApiCategorySchema: z.ZodType<ApiCategory> = z.lazy(() =>
  z.object({ id: z.string(), name: z.string(), slug: z.string(), children: z.array(ApiCategorySchema).nullish() }),
);

const NavigationResponseSchema = z.object({
  data: z.object({ store: z.object({ navigation: z.array(ApiCategorySchema).nullish() }).passthrough().nullable() }),
});

function mapCategory(c: ApiCategory): Category {
  return { id: c.id, name: c.name, slug: c.slug, children: (c.children ?? []).map(mapCategory) };
}

/** GS1 levelOfContainment codes; only CONTAINS has been seen live. */
const ALLERGEN_LEVELS: Record<string, AllergenLevel> = {
  CONTAINS: "contains",
  MAY_CONTAIN: "may_contain",
  FREE_FROM: "free_from",
};

function mapProductDetails(p: z.infer<typeof ApiProductDetailSchema>, storeId: string, observedAt: string): ProductDetails {
  return {
    ...mapProduct(p, storeId, observedAt),
    description: p.description ?? null,
    ingredients: p.ingredientStatement ?? null,
    allergens: (p.allergens ?? []).map(
      (a): Allergen => ({
        code: a.allergenTypeCode,
        name: a.allergenTypeText ?? null,
        level: ALLERGEN_LEVELS[a.levelOfContainmentCode?.toUpperCase() ?? ""] ?? "unknown",
      }),
    ),
    nutrients: (p.nutrients ?? []).map((n) => ({
      name: n.name,
      value: n.value ?? null,
      referenceIntake: n.ri ?? null,
      kcal: n.kcal ?? null,
    })),
    countryOfOrigin: p.countryName?.fi ?? null,
    supplier: p.supplierName ?? null,
    netWeightKg: p.measurement?.netWeight ?? null,
  };
}

const NumberOrString = z.union([z.number(), z.string()]);

const ApiSlotSchema = z
  .object({
    slotId: z.string(),
    areaId: z.string().nullish(),
    isClosed: z.boolean().nullish(),
    availability: z.string().nullish(),
    startDateTime: z.string().nullish(),
    endDateTime: z.string().nullish(),
    closingTimestamp: NumberOrString.nullish(),
    price: NumberOrString.nullish(),
    isFastTrack: z.boolean().nullish(),
  })
  .passthrough();

const ApiDeliveryAreaSchema = z
  .object({
    areaId: z.string(),
    name: z.string().nullish(),
    storeId: z.string().nullish(),
    price: NumberOrString.nullish(),
    description: z.string().nullish(),
    deliveryMethod: z.string().nullish(),
    isFastTrack: z.boolean().nullish(),
    // A string such as "ALLOWED" live (2026-10-08), not the boolean its name suggests.
    alcoholSellingAllowed: z.union([z.boolean(), z.string()]).nullish(),
    store: z.object({ id: z.string().nullish(), name: z.string().nullish() }).passthrough().nullish(),
    address: z
      .object({ street: z.string().nullish(), postalCode: z.string().nullish(), city: z.string().nullish() })
      .passthrough()
      .nullish(),
    nextDeliverySlot: ApiSlotSchema.nullish(),
    deliverySlots: z
      .array(z.object({ date: z.string().nullish(), deliveryTimes: z.array(ApiSlotSchema).nullish() }).passthrough())
      .nullish(),
  })
  .passthrough();

const PickupAreasResponseSchema = z.object({
  data: z.record(
    z.string(),
    z
      .object({
        areas: z
          .array(z.object({ areaId: z.string(), store: z.object({ id: z.string().nullish() }).passthrough().nullish() }).passthrough())
          .nullish(),
      })
      .nullish(),
  ),
});

const DeliveryAreasResponseSchema = z.object({ data: z.record(z.string(), ApiDeliveryAreaSchema.nullable()) });

const DeliveryCalendarResponseSchema = z.object({ data: z.object({ deliveryArea: ApiDeliveryAreaSchema.nullable() }) });

/** A slot without a start time can't be shown or chosen, so it is left out. */
function mapSlot(t: z.infer<typeof ApiSlotSchema>, areaId: string, now: Date): DeliverySlot | null {
  const start = isoTime(t.startDateTime);
  if (!start) return null;
  const closesAt = isoTime(t.closingTimestamp);
  return {
    slotId: t.slotId,
    areaId: t.areaId ?? areaId,
    date: slotDate(start),
    start,
    end: isoTime(t.endDateTime),
    price: euros(t.price),
    status: slotStatus(t.isClosed, t.availability, closesAt, now),
    closesAt,
    express: t.isFastTrack === true,
  };
}

function mapDeliveryArea(a: z.infer<typeof ApiDeliveryAreaSchema>, now: Date): DeliveryArea {
  const address = a.address ? { street: trimmed(a.address.street), postalCode: trimmed(a.address.postalCode), city: trimmed(a.address.city) } : null;
  return {
    areaId: a.areaId,
    name: a.name ?? null,
    method: deliveryMethod(a.deliveryMethod, a.isFastTrack),
    ...(a.isFastTrack ? { handover: rawHandover(a.deliveryMethod) } : {}),
    storeId: a.storeId ?? a.store?.id ?? null,
    storeName: a.store?.name ?? null,
    price: euros(a.price),
    description: a.description?.trim() || null,
    address: address && (address.street || address.postalCode || address.city) ? address : null,
    alcoholAllowed: alcoholAllowed(a.alcoholSellingAllowed),
    nextSlot: a.nextDeliverySlot ? mapSlot(a.nextDeliverySlot, a.areaId, now) : null,
  };
}

function alcoholAllowed(raw: boolean | string | null | undefined): boolean | null {
  if (typeof raw === "boolean") return raw;
  const value = raw?.toUpperCase() ?? "";
  if (/NOT|DIS|DENIED|FORBIDDEN/.test(value)) return false;
  if (/ALLOWED|YES|TRUE/.test(value)) return true;
  return null;
}

/** S-kaupat's texts sometimes carry stray spaces (" Insinöörinkatu 2" live). */
function trimmed(text: string | null | undefined): string | null {
  return text?.trim() || null;
}

type CoordinateSlot = z.infer<typeof CoordinateSlotSchema>;

/** Slots of the coordinate and postal-code queries: only bookable times are listed there. */
function coordinateSlots(list: CoordinateSlot[] | null | undefined, areaId: string, now: Date, express: boolean): DeliverySlot[] {
  return (list ?? [])
    .flatMap((t) => {
      const slot = mapSlot(
        {
          slotId: t.id,
          areaId,
          startDateTime: t.deliveryTimeStart,
          endDateTime: t.deliveryTimeEnd,
          closingTimestamp: t.closingTime,
          price: t.price,
          availability: "AVAILABLE",
          isClosed: false,
          isFastTrack: express,
        },
        areaId,
        now,
      );
      return slot ? [slot] : [];
    })
    // Same start: the cheaper first (home delivery mixes 2- and 4-hour windows from the same hour).
    .sort((a, b) => a.start.localeCompare(b.start) || (a.price ?? Infinity) - (b.price ?? Infinity));
}

function availableStatus(raw: string | null | undefined): boolean | null {
  const status = raw?.toUpperCase() ?? "";
  if (status === "AVAILABLE" || status === "OPEN") return true;
  if (/UNAVAILABLE|NOT_AVAILABLE|NONE|CLOSED|PAUSED/.test(status)) return false;
  return null;
}

function asList<T>(value: T | T[] | null | undefined): T[] {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function optionMethod(type: string | null | undefined): DeliveryMethodAvailability["method"] {
  const t = type?.toUpperCase() ?? "";
  if (t.startsWith("PICKUP")) return "pickup";
  if (t.startsWith("HOME_DELIVERY")) return "home_delivery";
  if (t.startsWith("FAST_TRACK")) return "express";
  return "unknown";
}

const AddressSearchResponseSchema = z.object({
  data: z.object({
    addressAutosuggest: z
      .array(
        z
          .object({
            id: z.union([z.string(), z.number()]),
            title: z.string().nullish(),
            streetAddress: z.string().nullish(),
            postalCode: z.string().nullish(),
            city: z.string().nullish(),
            latitude: z.coerce.number().nullish(),
            longitude: z.coerce.number().nullish(),
            resultType: z.string().nullish(),
          })
          .passthrough(),
      )
      .nullish(),
  }),
});

const CoordinateSlotSchema = z
  .object({
    id: z.string(),
    price: NumberOrString.nullish(),
    closingTime: NumberOrString.nullish(),
    deliveryTimeStart: z.string().nullish(),
    deliveryTimeEnd: z.string().nullish(),
    isAlcoholSellingAllowed: z.boolean().nullish(),
  })
  .passthrough();

const ExpressStoreSchema = z
  .object({
    deliveryAreaId: z.string().nullish(),
    status: z.string().nullish(),
    shortSummary: z.string().nullish(),
    longSummary: z.string().nullish(),
    deliveryFee: z.object({ formatted: z.string().nullish() }).passthrough().nullish(),
    store: z.object({ id: z.string().nullish(), name: z.string().nullish() }).passthrough().nullish(),
  })
  .passthrough();

const HomeDeliveryResponseSchema = z.object({
  data: z.object({
    homeDeliverySlotsForPostalCode: z
      .object({
        homeDeliverySlotsInStores: z
          .array(
            z
              .object({
                groupInfo: z
                  .object({
                    storeId: z.string().nullish(),
                    storeName: z.string().nullish(),
                    isForContractCustomers: z.boolean().nullish(),
                    deliveryAreaIds: z.array(z.string()).nullish(),
                  })
                  .passthrough()
                  .nullish(),
                slots: z.array(CoordinateSlotSchema).nullish(),
                fastTrackSlots: z.array(CoordinateSlotSchema).nullish(),
              })
              .passthrough(),
          )
          .nullish(),
      })
      .passthrough()
      .nullish(),
  }),
});

const OptionAvailabilitySchema = z.object({ status: z.string().nullish(), summary: z.string().nullish() }).passthrough().nullish();

const DeliveryMethodsResponseSchema = z.object({
  data: z.object({
    lookupLocationDeliveryAvailability: z
      .object({
        deliveryOptions: z
          .array(
            z
              .object({
                deliveryOptionType: z.string().nullish(),
                name: z.string().nullish(),
                deliveryMethods: z
                  .array(z.object({ id: z.string().nullish(), deliveryType: z.string().nullish() }).passthrough())
                  .nullish(),
                slotsDeliveryOptionAvailability: OptionAvailabilitySchema,
                storeDeliveryOptionAvailability: OptionAvailabilitySchema,
              })
              .passthrough(),
          )
          .nullish(),
        storeDeliveryAvailabilities: z
          .object({
            oneHour: z.union([ExpressStoreSchema, z.array(ExpressStoreSchema)]).nullish(),
            robot: z.union([ExpressStoreSchema, z.array(ExpressStoreSchema)]).nullish(),
          })
          .passthrough()
          .nullish(),
      })
      .passthrough()
      .nullish(),
  }),
});

const NearbyPickupResponseSchema = z.object({
  data: z.object({
    pickupSlotsForCoordinates: z
      .object({
        slotsInPickupPoints: z
          .array(
            z
              .object({
                distance: z.coerce.number().nullish(),
                store: z.object({ id: z.string().nullish(), name: z.string().nullish() }).passthrough().nullish(),
                pickupPoint: z
                  .object({
                    id: z.string().nullish(),
                    name: z.string().nullish(),
                    description: z.string().nullish(),
                    address: z
                      .object({ street: z.string().nullish(), city: z.string().nullish(), postalCode: z.string().nullish() })
                      .passthrough()
                      .nullish(),
                  })
                  .passthrough()
                  .nullish(),
                slots: z.array(CoordinateSlotSchema).nullish(),
                fastTrackSlots: z.array(CoordinateSlotSchema).nullish(),
              })
              .passthrough(),
          )
          .nullish(),
      })
      .passthrough()
      .nullish(),
  }),
});
