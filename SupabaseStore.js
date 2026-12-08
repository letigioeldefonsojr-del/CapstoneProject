// supabase-store — Client for the store-api function (products, stock, sales).

import { auth } from "./firebase-config.js";
import { SUPABASE_URL, SUPABASE_KEY } from "./SupabaseConfig.js";
import { branchParam } from "./Branch.js?v=20261208a";

const money = (n) => (n === null || n === undefined || Number.isNaN(Number(n)) ? null : `₱${Number(n).toFixed(2)}`);

export class StoreError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

// Calls that read or change one branch's stock. For an admin they carry the branch chosen in the sidebar;
// for an employee the server uses the branch an admin assigned (any other branch is refused).
const BRANCH_ACTIONS = new Set(["apply_sale", "restock", "scan_stock", "list_products", "stock_summary", "search",
  "lookup_barcode", "get_products", "patch_products", "record_sale", "log_movement", "list_sales", "list_movements", "set_stock"]);

async function call(action, payload = {}) {
  if (BRANCH_ACTIONS.has(action) && payload.branch === undefined) {
    const b = branchParam();
    if (b) payload = { ...payload, branch: b };
  }
  const user = auth.currentUser;
  if (!user) throw new StoreError("not_signed_in", "You are signed out. Please sign in again.");
  const token = await user.getIdToken();
  let res;
  try {
    res = await fetch(`${SUPABASE_URL}/functions/v1/store-api`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: SUPABASE_KEY,
        "x-firebase-token": token
      },
      body: JSON.stringify({ action, ...payload })
    });
  } catch (error) {
    throw new StoreError("network", "Couldn't reach the product database. Check the connection.");
  }
  let data = null;
  try { data = await res.json(); } catch { /* not json */ }
  if (!res.ok || !data || data.error) {
    throw new StoreError(data?.error || `http_${res.status}`, data?.error || `The product database returned ${res.status}.`);
  }
  return data;
}

// A Supabase row -> the product shape the Cashier works with.
export function rowToProduct(row) {
  const variantPrices = row.variant_prices || {};
  const flavors = Array.isArray(row.flavors) ? row.flavors.map((v) => {
    if (!v || typeof v !== "object") return v;
    const name = v.name || v.flavor || v.label;
    const ws = variantPrices[name];
    return { ...v, price: money(v.price), wholesalePrice: ws === undefined || ws === null ? null : money(ws) };
  }) : [];
  const hasVariants = flavors.length > 0;
  return {
    ...(row.extra || {}),
    id: row.id,
    name: row.name,
    category: row.category,
    price: hasVariants ? null : money(row.price),
    wholesalePrice: hasVariants ? null : money(row.wholesale_price),
    stockCount: row.stock_count,
    stockTotal: row.stock_total ?? undefined, // all branches together (stockCount is this branch only)
    branchId: row.branch || undefined,
    available: row.available,
    barcode: row.barcode || null,
    barcodes: row.barcodes || [],
    flavors,
    createdAt: row.created_at ? { seconds: Math.floor(Date.parse(row.created_at) / 1000), nanoseconds: 0 } : undefined
  };
}

export async function searchProducts(term, limit = 40) {
  const data = await call("search", { term, limit });
  return data.products.map(rowToProduct);
}

export async function lookupBarcode(code) {
  const data = await call("lookup_barcode", { code });
  return data.products.map(rowToProduct);
}

export async function getProductsByIds(ids) {
  if (!ids.length) return [];
  const data = await call("get_products", { ids });
  return data.products.map(rowToProduct);
}

// lines: [{ productId, variantName|null, qty }]
const toItems = (lines) => lines.map((l) => ({ id: l.productId, variant: l.variantName ?? null, qty: l.saleUnit ? l.qty * Math.max(1, Math.floor(Number(l.saleUnit.pieces) || 1)) : l.qty }));

export async function applySale(lines, ref) {
  const data = await call("apply_sale", { items: toItems(lines), ref: ref || null });
  return data.updated;
}

// The stock goes back to `branch` (a refund returns it to the branch the sale was made at).
export async function restock(lines, branch) {
  const data = await call("restock", { items: toItems(lines), ...(branch ? { branch } : {}) });
  return data.updated;
}

export async function restockOrder(userId, ref) {
  return await call("restock_order", { userId, ref });
}

// Admin: does this online order match the prices the server worked out when its stock was taken?
// -> { status: "verified" | "mismatch" | "no_stock_record" | "legacy", expected, claimed, problems }
export async function verifyOrder(order) {
  return await call("verify_order", {
    userId: order.userId, orderId: order.id,
    itemsSubtotal: order.itemsSubtotal, deliveryFee: order.deliveryFee, total: order.total,
    fulfillmentType: order.fulfillmentType || "delivery",
    ...(order.deliveryLat != null ? { deliveryLat: order.deliveryLat, deliveryLng: order.deliveryLng } : {})
  });
}

export async function restockUndelivered(userId, ref) {
  return await call("restock_undelivered", { userId, ref });
}

// One-time copy of old Firebase history (admin only). Returns { copied: {sales, refunds, movements, daily} }.
export async function importHistory(payload) {
  return await call("import_history", payload);
}

export async function linkBarcode(productId, barcode, variantName) {
  await call("link_barcode", { id: productId, barcode, variant: variantName || null });
}

function toWire(value) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(toWire);
  if (typeof value === "object") {
    const method = value._methodName;
    if (method === "deleteField") return "__delete__";
    if (method === "serverTimestamp") return "__now__";
    if (typeof value.toMillis === "function" && typeof value.seconds === "number") {
      return { seconds: value.seconds, nanoseconds: value.nanoseconds || 0 };
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = toWire(v);
    return out;
  }
  return value;
}

const LIST_PAGE = 1000;

export async function listAllProducts(onFirstPage) {
  const [first, total] = await Promise.all([
    call("list_products", { offset: 0, limit: LIST_PAGE }),
    call("stock_summary").then((d) => Number(d.total) || 0).catch(() => 0)
  ]);
  const firstRows = first.products.map(rowToProduct);
  if (typeof onFirstPage === "function") onFirstPage(firstRows, !!first.done);
  if (first.done) return firstRows;

  const pages = [firstRows];
  if (total > LIST_PAGE) {
    const offsets = [];
    for (let o = LIST_PAGE; o < total; o += LIST_PAGE) offsets.push(o);
    const rest = await Promise.all(offsets.map((offset) => call("list_products", { offset, limit: LIST_PAGE })));
    rest.forEach((d) => pages.push(d.products.map(rowToProduct)));
    // If the count was stale and more rows exist, keep going one page at a time.
    let last = rest[rest.length - 1];
    let offset = offsets[offsets.length - 1] + LIST_PAGE;
    while (last && !last.done && offset < 100000) {
      last = await call("list_products", { offset, limit: LIST_PAGE });
      pages.push(last.products.map(rowToProduct));
      offset += LIST_PAGE;
    }
  } else {
    // Total unknown: fall back to one page at a time.
    for (let offset = LIST_PAGE; offset < 100000; offset += LIST_PAGE) {
      const d = await call("list_products", { offset, limit: LIST_PAGE });
      pages.push(d.products.map(rowToProduct));
      if (d.done) break;
    }
  }
  return pages.flat();
}

const LIST_DB = "almares_inventory_list";
function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(LIST_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore("kv");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
export async function readCachedList() {
  try {
    const db = await idb();
    return await new Promise((resolve) => {
      const r = db.transaction("kv").objectStore("kv").get("list");
      // A saved list belongs to one branch: never show another branch's stock numbers.
      r.onsuccess = () => resolve(r.result && (r.result.branch || "") === (branchParam() || "") ? r.result : null);
      r.onerror = () => resolve(null);
    });
  } catch { return null; }
}
export async function writeCachedList(products) {
  try {
    const db = await idb();
    db.transaction("kv", "readwrite").objectStore("kv").put({ at: Date.now(), uid: auth.currentUser?.uid || null, branch: branchParam() || "", products }, "list");
  } catch { /* ignore */ }
}

// items: [{ id, fields, create? }]. Returns the saved products.
export async function patchProducts(items) {
  const saved = [];
  for (let i = 0; i < items.length; i += 400) {
    const chunk = items.slice(i, i + 400).map((it) => ({ id: it.id, create: !!it.create, fields: toWire(it.fields) }));
    const data = await call("patch_products", { items: chunk });
    saved.push(...data.products.map(rowToProduct));
  }
  return saved;
}

export async function deleteProducts(ids) {
  for (let i = 0; i < ids.length; i += 500) {
    await call("delete_products", { ids: ids.slice(i, i + 500) });
  }
}

export async function scanStock(id, barcode, mode, value) {
  const data = await call("scan_stock", { id, barcode, mode, value });
  return data.result;
}

// Total product count + products that may need a stock alert (lowest first).
export async function stockSummary() {
  const data = await call("stock_summary");
  return { total: data.total, products: data.products.map(rowToProduct) };
}

function stamp(iso) {
  const ms = Date.parse(iso);
  return { seconds: Math.floor(ms / 1000), nanoseconds: 0, toMillis: () => ms, toDate: () => new Date(ms) };
}
const num = (v) => (v === null || v === undefined ? null : Number(v));

export function saleFromRow(r) {
  return { ...(r.data || {}), id: r.id, branch: r.branch_id || (r.data || {}).branch || null, createdAt: stamp(r.created_at) };
}
export function movementFromRow(r) {
  return {
    id: r.id, productId: r.product_id, productName: r.product_name, variantName: r.variant_name || null,
    type: r.type, previousStock: r.previous_stock, newStock: r.new_stock, unitPrice: num(r.unit_price),
    posSaleId: r.pos_sale_id || null, posRefundId: r.pos_refund_id || null, branchId: r.branch_id || null,
    performedByEmail: r.performed_by_email, performedByRole: r.performed_by_role,
    createdAt: stamp(r.created_at)
  };
}

// Units sold per product from stock log lines ({productId, previousStock, newStock}).
export function unitsFromMovements(movements) {
  const units = {};
  (movements || []).forEach((m) => {
    const sold = (m.previousStock ?? 0) - (m.newStock ?? 0);
    if (m.productId && sold > 0) units[m.productId] = (units[m.productId] || 0) + sold;
  });
  return units;
}

// Saves a sale with its stock log lines and today's tally. Repeating the same id changes nothing.
export async function recordSale({ id, sale, movements, day }) {
  const lines = movements.map((m) => ({
    productId: m.productId, productName: m.productName, variantName: m.variantName ?? null,
    previousStock: m.previousStock, newStock: m.newStock, unitPrice: m.unitPrice ?? null
  }));
  await call("record_sale", { id, sale, movements: lines, day, units: unitsFromMovements(movements) });
}

export async function getSale(id) {
  const data = await call("get_sale", { id });
  return data.sale ? saleFromRow(data.sale) : null;
}

// Every sale between two dates, newest first.
export async function listSales(from, to, opts = {}) {
  const all = [];
  for (let offset = 0; offset < 200000; offset += 1000) {
    const data = await call("list_sales", {
      from: from ? from.toISOString() : null, to: to ? to.toISOString() : null, offset, limit: 1000,
      ...(opts.allBranches ? { allBranches: true } : {})
    });
    all.push(...data.sales.map(saleFromRow));
    if (data.done) break;
  }
  return all;
}

// refund: { total, reason, ... } as stored with the refund. Returns when saved.
export async function recordRefund({ saleId, expected, update, refund, refundId, movements }) {
  const lines = (movements || []).map((m) => ({
    productId: m.productId, productName: m.productName, variantName: m.variantName ?? null,
    previousStock: m.previousStock, newStock: m.newStock, unitPrice: m.unitPrice ?? null
  }));
  await call("record_refund", { saleId, expected: expected ?? null, update, refund, refundId, movements: lines });
}

// One stock log line from the Inventory page (manual edit, count, scanner sale).
export async function logMovement(m) {
  const body = { movement: m };
  if (m.type === "sale") {
    body.units = unitsFromMovements([m]);
    const d = new Date();
    body.day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }
  await call("log_movement", body);
}

// Stock log lines, newest first. opts: { type, from, to, limit }
export async function listMovements(opts = {}) {
  const out = [];
  const cap = opts.limit || 200000;
  for (let offset = 0; offset < cap; offset += 1000) {
    const data = await call("list_movements", {
      type: opts.type || null, from: opts.from ? opts.from.toISOString() : null,
      to: opts.to ? opts.to.toISOString() : null, offset, limit: Math.min(1000, cap - offset),
      ...(opts.allBranches ? { allBranches: true } : {})
    });
    out.push(...data.movements.map(movementFromRow));
    if (data.done) break;
  }
  return out;
}

// Daily tallies from a day on: [{ date, units }]
export async function listDaily(fromDay) {
  const data = await call("list_daily", { fromDay });
  return data.days.map((d) => ({ date: d.day, units: d.units || {} }));
}

// Staff notifications, newest first, shaped like the old Firebase ones ({id, message, orderId, createdAt}).
export async function listNotifications(limit = 100) {
  const data = await call("list_notifications", { limit });
  return data.notifications.map((n) => ({ ...(n.data || {}), id: n.id, message: n.message, createdAt: stamp(n.created_at) }));
}

// ---- Branches and the audit trail ----
export async function listBranches() {
  return await call("list_branches");           // { branches, role, assigned, branch, locked }
}
export async function listStockByBranch(productId) {
  return await call("list_stock_by_branch", { id: productId });  // { product, rows:[{variant,branch_id,qty}] }
}
export async function setStock(productId, variant, value, reason, branch) {
  return (await call("set_stock", { id: productId, variant: variant || "", value, reason: reason || null, ...(branch ? { branch } : {}) })).result;
}
export async function transferStock({ id, variant, from, to, qty, note }) {
  return (await call("transfer_stock", { id, variant: variant || "", from, to, qty, note: note || null })).result;
}
export async function branchOverview() {
  return await call("branch_overview");         // { branches:[...], mismatches:[...], mismatchCount }
}
export async function setStaffBranch(uid, branch, name) {
  await call("set_staff_branch", { uid, branch: branch || null, name: name || null });
}
// Audit entries, newest first. filters: { entity, actorUid, branch, q, from, to, offset, limit }
export async function listAudit(filters = {}) {
  const data = await call("list_audit", {
    ...filters, from: filters.from ? filters.from.toISOString() : null, to: filters.to ? filters.to.toISOString() : null
  });
  return { entries: data.entries, done: data.done };
}

// A new product id (same style as before: 20 random letters and digits).
export function newProductId() {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  return Array.from(bytes, (b) => chars[b % chars.length]).join("");
}
