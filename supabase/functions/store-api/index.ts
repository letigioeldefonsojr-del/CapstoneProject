// Almares 328 - Supabase Edge Function "store-api"
// The gatekeeper for every change to products and stock.
//
// 1. Verifies the caller's Firebase login token (signature, issuer, audience, expiry).
// 2. Confirms the person is approved staff (checked once against Firestore, then
//    remembered in the public.staff table).
// 3. Runs the requested action with the service role.
//
// Request:  POST  { "action": "...", ...payload }   Header: Authorization: Bearer <Firebase ID token>
import { createClient } from "npm:@supabase/supabase-js@2";
import { createRemoteJWKSet, jwtVerify } from "npm:jose@5";

const PROJECT_ID = Deno.env.get("FIREBASE_PROJECT_ID") ?? "almares-328-database";
const jwks = createRemoteJWKSet(
  new URL("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"),
);
const admin = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info, x-firebase-token",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

async function verify(idToken: string): Promise<{ uid: string; email: string | null }> {
  const { payload } = await jwtVerify(idToken, jwks, {
    issuer: `https://securetoken.google.com/${PROJECT_ID}`,
    audience: PROJECT_ID,
  });
  if (!payload.sub) throw new Error("no subject");
  return { uid: payload.sub, email: typeof payload.email === "string" ? payload.email : null };
}

// Looks up a Firestore document with the user's OWN token (so Firestore's rules decide).
async function firestoreDoc(path: string, idToken: string) {
  const url = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/${path}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${idToken}` } });
  if (res.status === 200) return await res.json();
  return null;
}

// Reads one Firestore document with the person's OWN token. status: 200 found, 404/403 not theirs,
// 0 = couldn't reach Firestore.
async function fsGet(path: string, idToken: string): Promise<{ status: number; json?: any }> {
  try {
    const url = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/${path}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${idToken}` } });
    return { status: res.status, json: res.status === 200 ? await res.json() : undefined };
  } catch {
    return { status: 0 };
  }
}

// What Firebase says this person is right now: admin, employee, none, or unknown (couldn't ask).
// For employees it also returns the branch an admin assigned to them (employees.branchId) and their name.
type Verdict = { role: "admin" | "employee" | "none" | "unknown"; branch: string | null; name: string | null };
const fsString = (f: any, k: string): string | null => {
  const v = f?.[k]?.stringValue;
  return typeof v === "string" && v.trim() ? v.trim() : null;
};
async function lookupRole(uid: string, idToken: string): Promise<Verdict> {
  const adm = await fsGet(`admins/${uid}`, idToken);
  if (adm.status === 200) {
    const f = adm.json?.fields ?? {};
    return { role: "admin", branch: null, name: fsString(f, "firstName") ?? fsString(f, "name") };
  }
  if (adm.status !== 404 && adm.status !== 403) return { role: "unknown", branch: null, name: null };
  const emp = await fsGet(`employees/${uid}`, idToken);
  if (emp.status === 404 || emp.status === 403) return { role: "none", branch: null, name: null };
  if (emp.status !== 200) return { role: "unknown", branch: null, name: null };
  const f = emp.json?.fields ?? {};
  const approved = f.approved?.booleanValue !== false;
  const driver = f.isDriver?.booleanValue === true;
  const until = f.suspendedUntil?.timestampValue ? Date.parse(f.suspendedUntil.timestampValue) : 0;
  if (!approved || driver || until > Date.now()) return { role: "none", branch: null, name: null };
  return { role: "employee", branch: fsString(f, "branchId"), name: fsString(f, "firstName") ?? fsString(f, "name") };
}

// ---- Order prices, worked out here (the shop never gets to set its own price) ----
// Same rules as the shop and the app: the regular price (less an active discount), and the wholesale price
// for every full set of 6 pieces. The result is saved with the order's stock record, and the admin site checks
// the order against it before an order can be confirmed.
const WHOLESALE_SET = 6;
const PRICE_TOLERANCE = 0.5; // pesos of rounding slack for a whole order
const MAX_PENDING_ORDERS = 3; // unconfirmed orders one customer may have at a time
const DELIVERY_ORIGIN = { lat: 13.81429633377636, lng: 121.06634036922742 }; // the delivering branch (Balete)
const SERVICE_AREA = { minLat: 13.60, maxLat: 13.90, minLng: 120.90, maxLng: 121.20 };

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const moneyOf = (v: unknown): number => {
  if (v === null || v === undefined || v === "") return NaN;
  if (typeof v === "number") return v;
  const n = parseFloat(String(v).replace(/[^\d.\-]/g, ""));
  return Number.isFinite(n) ? n : NaN;
};
const millisOf = (v: any): number | null => {
  if (v == null) return null;
  if (typeof v === "number") return v > 1e12 ? v : v * 1000;
  if (typeof v === "string") { const t = Date.parse(v); return Number.isNaN(t) ? null : t; }
  if (typeof v.seconds === "number") return v.seconds * 1000;
  if (typeof v._seconds === "number") return v._seconds * 1000;
  return null;
};
function discountIsOn(extra: any, now = Date.now()): boolean {
  if (!(Number(extra?.discountPercent) > 0)) return false;
  const start = millisOf(extra?.discountStart), end = millisOf(extra?.discountEnd);
  return !(start != null && start > now) && !(end != null && end < now);
}
// One order line: { total } in pesos, or null when the product has no usable price.
function priceLine(row: any, variantName: string | null, qty: number, now = Date.now()): { unit: number; total: number } | null {
  const variants: any[] = Array.isArray(row.flavors) ? row.flavors.filter((v: any) => v && typeof v === "object") : [];
  const variant = variantName ? variants.find((v) => (v.name || v.flavor || v.label) === variantName) : null;
  if (variantName && !variant) return null;
  if (!variantName && variants.length > 0) return null; // a product with options must be bought with an option
  const base = moneyOf(variant ? variant.price : row.price);
  if (!Number.isFinite(base) || base < 0) return null;
  const unit = discountIsOn(row.extra, now) ? r2(base * (100 - Number(row.extra.discountPercent)) / 100) : base;
  const wsRaw = variant ? moneyOf((row.variant_prices ?? {})[variant.name || variant.flavor || variant.label]) : moneyOf(row.wholesale_price);
  const ws = Number.isFinite(wsRaw) && wsRaw > 0 ? wsRaw : null;
  const groups = ws != null && qty >= WHOLESALE_SET ? Math.floor(qty / WHOLESALE_SET) : 0;
  const wsQty = groups * WHOLESALE_SET;
  return { unit, total: r2(wsQty * (ws ?? 0) + (qty - wsQty) * unit) };
}
function metersBetween(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000, rad = (d: number) => d * Math.PI / 180;
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lng2 - lng1) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
const feeForDistanceKm = (km: number) => (km <= 2 ? 15 : km <= 5 ? 30 : km <= 10 ? 60 : 100);
// Delivery fee from the delivery pin, or null when there is no usable pin (then the store sets the fee).
function deliveryFeeFor(lat: unknown, lng: unknown): { fee: number; km: number } | null {
  const la = Number(lat), lo = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(lo)) return null;
  if (la < SERVICE_AREA.minLat || la > SERVICE_AREA.maxLat || lo < SERVICE_AREA.minLng || lo > SERVICE_AREA.maxLng) return null;
  const km = metersBetween(DELIVERY_ORIGIN.lat, DELIVERY_ORIGIN.lng, la, lo) / 1000;
  return { fee: feeForDistanceKm(km), km };
}
// How many unconfirmed (pending) orders this customer has right now. Asks Firestore with the customer's OWN
// token, so Firestore's rules decide what is visible. null = couldn't ask (then the other limits still apply).
async function pendingOrderCount(uid: string, idToken: string): Promise<number | null> {
  try {
    const res = await fetch(`https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents:runQuery`, {
      method: "POST",
      headers: { Authorization: `Bearer ${idToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ structuredQuery: {
        from: [{ collectionId: "orders" }],
        where: { compositeFilter: { op: "AND", filters: [
          { fieldFilter: { field: { fieldPath: "userId" }, op: "EQUAL", value: { stringValue: uid } } },
          { fieldFilter: { field: { fieldPath: "status" }, op: "EQUAL", value: { stringValue: "pending" } } },
        ] } },
        limit: MAX_PENDING_ORDERS + 2,
      } }),
    });
    if (res.status !== 200) return null;
    const rows = await res.json();
    return Array.isArray(rows) ? rows.filter((r: any) => r?.document).length : null;
  } catch { return null; }
}

let bestSellersCache: { at: number; ids: string[] } | null = null;
const ROLE_RECHECK_MS = 10 * 60 * 1000; // saved roles (and branches) are re-checked against Firebase every 10 minutes

type StaffInfo = { role: "admin" | "employee"; branch: string | null; name: string | null; email: string | null };

async function staffInfo(uid: string, idToken: string, email: string | null): Promise<StaffInfo | null> {
  const { data: row } = await admin.from("staff").select("*").eq("firebase_uid", uid).maybeSingle();
  const checked = row?.checked_at ? Date.parse(row.checked_at) : 0;
  const fromRow = (): StaffInfo => ({ role: row.role, branch: row.branch_id ?? null, name: row.name ?? null, email: row.email ?? email });
  if (row?.role && Date.now() - checked < ROLE_RECHECK_MS) return fromRow();

  const verdict = await lookupRole(uid, idToken);
  if (verdict.role === "unknown") return row?.role ? fromRow() : null; // Firebase unreachable: keep what we knew
  if (verdict.role === "none") {
    if (row) await admin.from("staff").delete().eq("firebase_uid", uid); // removed, unapproved or suspended
    return null;
  }
  const rec = {
    firebase_uid: uid, role: verdict.role, branch_id: verdict.role === "employee" ? verdict.branch : null,
    name: verdict.name, email, checked_at: new Date().toISOString(),
  };
  const up = await admin.from("staff").upsert(rec);
  if (up.error) await admin.from("staff").upsert({ firebase_uid: uid, role: verdict.role }); // before the new columns exist
  return { role: verdict.role, branch: rec.branch_id, name: verdict.name, email };
}

async function staffRole(uid: string, idToken: string): Promise<"admin" | "employee" | null> {
  return (await staffInfo(uid, idToken, null))?.role ?? null;
}

// ---- Branches: every stock change and every stock number belongs to ONE branch ----
type Branch = { id: string; name: string; short_name: string; accepts_delivery: boolean; is_main: boolean };
let branchCache: { at: number; rows: Branch[] } | null = null;
async function loadBranches(): Promise<Branch[]> {
  if (branchCache && Date.now() - branchCache.at < 60_000) return branchCache.rows;
  const { data, error } = await admin.from("branches").select("*").eq("active", true).order("sort_order");
  if (error || !data || data.length === 0) throw new Error("branches are not set up (run supabase/14_branches_and_audit.sql)");
  branchCache = { at: Date.now(), rows: data as Branch[] };
  return branchCache.rows;
}

// Which branch this request works on. Admins may pick any branch (default: the main one).
// An employee is locked to the branch an admin assigned (unassigned staff work in the main branch):
// asking for another branch is refused, so one branch can never touch another branch's stock.
async function branchFor(info: StaffInfo | null, requested: unknown): Promise<{ id: string } | { error: string }> {
  const rows = await loadBranches();
  const main = rows.find((b) => b.is_main) ?? rows[0];
  const wanted = requested === undefined || requested === null || requested === "" ? null : matchBranch(rows, requested);
  if (requested !== undefined && requested !== null && requested !== "" && !wanted) return { error: "unknown_branch" };
  if (!info || info.role === "admin") return { id: (wanted ?? main).id };
  const home = (info.branch ? matchBranch(rows, info.branch) : null) ?? main;
  if (wanted && wanted.id !== home.id) return { error: "wrong_branch" };
  return { id: home.id };
}

// The same product rows, but with the stock numbers of ONE branch (the all-branch total is kept as stock_total).
async function overlayBranch(rows: any[], branch: string): Promise<any[]> {
  if (rows.length === 0) return rows;
  const { data, error } = await admin.rpc("branch_stock_for", { b: branch, ids: rows.map((r) => r.id) });
  if (error) throw new Error("branch stock lookup failed: " + error.message);
  const maps = new Map<string, Map<string, number>>();
  for (const r of data ?? []) {
    if (!maps.has(r.product_id)) maps.set(r.product_id, new Map());
    maps.get(r.product_id)!.set(r.variant, Number(r.qty));
  }
  return rows.map((r) => ({ ...applyBranchNumbers(r, maps.get(r.id)), stock_total: r.stock_count ?? null, branch }));
}

// Audit trail: who did what, when, where. Never blocks the work itself, but a failure is logged loudly.
async function audit(actor: { uid: string; email: string | null; name: string | null; role: string }, branch: string | null,
  entries: { action: string; entity: string; entity_id?: string | null; summary: string; detail?: any; ref?: string | null }[]) {
  if (entries.length === 0) return;
  const rows = entries.map((e) => ({
    actor_uid: actor.uid, actor_email: actor.email, actor_name: actor.name, actor_role: actor.role, branch_id: branch,
    action: e.action, entity: e.entity, entity_id: e.entity_id ?? null, summary: e.summary.slice(0, 500),
    detail: e.detail ?? {}, ref: e.ref ?? null,
  }));
  for (let i = 0; i < rows.length; i += 200) {
    const { error } = await admin.from("audit_log").insert(rows.slice(i, i + 200));
    if (error) console.error("AUDIT WRITE FAILED:", error.message, JSON.stringify(rows.slice(i, i + 3)));
  }
}

// ---- BEGIN PURE HELPERS (no network; tested on their own) ----
const DEL = "__delete__";
const NOW = "__now__";
const money = (v: any): number | null => {
  if (v === null || v === undefined || v === "" || v === DEL) return null;
  if (typeof v === "number") return Number.isNaN(v) ? null : v;
  const n = parseFloat(String(v).replace(/[^\d.]/g, ""));
  return Number.isNaN(n) ? null : n;
};
const STAFF_FIELDS = ["stockCount", "available", "flavors", "barcode", "barcodes", "searchTokens"];

// A branch asked for by id ("banaba") or by its full name ("Banaba East, Batangas City"), whichever the app saved.
function matchBranch(rows: { id: string; name: string; short_name?: string }[], v: unknown) {
  const t = String(v ?? "").trim().toLowerCase();
  if (!t) return null;
  return rows.find((b) => b.id.toLowerCase() === t || b.name.toLowerCase() === t || (b.short_name ?? "").toLowerCase() === t) ?? null;
}

const variantKey = (f: any): string | null => (f && typeof f === "object" ? (f.name ?? f.flavor ?? f.label ?? null) : null);
const isTracked = (n: unknown) => n !== null && n !== undefined && n !== "";

// Replaces the all-branch stock numbers of a product row with ONE branch's numbers.
// `m` maps "" (the product) and variant names to that branch's count; a missing entry means 0.
function applyBranchNumbers(row: any, m: Map<string, number> | undefined) {
  const get = (v: string) => m?.get(v) ?? 0;
  const out = { ...row };
  if (isTracked(row.stock_count)) { out.stock_count = get(""); out.available = out.stock_count > 0; }
  if (Array.isArray(row.flavors)) {
    out.flavors = row.flavors.map((f: any) => {
      if (!f || typeof f !== "object" || !isTracked(f.stock)) return f;
      const q = get(String(variantKey(f)));
      return { ...f, stock: q, available: q > 0 };
    });
  }
  return out;
}

// An inventory edit arrives with the stock numbers of the branch being edited. The products row must keep
// the all-branch TOTALS (the database recalculates them), so this takes the typed numbers out of `row`
// and returns them as a per-branch patch: { id, set: { "": 12, "Cheese": 5 }, keep: ["", "Cheese"] }.
// `set` = counts to save for this branch; `keep` = every variant that still tracks stock (the rest are dropped).
// Returns null when the edit does not touch stock at all.
function takeStockPatch(existing: any | undefined, row: any, fields: Record<string, any>) {
  if (!("stockCount" in fields) && !("flavors" in fields)) return null;
  const toInt = (x: unknown) => Math.max(0, Math.trunc(Number(x) || 0));
  const set: Record<string, number> = {};
  if ("stockCount" in fields && isTracked(row.stock_count)) {
    set[""] = toInt(row.stock_count);
    row.stock_count = isTracked(existing?.stock_count) ? existing.stock_count : 0;
  }
  if ("flavors" in fields && Array.isArray(row.flavors)) {
    const before = new Map<string, any>((Array.isArray(existing?.flavors) ? existing.flavors : []).map((f: any) => [String(variantKey(f)), f] as [string, any]));
    row.flavors = row.flavors.map((f: any) => {
      if (!f || typeof f !== "object" || !isTracked(f.stock)) return f;
      const name = String(variantKey(f));
      set[name] = toInt(f.stock);
      const old = before.get(name);
      return { ...f, stock: isTracked(old?.stock) ? Number(old.stock) : 0, available: old?.available ?? false };
    });
  }
  const keep: string[] = [];
  if (isTracked(row.stock_count)) keep.push("");
  for (const f of Array.isArray(row.flavors) ? row.flavors : []) if (f && typeof f === "object" && isTracked(f.stock)) keep.push(String(variantKey(f)));
  return { id: row.id as string, set, keep };
}

// What changed on a product, for the audit trail (stock is audited separately, per branch, by the database).
function productChanges(before: any | undefined, after: any, wsBefore: any, wsAfter: any) {
  const ch: Record<string, { from: unknown; to: unknown }> = {};
  const cmp = (k: string, a: unknown, b: unknown) => { if (JSON.stringify(a ?? null) !== JSON.stringify(b ?? null)) ch[k] = { from: a ?? null, to: b ?? null }; };
  cmp("name", before?.name, after.name);
  cmp("category", before?.category, after.category);
  cmp("price", before ? Number(before.price) : undefined, Number(after.price));
  cmp("wholesale_price", wsBefore?.wholesale_price !== undefined ? wsBefore?.wholesale_price : null, wsAfter?.wholesale_price ?? null);
  cmp("barcode", before?.barcode, after.barcode);
  cmp("sku", before?.sku, after.sku);
  const pickV = (list: any[]) => Object.fromEntries((Array.isArray(list) ? list : []).filter((f) => f && typeof f === "object")
    .map((f) => [String(variantKey(f)), { price: f.price ?? null, barcode: f.barcode ?? null }]));
  cmp("variants", pickV(before?.flavors ?? []), pickV(after.flavors ?? []));
  cmp("variant_wholesale", wsBefore?.variant_prices ?? {}, wsAfter?.variant_prices ?? {});
  return ch;
}

// Applies an edit written in the app's own field names ({ price: "₱45.00", stockCount: 3, ... })
// to a products row, returning the new row and the new wholesale prices.
function applyFields(row: any, ws: any, fields: Record<string, any>) {
  const out: any = { ...row, flavors: Array.isArray(row.flavors) ? row.flavors : [], extra: { ...(row.extra ?? {}) } };
  const w: any = { wholesale_price: ws?.wholesale_price ?? null, variant_prices: { ...(ws?.variant_prices ?? {}) } };
  const nowSeconds = Math.floor(Date.now() / 1000);
  for (const [k, raw] of Object.entries(fields)) {
    const v = raw === NOW ? { seconds: nowSeconds, nanoseconds: 0 } : raw;
    switch (k) {
      case "id": case "createdAt": case "searchTokens": break;
      case "name": out.name = v === DEL || v == null ? "" : String(v); break;
      case "category": out.category = v === DEL || v == null ? "" : String(v); break;
      case "price": out.price = money(v) ?? 0; break;
      case "wholesalePrice": w.wholesale_price = money(v); break;
      case "stockCount": out.stock_count = v === DEL || v === null || v === undefined ? null : Number(v); break;
      case "available": out.available = v !== false; break;
      case "barcode": out.barcode = v === DEL || v === null || v === "" ? null : String(v); break;
      case "sku": out.sku = v === DEL || v === null || v === "" ? null : String(v); break;
      case "barcodes": out.barcodes = Array.isArray(v) ? v.map(String) : []; break;
      case "flavors": {
        const list = Array.isArray(v) ? v : [];
        const vp: Record<string, number> = {};
        out.flavors = list.map((f: any) => {
          if (!f || typeof f !== "object") return f;
          const { wholesalePrice, ...rest } = f;
          const name = rest.name ?? rest.flavor ?? rest.label;
          const wp = money(wholesalePrice);
          if (name != null && wp !== null) vp[name] = wp;
          return { ...rest, price: money(rest.price) };
        });
        w.variant_prices = vp;
        break;
      }
      default:
        if (v === DEL) delete out.extra[k]; else out.extra[k] = v;
    }
  }
  if (("barcode" in fields || "flavors" in fields) && !("barcodes" in fields)) {
    const codes = new Set<string>((out.barcodes ?? []).map(String));
    if (out.barcode) codes.add(out.barcode);
    out.flavors.forEach((f: any) => { if (f && f.barcode) codes.add(String(f.barcode)); });
    out.barcodes = [...codes];
  }
  if (out.flavors.length > 0) out.price = out.price ?? 0;
  return { row: out, wholesale: w };
}
// ---- END PURE HELPERS ----

// Attach wholesale prices (kept in a locked table) to product rows.
async function withWholesale(rows: any[]) {
  if (rows.length === 0) return rows;
  // Ask for the wholesale rows in small chunks: a single .in() with ~1000 ids makes the request URL too long,
  // the lookup fails quietly and every product in that page would look like it has no wholesale price.
  const ids = rows.map((r) => r.id);
  const chunks: any[][] = [];
  for (let i = 0; i < ids.length; i += 100) chunks.push(ids.slice(i, i + 100));
  const parts = await Promise.all(chunks.map((c) => admin.from("product_wholesale").select("*").in("product_id", c)));
  const data: any[] = [];
  for (const r of parts) {
    if (r.error) throw new Error("wholesale lookup failed: " + r.error.message);
    data.push(...(r.data ?? []));
  }
  const byId = new Map<string, any>(data.map((w: any) => [w.product_id, w] as [string, any]));
  return rows.map((r) => ({
    ...r,
    wholesale_price: byId.get(r.id)?.wholesale_price ?? null,
    variant_prices: byId.get(r.id)?.variant_prices ?? {},
  }));
}

// The branch a customer-app call is about. `given` = the app really named one (otherwise: the main branch).
async function appBranch(body: any): Promise<{ id: string; given: boolean } | { error: string }> {
  const rows = await loadBranches();
  const main = rows.find((b) => b.is_main) ?? rows[0];
  const asked = body?.branch;
  if (asked === undefined || asked === null || asked === "") return { id: main.id, given: false };
  const hit = matchBranch(rows, asked);
  return hit ? { id: hit.id, given: true } : { error: "unknown_branch" };
}
const firstBranch = (items: any): string | null => (Array.isArray(items) && items[0]?.branch ? String(items[0].branch) : null);

const BRANCH_ACTIONS = new Set(["apply_sale", "restock", "scan_stock", "list_products", "stock_summary", "search",
  "lookup_barcode", "get_products", "patch_products", "record_sale", "log_movement", "list_sales", "list_movements",
  "list_stock_by_branch", "set_stock"]);

// Sales and stock log lines carry their branch. Older rows (from before branches) belong to the main branch.
// Admins can ask for every branch at once with allBranches:true; everyone else sees only their own branch.
async function onlyBranch(q: any, branch: string, role: string, all: unknown) {
  if (role === "admin" && all === true) return q;
  const main = (await loadBranches()).find((b) => b.is_main)?.id;
  return branch === main ? q.or(`branch_id.eq.${branch},branch_id.is.null`) : q.eq("branch_id", branch);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  const token = (req.headers.get("x-firebase-token") ?? req.headers.get("authorization") ?? "")
    .replace(/^Bearer\s+/i, "");
  if (!token) return json({ error: "not_signed_in" }, 401);

  let uid: string;
  let callerEmail: string | null = null;
  try { const who = await verify(token); uid = who.uid; callerEmail = who.email; } catch { return json({ error: "bad_token" }, 401); }

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "bad_json" }, 400); }

  // ---- Driver/admin: the items of an undeliverable order are back on the shelf ----
  // body: { userId, ref }. Allowed only for the driver who marked it (or an admin), and only
  // while the order really is "undelivered". Gives back exactly what was taken, once.
  if (body.action === "restock_undelivered") {
    try {
      const userId = String(body.userId ?? "").trim();
      const ref = String(body.ref ?? "").trim();
      if (!userId || !ref || userId.length > 128 || ref.length > 100 || ref.includes("/")) return json({ error: "bad_request" }, 400);
      const ord = await firestoreDoc(`orders/${ref}`, token); // the caller's own token: Firestore rules decide who can see it
      const f = ord?.fields ?? {};
      if (!ord || f.status?.stringValue !== "undelivered" || f.userId?.stringValue !== userId) return json({ error: "not_undelivered" }, 403);
      const isAdminCaller = (await staffRole(uid, token)) === "admin";
      if (!isAdminCaller && f.driverUid?.stringValue !== uid) return json({ error: "not_allowed" }, 403);
      const key = `app:${userId}:${ref}`;
      const { data: rec } = await admin.from("applied_sales").select("r").eq("ref", `items:${key}`).maybeSingle();
      if (!rec) return json({ error: "nothing_to_restock" }, 404);
      const mark = await admin.from("applied_sales").insert({ ref: `restocked:${key}`, r: [] });
      if (mark.error) return json({ ok: true, already: true });
      const { data, error } = await admin.rpc("restock", { items: rec.r });
      if (error) {
        await admin.from("applied_sales").delete().eq("ref", `restocked:${key}`);
        return json({ error: error.message }, 409);
      }
      await audit({ uid, email: callerEmail, name: null, role: isAdminCaller ? "admin" : "rider" }, firstBranch(rec.r),
        [{ action: "stock.order_returned", entity: "order", entity_id: ref, ref,
           summary: `Order ${ref.slice(0, 6)} could not be delivered: items put back in stock`, detail: { items: rec.r } }]);
      return json({ ok: true, updated: data });
    } catch (e) {
      return json({ error: String((e as Error)?.message ?? e) }, 500);
    }
  }

  // ---- Customer app actions: any signed-in user, limited to what a shopper needs ----
  if (typeof body.action === "string" && body.action.startsWith("app_")) {
    try {
      const pub = (r: any) => { const { search_text: _s, ...rest } = r; return rest; };
      switch (body.action) {
        // The whole catalog in pages. body: { offset, limit }
        case "app_list_products": {
          const offset = Math.max(0, Number(body.offset) || 0);
          const lim = Math.min(Math.max(Number(body.limit) || 1000, 1), 1000);
          const { data, error } = await admin.from("products").select("*").order("id").range(offset, offset + lim - 1);
          if (error) return json({ error: error.message }, 400);
          // With body.branch the stock numbers are that branch's (what the shopper can really get there).
          const forBranch = await appBranch(body);
          if ("error" in forBranch) return json({ error: forBranch.error }, 400);
          let rows = await withWholesale(data ?? []);
          if (forBranch.given) rows = await overlayBranch(rows, forBranch.id);
          return json({ ok: true, products: rows.map(pub), done: (data ?? []).length < lim, branch: forBranch.given ? forBranch.id : null });
        }
        // The branches (id, name, whether it delivers) so the app can offer the same list the store uses.
        case "app_branches": {
          const rows = await loadBranches();
          return json({ ok: true, branches: rows.map((b) => ({ id: b.id, name: b.name, short_name: b.short_name, accepts_delivery: b.accepts_delivery, is_main: b.is_main })) });
        }
        // Fresh copies of specific products. body.ids (max 200)
        case "app_get_products": {
          const ids = Array.isArray(body.ids) ? body.ids.slice(0, 200).map(String) : [];
          if (ids.length === 0) return json({ ok: true, products: [] });
          const { data, error } = await admin.from("products").select("*").in("id", ids);
          if (error) return json({ error: error.message }, 400);
          const forBranch = await appBranch(body);
          if ("error" in forBranch) return json({ error: forBranch.error }, 400);
          let rows = await withWholesale(data ?? []);
          if (forBranch.given) rows = await overlayBranch(rows, forBranch.id);
          return json({ ok: true, products: rows.map(pub), branch: forBranch.given ? forBranch.id : null });
        }
        // The best-selling product ids of the last 30 days, worked out from what customer orders
        // took from stock (no Firebase reads). Orders whose stock was given back are not counted.
        // Cached for 10 minutes. body: { limit? }  ->  { ok, ids: [productId...] }
        case "app_best_sellers": {
          const top = Math.min(Math.max(Number(body.limit) || 20, 1), 50);
          if (bestSellersCache && Date.now() - bestSellersCache.at < 600_000) {
            return json({ ok: true, ids: bestSellersCache.ids.slice(0, top), cached: true });
          }
          const since = new Date(Date.now() - 30 * 86400_000).toISOString();
          const totals = new Map<string, number>();
          const gone = new Set<string>();
          for (let offset = 0; offset < 20000; offset += 1000) {
            const { data: rows, error } = await admin.from("applied_sales").select("ref, r")
              .or("ref.like.items:app:*,ref.like.restocked:app:*").gte("at", since)
              .order("at", { ascending: false }).range(offset, offset + 999);
            if (error) return json({ error: error.message }, 400);
            for (const row of rows ?? []) {
              if (String(row.ref).startsWith("restocked:")) { gone.add(String(row.ref).slice("restocked:".length)); continue; }
              const key = String(row.ref).slice("items:".length);
              for (const it of Array.isArray(row.r) ? row.r : []) {
                if (it?.id) totals.set(`${key}|${it.id}`, (totals.get(`${key}|${it.id}`) ?? 0) + (Number(it.qty) || 0));
              }
            }
            if ((rows ?? []).length < 1000) break;
          }
          const perProduct = new Map<string, number>();
          totals.forEach((qty, k) => {
            const [orderKey, id] = [k.slice(0, k.lastIndexOf("|")), k.slice(k.lastIndexOf("|") + 1)];
            if (gone.has(orderKey)) return;
            perProduct.set(id, (perProduct.get(id) ?? 0) + qty);
          });
          const ids = [...perProduct.entries()].sort((a, b) => b[1] - a[1]).slice(0, 50).map(([id]) => id);
          bestSellersCache = { at: Date.now(), ids };
          return json({ ok: true, ids: ids.slice(0, top) });
        }
        // Take stock for an order. body: { items:[{id,variant,qty}], ref }. Safe to repeat for the same ref.
        case "app_apply_sale": {
          const ref = String(body.ref ?? "").trim();
          const items: any[] = Array.isArray(body.items) ? body.items : [];
          if (!ref || ref.length > 100 || items.length === 0 || items.length > 60) return json({ error: "bad_request" }, 400);
          for (const it of items) {
            const q = Number(it?.qty);
            if (!it?.id || !Number.isInteger(q) || q < 1 || q > 5000) return json({ error: "bad_quantity" }, 400);
          }
          // The stock comes from ONE branch: the one the customer picked for pickup, or the delivering branch.
          // body.branch may be the id ("banaba") or the name the app saves as pickupBranch / deliveryBranch.
          const forBranch = await appBranch(body);
          if ("error" in forBranch) return json({ error: forBranch.error }, 400);
          const clean = items.map((it) => ({ id: String(it.id), variant: it.variant ?? null, qty: Number(it.qty), branch: forBranch.id }));
          const key = `app:${uid}:${ref}`;
          // A real shopper places a handful of orders an hour. Cap NEW orders per person so a
          // script can't drain the shelves with made-up references (repeats of a ref are free).
          const { data: seen } = await admin.from("applied_sales").select("ref").eq("ref", `items:${key}`).maybeSingle();
          if (!seen) {
            const since = new Date(Date.now() - 3600_000).toISOString();
            const { count } = await admin.from("applied_sales").select("ref", { count: "exact", head: true })
              .like("ref", `items:app:${uid}:%`).gte("at", since);
            if ((count ?? 0) >= 20) return json({ error: "too_many_orders" }, 429);
            // ...and only a few orders may wait for the store's confirmation at the same time, so one account
            // can't fill the admin's list (or hold stock) with orders it never intends to collect.
            const waiting = await pendingOrderCount(uid, token);
            if (waiting !== null && waiting >= MAX_PENDING_ORDERS) {
              return json({ error: "too_many_pending", limit: MAX_PENDING_ORDERS }, 429);
            }
          }
          // The price of this order, worked out from the price list (not from what the device says).
          const ids = [...new Set(clean.map((c) => c.id))];
          const { data: priceRows, error: priceErr } = await admin.from("products").select("*").in("id", ids);
          if (priceErr) return json({ error: priceErr.message }, 400);
          const priced = await withWholesale(priceRows ?? []);
          const byId = new Map<string, any>(priced.map((r: any) => [r.id, r] as [string, any]));
          let subtotal = 0;
          const lines: any[] = [];
          for (const c of clean) {
            const row = byId.get(c.id);
            const pl = row ? priceLine(row, c.variant ? String(c.variant) : null, c.qty) : null;
            if (!pl) return json({ error: "unknown_product", id: c.id }, 400);
            subtotal += pl.total;
            lines.push({ id: c.id, variant: c.variant ?? null, qty: c.qty, total: pl.total });
          }
          subtotal = r2(subtotal);
          const pickup = String(body.fulfillment ?? "") === "pickup";
          const fee = pickup ? { fee: 0, km: 0 } : deliveryFeeFor(body.lat, body.lng);
          const { data, error } = await admin.rpc("apply_sale", { items: clean, sale_ref: key, p_branch: forBranch.id });
          if (error) return json({ error: error.message, branch: forBranch.id }, 409);
          // remember what was taken (and from which branch), so only that exact amount can be given back
          await admin.from("applied_sales").upsert({ ref: `items:${key}`, r: clean });
          // ...and what it cost, so the admin site can check the order it later receives against it
          await admin.from("applied_sales").upsert({ ref: `quote:${key}`, r: {
            subtotal, fee: fee ? fee.fee : null, km: fee ? r2(fee.km) : null, total: fee ? r2(subtotal + fee.fee) : null,
            fulfillment: pickup ? "pickup" : "delivery", lines } }, { ignoreDuplicates: true });
          if (!seen) {
            await audit({ uid, email: callerEmail, name: null, role: "customer" }, forBranch.id,
              [{ action: "stock.order", entity: "order", entity_id: ref, ref,
                 summary: `Order ${ref.slice(0, 6)}: ${clean.length} item line(s) taken from ${forBranch.id}`, detail: { items: clean } }]);
          }
          return json({ ok: true, updated: data, branch: forBranch.id, quote: { subtotal, fee: fee ? fee.fee : null } });
        }
        // Give back what app_apply_sale took for this ref (once). body: { ref }
        case "app_restock": {
          const ref = String(body.ref ?? "").trim();
          const key = `app:${uid}:${ref}`;
          const { data: rec } = await admin.from("applied_sales").select("r").eq("ref", `items:${key}`).maybeSingle();
          if (!rec) return json({ error: "nothing_to_restock" }, 404);
          const mark = await admin.from("applied_sales").insert({ ref: `restocked:${key}`, r: [] });
          if (mark.error) return json({ ok: true, already: true }); // already given back
          const { data, error } = await admin.rpc("restock", { items: rec.r });
          if (error) {
            await admin.from("applied_sales").delete().eq("ref", `restocked:${key}`);
            return json({ error: error.message }, 409);
          }
          await audit({ uid, email: callerEmail, name: null, role: "customer" }, firstBranch(rec.r),
            [{ action: "stock.order_returned", entity: "order", entity_id: ref, ref,
               summary: `Order ${ref.slice(0, 6)} cancelled by the customer: items put back in stock`, detail: { items: rec.r } }]);
          return json({ ok: true, updated: data });
        }
        // Tell the staff something happened (a customer placed or cancelled an order).
        // body: { message, orderId? , data? }
        case "app_notify_staff": {
          const message = String(body.message ?? "").trim();
          if (message.length < 1 || message.length >= 500) return json({ error: "bad_message" }, 400);
          const extra = body.data && typeof body.data === "object" ? body.data : {};
          if (body.orderId) (extra as any).orderId = String(body.orderId).slice(0, 100);
          if (JSON.stringify(extra).length > 2000) return json({ error: "too_big" }, 400);
          // at most 40 per person per hour
          const since = new Date(Date.now() - 3600_000).toISOString();
          const { count } = await admin.from("staff_notifications").select("id", { count: "exact", head: true })
            .eq("sender", uid).gte("created_at", since);
          if ((count ?? 0) >= 40) return json({ error: "too_many" }, 429);
          const { error } = await admin.from("staff_notifications").insert({ sender: uid, message, data: extra });
          if (error) return json({ error: error.message }, 400);
          return json({ ok: true });
        }
        default:
          return json({ error: "unknown_action" }, 400);
      }
    } catch (e) {
      return json({ error: String((e as Error)?.message ?? e) }, 500);
    }
  }

  const info = await staffInfo(uid, token, callerEmail);
  if (!info) return json({ error: "not_staff" }, 403);
  const role = info.role;
  const actor = { uid, email: callerEmail ?? info.email, name: info.name, role };
  // The branch this request works on (employees are locked to their own branch; see branchFor).
  const where = await branchFor(info, body.branch);
  if ("error" in where) {
    // Only the actions that touch stock need a valid branch; the rest of the actions ignore it.
    if (BRANCH_ACTIONS.has(body.action)) return json({ error: where.error }, where.error === "wrong_branch" ? 403 : 400);
  }
  const branch: string = "id" in where ? where.id : "";

  try {
    switch (body.action) {
      // Sale: deduct stock safely. body.items = [{id, variant, qty}]
      case "apply_sale": {
        const { data, error } = await admin.rpc("apply_sale", { items: body.items, sale_ref: body.ref ?? null, p_branch: branch });
        if (error) return json({ error: error.message, branch }, 409);
        return json({ ok: true, updated: data, branch });
      }
      // Refund or undo a failed sale. body.items = [{id, variant, qty}]; the stock goes back to body.branch
      // (an employee can only put it back at their own branch).
      case "restock": {
        const items = (Array.isArray(body.items) ? body.items : []).map((it: any) => ({ id: it.id, variant: it.variant ?? null, qty: it.qty }));
        const { data, error } = await admin.rpc("restock", { items, p_branch: branch });
        if (error) return json({ error: error.message, branch }, 409);
        return json({ ok: true, updated: data, branch });
      }
      // Admin rejects a customer's online order: give back exactly what the app took for it (once).
      // body: { userId, ref }  - the same ref the customer app used when it took the stock.
      case "restock_order": {
        if (role !== "admin") return json({ error: "admin_only" }, 403);
        const userId = String(body.userId ?? "").trim();
        const ref = String(body.ref ?? "").trim();
        if (!userId || !ref || userId.length > 128 || ref.length > 100) return json({ error: "bad_request" }, 400);
        const key = `app:${userId}:${ref}`;
        const { data: rec } = await admin.from("applied_sales").select("r").eq("ref", `items:${key}`).maybeSingle();
        if (!rec) return json({ error: "nothing_to_restock" }, 404);
        const mark = await admin.from("applied_sales").insert({ ref: `restocked:${key}`, r: [] });
        if (mark.error) return json({ ok: true, already: true }); // already given back (e.g. the customer cancelled first)
        const { data, error } = await admin.rpc("restock", { items: rec.r });
        if (error) {
          await admin.from("applied_sales").delete().eq("ref", `restocked:${key}`);
          return json({ error: error.message }, 409);
        }
        await audit(actor, firstBranch(rec.r), [{ action: "stock.order_returned", entity: "order", entity_id: ref, ref,
          summary: `Order ${ref.slice(0, 6)} rejected: items put back in stock`, detail: { items: rec.r } }]);
        return json({ ok: true, updated: data });
      }
      // Admin checks an online order BEFORE confirming it: do its prices and delivery fee match what the server
      // worked out when the stock was taken?  body: { userId, orderId, itemsSubtotal, deliveryFee, total,
      // fulfillmentType, deliveryLat?, deliveryLng? }
      // status: verified | mismatch | no_stock_record (nothing was ever taken from stock for it) | legacy (placed before this check existed)
      case "verify_order": {
        if (role !== "admin") return json({ error: "admin_only" }, 403);
        const userId = String(body.userId ?? "").trim();
        const orderId = String(body.orderId ?? "").trim();
        if (!userId || !orderId || userId.length > 128 || orderId.length > 100) return json({ error: "bad_request" }, 400);
        const key = `app:${userId}:${orderId}`;
        const [{ data: items }, { data: quote }] = await Promise.all([
          admin.from("applied_sales").select("ref").eq("ref", `items:${key}`).maybeSingle(),
          admin.from("applied_sales").select("r").eq("ref", `quote:${key}`).maybeSingle(),
        ]);
        if (!items) return json({ ok: true, status: "no_stock_record" });
        if (!quote?.r) return json({ ok: true, status: "legacy" });
        const q = quote.r as any;
        const claimed = { subtotal: Number(body.itemsSubtotal), fee: Number(body.deliveryFee), total: Number(body.total) };
        const problems: string[] = [];
        if (!Number.isFinite(claimed.subtotal) || Math.abs(claimed.subtotal - Number(q.subtotal)) > PRICE_TOLERANCE) problems.push("items");
        let expectedFee: number | null = q.fulfillment === "pickup" ? 0 : (q.fee ?? null);
        // the pin saved on the order itself must give the same fee too
        if (String(body.fulfillmentType) !== "pickup" && body.deliveryLat != null) {
          const own = deliveryFeeFor(body.deliveryLat, body.deliveryLng);
          if (own) expectedFee = expectedFee === null ? own.fee : Math.max(expectedFee, own.fee);
        }
        if (String(body.fulfillmentType) === "pickup") expectedFee = 0;
        if (expectedFee !== null && (!Number.isFinite(claimed.fee) || Math.abs(claimed.fee - expectedFee) > 0.005)) problems.push("delivery_fee");
        const expectedTotal = expectedFee === null ? null : r2(Number(q.subtotal) + expectedFee);
        if (expectedTotal !== null && (!Number.isFinite(claimed.total) || Math.abs(claimed.total - expectedTotal) > PRICE_TOLERANCE)) problems.push("total");
        if (problems.length) {
          await audit(actor, null, [{ action: "order.price_mismatch", entity: "order", entity_id: orderId, ref: orderId,
            summary: `Order ${orderId.slice(0, 6)} does not match the price list (${problems.join(", ")})`,
            detail: { claimed, expected: { subtotal: q.subtotal, fee: expectedFee, total: expectedTotal }, problems } }]);
        }
        return json({ ok: true, status: problems.length ? "mismatch" : "verified", problems,
          expected: { subtotal: q.subtotal, fee: expectedFee, total: expectedTotal }, claimed });
      }
      // Admin only, one-time: copy old Firebase sales history into Supabase. Safe to repeat:
      // anything already there is skipped, nothing is overwritten or deleted.
      // body: { sales:[{id,createdAt,sale}], refunds:[{id,saleId,createdAt,refund}],
      //         movements:[{id,createdAt,...}], daily:[{day,units}] }  (max 400 each)
      case "import_history": {
        if (role !== "admin") return json({ error: "admin_only" }, 403);
        const arr = (v: any) => (Array.isArray(v) ? v : []);
        const sales = arr(body.sales), refunds = arr(body.refunds), movements = arr(body.movements), daily = arr(body.daily);
        if ([sales, refunds, movements, daily].some((a) => a.length > 400)) return json({ error: "too_big" }, 400);
        const iso = (v: any) => { const t = Date.parse(String(v)); return Number.isFinite(t) ? new Date(t).toISOString() : new Date().toISOString(); };
        const txt = (v: any) => (v === undefined || v === null || v === "" ? null : String(v).slice(0, 300));
        const numOrNull = (v: any) => (v === undefined || v === null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
        const out: Record<string, number> = { sales: 0, refunds: 0, movements: 0, daily: 0 };

        const saleRows = sales.filter((x: any) => x?.id && x?.sale && typeof x.sale === "object").map((x: any) => ({
          id: String(x.id).slice(0, 100), created_at: iso(x.createdAt),
          receipt_no: txt(x.sale.receiptNo), total: numOrNull(x.sale.total) ?? 0,
          refunded_total: numOrNull(x.sale.refundedTotal) ?? 0, refund_status: txt(x.sale.refundStatus),
          customer_id: txt(x.sale.customerId), customer_name: txt(x.sale.customerName),
          payment_method: txt(x.sale.paymentMethod), cashier_email: txt(x.sale.cashierEmail), data: x.sale,
        }));
        if (saleRows.length) {
          const r = await admin.from("pos_sales").upsert(saleRows, { onConflict: "id", ignoreDuplicates: true }).select("id");
          if (r.error) return json({ error: r.error.message }, 400);
          out.sales = r.data?.length ?? 0;
        }
        const refundRows = refunds.filter((x: any) => x?.id && x?.saleId && x?.refund && typeof x.refund === "object").map((x: any) => ({
          id: String(x.id).slice(0, 100), sale_id: String(x.saleId).slice(0, 100), created_at: iso(x.createdAt), data: x.refund,
        }));
        if (refundRows.length) {
          const r = await admin.from("pos_refunds").upsert(refundRows, { onConflict: "id", ignoreDuplicates: true }).select("id");
          if (r.error) return json({ error: r.error.message }, 400);
          out.refunds = r.data?.length ?? 0;
        }
        const moveRows = movements.filter((m: any) => m?.id && ["sale", "return", "count", "manual_edit"].includes(m.type)).map((m: any) => ({
          id: String(m.id).slice(0, 100), created_at: iso(m.createdAt),
          product_id: txt(m.productId), product_name: txt(m.productName), variant_name: txt(m.variantName), type: m.type,
          previous_stock: numOrNull(m.previousStock), new_stock: numOrNull(m.newStock), unit_price: numOrNull(m.unitPrice),
          pos_sale_id: txt(m.posSaleId), pos_refund_id: txt(m.posRefundId),
          performed_by_email: txt(m.performedByEmail), performed_by_role: txt(m.performedByRole),
        }));
        if (moveRows.length) {
          const r = await admin.from("stock_movements").upsert(moveRows, { onConflict: "id", ignoreDuplicates: true }).select("id");
          if (r.error) return json({ error: r.error.message }, 400);
          out.movements = r.data?.length ?? 0;
        }
        const dayRows = daily.filter((d: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(d?.day)) && d?.units && typeof d.units === "object")
          .map((d: any) => ({ day: String(d.day), units: d.units }));
        if (dayRows.length) {
          const r = await admin.from("sales_daily").upsert(dayRows, { onConflict: "day", ignoreDuplicates: true }).select("day");
          if (r.error) return json({ error: r.error.message }, 400);
          out.daily = r.data?.length ?? 0;
        }
        return json({ ok: true, copied: out });
      }
      // Save a real barcode on a product (scan-and-link). body: {id, barcode, variant?}
      case "link_barcode": {
        const { data: p, error: e1 } = await admin.from("products").select("*").eq("id", body.id).single();
        if (e1 || !p) return json({ error: "product_missing" }, 404);
        const barcodes = Array.from(new Set([...(p.barcodes ?? []), body.barcode]));
        const patch: Record<string, unknown> = { barcodes, updated_at: new Date().toISOString() };
        if (body.variant) {
          patch.flavors = (p.flavors ?? []).map((v: any) =>
            (v?.name ?? v?.flavor ?? v?.label) === body.variant ? { ...v, barcode: body.barcode } : v);
        } else {
          patch.barcode = body.barcode;
        }
        const { error } = await admin.from("products").update(patch).eq("id", body.id);
        if (error) return json({ error: error.message }, 400);
        await audit(actor, null, [{ action: "product.barcode", entity: "product", entity_id: String(body.id),
          summary: `${p.name || body.id}: barcode ${body.barcode} linked${body.variant ? ` to ${body.variant}` : ""}`, detail: { barcode: body.barcode, variant: body.variant ?? null } }]);
        return json({ ok: true });
      }
      // Admin only: create or edit a product. body.product = row, body.wholesale = {wholesale_price, variant_prices}
      case "upsert_product": {
        if (role !== "admin") return json({ error: "admin_only" }, 403);
        const { error } = await admin.from("products")
          .upsert({ ...body.product, updated_at: new Date().toISOString() });
        if (error) return json({ error: error.message }, 400);
        if (body.wholesale) {
          await admin.from("product_wholesale").upsert({ product_id: body.product.id, ...body.wholesale });
        }
        await audit(actor, null, [{ action: "product.update", entity: "product", entity_id: String(body.product?.id ?? ""),
          summary: `${body.product?.name || body.product?.id}: product saved`, detail: { product: { name: body.product?.name, price: body.product?.price } } }]);
        return json({ ok: true });
      }
      // Admin only: delete products. body.ids = [...]
      case "delete_products": {
        if (role !== "admin") return json({ error: "admin_only" }, 403);
        const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
        const { data: gone } = await admin.from("products").select("id,name,price,stock_count").in("id", ids.slice(0, 100));
        const { error } = await admin.from("products").delete().in("id", ids);
        if (error) return json({ error: error.message }, 400);
        await audit(actor, null, [{ action: "product.delete", entity: "product", entity_id: ids.length === 1 ? ids[0] : null,
          summary: `${ids.length} product(s) deleted${gone && gone.length ? `: ${gone.slice(0, 3).map((g: any) => g.name || g.id).join(", ")}${ids.length > 3 ? ", ..." : ""}` : ""}`,
          detail: { ids: ids.slice(0, 500), products: gone ?? [] } }]);
        return json({ ok: true });
      }
      // ---- Inventory ----
      // The whole product list (staff), in pages. body: { offset, limit }
      case "list_products": {
        const offset = Math.max(0, Number(body.offset) || 0);
        const lim = Math.min(Math.max(Number(body.limit) || 1000, 1), 1000);
        const { data, error } = await admin.from("products").select("*").order("id").range(offset, offset + lim - 1);
        if (error) return json({ error: error.message }, 400);
        const rows = await overlayBranch(await withWholesale(data ?? []), branch);
        return json({ ok: true, products: rows, done: (data ?? []).length < lim, branch });
      }
      // Sidebar badge + Dashboard numbers: total product count and the products
      // that might need an alert (low/out stock, or variant products), lowest first.
      case "stock_summary": {
        const [{ count }, flat] = await Promise.all([
          admin.from("products").select("id", { count: "exact", head: true }),
          admin.rpc("stock_alert_rows", { b: branch, lim: 400 }),
        ]);
        if (flat.error) return json({ error: flat.error.message }, 400);
        const rows = await overlayBranch(flat.data ?? [], branch);
        return json({ ok: true, total: count ?? 0, products: rows, branch });
      }
      // ---- Sales records (staff) ----
      // Save a finished sale + its stock log + the daily tally. Safe to repeat for the same id.
      case "record_sale": {
        const sale = { ...(body.sale ?? {}), cashierUid: uid, branch };
        if (!body.id || !Array.isArray(sale.items) || sale.items.length === 0 || sale.items.length > 100) {
          return json({ error: "bad_request" }, 400);
        }
        if (!["cash", "gcash"].includes(sale.paymentMethod) || !(Number(sale.total) >= 0)) {
          return json({ error: "bad_request" }, 400);
        }
        const { data, error } = await admin.rpc("record_sale", {
          sale_id: String(body.id), sale, movements: body.movements ?? [], d: body.day ?? null, u: body.units ?? {}
        });
        if (error) return json({ error: error.message }, 409);
        if (!data?.duplicate) {
          await audit(actor, branch, [{ action: "sale.create", entity: "sale", entity_id: String(body.id),
            summary: `Sale ${sale.receiptNo ?? String(body.id).slice(0, 6)}: ₱${Number(sale.total).toFixed(2)} ${sale.paymentMethod} (${sale.items.length} line${sale.items.length === 1 ? "" : "s"})`,
            detail: { receiptNo: sale.receiptNo ?? null, total: Number(sale.total), paymentMethod: sale.paymentMethod, customer: sale.customerName ?? null } }]);
        }
        return json({ ok: true, result: data, branch });
      }
      case "get_sale": {
        const { data, error } = await admin.from("pos_sales").select("*").eq("id", String(body.id)).maybeSingle();
        if (error) return json({ error: error.message }, 400);
        return json({ ok: true, sale: data });
      }
      // Sales in a time range, newest first, in pages. body: { from, to, offset, limit }
      case "list_sales": {
        const lim = Math.min(Math.max(Number(body.limit) || 1000, 1), 1000);
        const offset = Math.max(0, Number(body.offset) || 0);
        let q = admin.from("pos_sales").select("*");
        q = await onlyBranch(q, branch, role, body.allBranches);
        if (body.from) q = q.gte("created_at", body.from);
        if (body.to) q = q.lt("created_at", body.to);
        const { data, error } = await q.order("created_at", { ascending: false }).range(offset, offset + lim - 1);
        if (error) return json({ error: error.message }, 400);
        return json({ ok: true, sales: data ?? [], done: (data ?? []).length < lim });
      }
      // Save a refund/void. body: { saleId, expected, update, refund, refundId, movements }
      case "record_refund": {
        const refund = { ...(body.refund ?? {}), cashierUid: uid };
        const { data, error } = await admin.rpc("record_refund", {
          sale_id: String(body.saleId), expected: body.expected ?? null, upd: body.update ?? {},
          refund, refund_id: String(body.refundId), movements: body.movements ?? []
        });
        if (error) return json({ error: error.message }, 409);
        await audit(actor, data?.branch ?? null, [{ action: "refund.create", entity: "refund", entity_id: String(body.refundId), ref: String(body.saleId),
          summary: `Refund ₱${Number(refund.total ?? 0).toFixed(2)} on ${refund.receiptNo ?? `sale ${String(body.saleId).slice(0, 6)}`}: ${String(refund.reason ?? "").slice(0, 120)}`,
          detail: { saleId: String(body.saleId), total: Number(refund.total ?? 0), reason: refund.reason ?? null, restocked: refund.restock ?? null, status: body.update?.refundStatus ?? null } }]);
        return json({ ok: true, result: data });
      }
      // One stock log line (manual edit, count, scanner sale). body: { movement, day, units }
      case "log_movement": {
        const m = body.movement ?? {};
        if (!["sale", "return", "count", "manual_edit"].includes(m.type)) return json({ error: "bad_request" }, 400);
        const { error } = await admin.from("stock_movements").insert({
          id: crypto.randomUUID(), product_id: m.productId ?? null, product_name: m.productName ?? null,
          variant_name: m.variantName || null, type: m.type,
          previous_stock: m.previousStock ?? null, new_stock: m.newStock ?? null,
          unit_price: typeof m.unitPrice === "number" ? m.unitPrice : null,
          // who did it comes from the verified login, never from what the page says
          performed_by_email: callerEmail ?? info.email ?? m.performedByEmail ?? null, performed_by_role: role,
          branch_id: branch
        });
        if (error) return json({ error: error.message }, 400);
        if (m.type === "sale" && body.day && body.units) await admin.rpc("bump_daily", { d: body.day, u: body.units });
        return json({ ok: true });
      }
      // Stock log. body: { type?, from?, to?, offset, limit }  (newest first)
      case "list_movements": {
        const lim = Math.min(Math.max(Number(body.limit) || 1000, 1), 1000);
        const offset = Math.max(0, Number(body.offset) || 0);
        let q = admin.from("stock_movements").select("*");
        q = await onlyBranch(q, branch, role, body.allBranches);
        if (body.type) q = q.eq("type", String(body.type));
        if (body.from) q = q.gte("created_at", body.from);
        if (body.to) q = q.lt("created_at", body.to);
        const { data, error } = await q.order("created_at", { ascending: false }).range(offset, offset + lim - 1);
        if (error) return json({ error: error.message }, 400);
        return json({ ok: true, movements: data ?? [], done: (data ?? []).length < lim });
      }
      // Daily tallies from a day on. body.fromDay = "2026-09-01"
      case "list_daily": {
        const { data, error } = await admin.from("sales_daily").select("*").gte("day", String(body.fromDay ?? "0000")).order("day");
        if (error) return json({ error: error.message }, 400);
        return json({ ok: true, days: data ?? [] });
      }
      // Newest staff notifications. body.limit (default 100)
      case "list_notifications": {
        const lim = Math.min(Math.max(Number(body.limit) || 100, 1), 200);
        const { data, error } = await admin.from("staff_notifications").select("id,created_at,message,data")
          .order("created_at", { ascending: false }).limit(lim);
        if (error) return json({ error: error.message }, 400);
        return json({ ok: true, notifications: data ?? [] });
      }
      // Create or edit products. body.items = [{ id, fields, create? }] (up to 500).
      // Admins can change anything; employees only stock and barcode fields.
      case "patch_products": {
        const items: any[] = Array.isArray(body.items) ? body.items.slice(0, 500) : [];
        if (items.length === 0) return json({ ok: true, products: [] });
        if (role !== "admin") {
          for (const it of items) {
            if (it.create || Object.keys(it.fields ?? {}).some((k) => !STAFF_FIELDS.includes(k))) {
              return json({ error: "admin_only" }, 403);
            }
          }
        }
        const ids = items.map((it) => String(it.id));
        // 100 ids at a time: one .in() with hundreds of ids makes the request URL too long.
        const idChunks: string[][] = [];
        for (let i = 0; i < ids.length; i += 100) idChunks.push(ids.slice(i, i + 100));
        const [rowParts, wsParts] = await Promise.all([
          Promise.all(idChunks.map((c) => admin.from("products").select("*").in("id", c))),
          Promise.all(idChunks.map((c) => admin.from("product_wholesale").select("*").in("product_id", c))),
        ]);
        const e1 = rowParts.find((r) => r.error)?.error;
        if (e1) return json({ error: e1.message }, 400);
        const rows = rowParts.flatMap((r) => r.data ?? []);
        const wsRows = wsParts.flatMap((r) => r.data ?? []);
        const rowById = new Map<string, any>((rows ?? []).map((r: any) => [r.id, r]));
        const wsById = new Map<string, any>((wsRows ?? []).map((r: any) => [r.product_id, r]));

        const newRows: any[] = [], newWs: any[] = [], result: any[] = [];
        const stockPatches: any[] = [], trail: any[] = [];
        for (const it of items) {
          const id = String(it.id);
          const existing = rowById.get(id);
          if (!existing && !it.create) continue; // edited a product that no longer exists
          const base = existing ?? { id, name: "", category: "", price: 0, stock_count: null, available: true,
            barcode: null, sku: null, barcodes: [], flavors: [], extra: {} };
          const { row, wholesale } = applyFields(base, wsById.get(id), it.fields ?? {});
          // The typed stock numbers belong to THIS branch; the products row keeps the all-branch totals.
          const stockPatch = takeStockPatch(existing, row, it.fields ?? {});
          if (stockPatch) stockPatches.push(stockPatch);
          const changes = productChanges(existing, row, wsById.get(id), wholesale);
          if (!existing) {
            trail.push({ action: "product.create", entity: "product", entity_id: id, summary: `${row.name || id}: product created`,
              detail: { price: row.price, category: row.category } });
          } else if (Object.keys(changes).length > 0) {
            trail.push({ action: "product.update", entity: "product", entity_id: id,
              summary: `${row.name || id}: ${Object.keys(changes).join(", ")} changed`, detail: { changes } });
          }
          const { search_text: _s, created_at: _c, ...clean } = row;
          newRows.push({ ...clean, updated_at: new Date().toISOString() });
          newWs.push({ product_id: id, ...wholesale });
          result.push({ ...row, wholesale_price: wholesale.wholesale_price, variant_prices: wholesale.variant_prices });
        }
        if (newRows.length) {
          const r1 = await admin.from("products").upsert(newRows);
          if (r1.error) return json({ error: r1.error.message }, 400);
          const r2 = await admin.from("product_wholesale").upsert(newWs);
          if (r2.error) return json({ error: r2.error.message }, 400);
        }
        if (stockPatches.length) {
          const r3 = await admin.rpc("apply_stock_patch", { patches: stockPatches, p_branch: branch, actor });
          if (r3.error) return json({ error: "stock_not_saved: " + r3.error.message }, 400);
        }
        await audit(actor, branch, trail);
        return json({ ok: true, products: await overlayBranch(result, branch), branch });
      }
      // Scanner stock change, all or nothing. body: { id, barcode, mode: "sale"|"count", value }
      case "scan_stock": {
        const { data, error } = await admin.rpc("scan_stock", {
          pid: body.id, code: body.barcode, mode: body.mode === "sale" ? "sale" : "count", val: Number(body.value), p_branch: branch
        });
        if (error) return json({ error: error.message, branch }, 409);
        if (body.mode !== "sale" && data) {
          await audit(actor, branch, [{ action: "stock.count", entity: "stock", entity_id: String(body.id),
            summary: `${data.name}: counted ${data.previousStock} -> ${data.newStock} at ${branch} (scanner)`,
            detail: { product: data.productName, variant: data.variantName, before: data.previousStock, after: data.newStock } }]);
        }
        return json({ ok: true, result: data });
      }
      // ---- Cashier reads (staff only). Each returns products WITH their wholesale prices. ----
      // Find products by words in the name or a variant name. body.term
      case "search": {
        const words = String(body.term ?? "").toLowerCase().split(/\s+/).filter(Boolean).slice(0, 5);
        if (words.length === 0) return json({ ok: true, products: [] });
        let q = admin.from("products").select("*");
        for (const w of words) q = q.ilike("search_text", `%${w.replace(/[%_\\]/g, "\\$&")}%`);
        const { data, error } = await q.order("name").limit(Math.min(Number(body.limit) || 40, 80));
        if (error) return json({ error: error.message }, 400);
        return json({ ok: true, products: await overlayBranch(await withWholesale(data ?? []), branch), branch });
      }
      // Find the product(s) holding a scanned barcode. body.code
      case "lookup_barcode": {
        const code = String(body.code ?? "").trim();
        if (!code) return json({ ok: true, products: [] });
        let { data, error } = await admin.from("products").select("*").contains("barcodes", [code]).limit(3);
        if (error) return json({ error: error.message }, 400);
        if (!data || data.length === 0) {
          const r = await admin.from("products").select("*").or(`barcode.eq.${code},sku.eq.${code}`).limit(3);
          data = r.data ?? [];
        }
        return json({ ok: true, products: await overlayBranch(await withWholesale(data), branch), branch });
      }
      // Fresh copies of specific products (cart refresh, price check before a sale). body.ids
      case "get_products": {
        const ids = Array.isArray(body.ids) ? body.ids.slice(0, 200) : [];
        if (ids.length === 0) return json({ ok: true, products: [] });
        const { data, error } = await admin.from("products").select("*").in("id", ids);
        if (error) return json({ error: error.message }, 400);
        return json({ ok: true, products: await overlayBranch(await withWholesale(data ?? []), branch), branch });
      }
      // Staff only: read wholesale prices (they're not public). body.ids = [...]
      case "get_wholesale": {
        const { data, error } = await admin.from("product_wholesale").select("*").in("product_id", body.ids ?? []);
        if (error) return json({ error: error.message }, 400);
        return json({ ok: true, rows: data });
      }
      // ---- Branches ----
      // The branches, and which one this person works in. Employees are locked to theirs.
      case "list_branches": {
        const rows = await loadBranches();
        return json({ ok: true, branches: rows, role, assigned: role === "admin" ? null : (info.branch ?? null),
          branch: branch || (rows.find((b) => b.is_main) ?? rows[0]).id, locked: role !== "admin" });
      }
      // One product's stock in every branch. body: { id }
      case "list_stock_by_branch": {
        const id = String(body.id ?? "");
        const [{ data: p }, { data: rows, error }] = await Promise.all([
          admin.from("products").select("id,name,stock_count,flavors").eq("id", id).maybeSingle(),
          admin.from("branch_stock").select("variant,branch_id,qty").eq("product_id", id),
        ]);
        if (error) return json({ error: error.message }, 400);
        return json({ ok: true, product: p ? { id: p.id, name: p.name, tracked: p.stock_count !== null,
          variants: (Array.isArray(p.flavors) ? p.flavors : []).filter((f: any) => f && isTracked(f.stock)).map((f: any) => String(variantKey(f))) } : null,
          rows: rows ?? [] });
      }
      // Set one count at this branch (a recount). body: { id, variant?, value, reason? }
      case "set_stock": {
        const { data, error } = await admin.rpc("set_branch_stock", {
          pid: String(body.id), vname: body.variant ?? "", p_branch: branch, val: Math.trunc(Number(body.value)),
          actor, reason: body.reason ? String(body.reason).slice(0, 200) : null,
        });
        if (error) return json({ error: error.message, branch }, 409);
        return json({ ok: true, result: data });
      }
      // Admin only: move stock between branches. body: { id, variant?, from, to, qty, note? }
      case "transfer_stock": {
        if (role !== "admin") return json({ error: "admin_only" }, 403);
        const rows = await loadBranches();
        const a = matchBranch(rows, body.from), b = matchBranch(rows, body.to);
        if (!a || !b) return json({ error: "unknown_branch" }, 400);
        const { data, error } = await admin.rpc("transfer_stock", {
          pid: String(body.id), vname: body.variant ?? "", from_branch: a.id, to_branch: b.id,
          q: Math.trunc(Number(body.qty)), actor, note: body.note ? String(body.note).slice(0, 200) : null,
        });
        if (error) return json({ error: error.message }, 409);
        return json({ ok: true, result: data });
      }
      // Admin only: the numbers of each branch + a check that the totals equal the sum of the branches.
      case "branch_overview": {
        if (role !== "admin") return json({ error: "admin_only" }, 403);
        const [sum, bad] = await Promise.all([admin.rpc("branch_summary"), admin.rpc("stock_reconciliation")]);
        if (sum.error) return json({ error: sum.error.message }, 400);
        return json({ ok: true, branches: sum.data ?? [], mismatches: bad.data ?? [], mismatchCount: (bad.data ?? []).length });
      }
      // Admin only: which branch an employee works in (also saved on their Firebase profile by the Accounts page).
      case "set_staff_branch": {
        if (role !== "admin") return json({ error: "admin_only" }, 403);
        const target = String(body.uid ?? "");
        const rows = await loadBranches();
        const hit = body.branch ? matchBranch(rows, body.branch) : null;
        if (body.branch && !hit) return json({ error: "unknown_branch" }, 400);
        if (!target) return json({ error: "bad_request" }, 400);
        const { error } = await admin.from("staff").update({ branch_id: hit?.id ?? null }).eq("firebase_uid", target);
        if (error) return json({ error: error.message }, 400);
        await audit(actor, hit?.id ?? null, [{ action: "account.branch", entity: "account", entity_id: target,
          summary: `${body.name || target}: assigned to ${hit ? hit.short_name : "no branch (main branch)"}`, detail: { branch: hit?.id ?? null } }]);
        return json({ ok: true });
      }
      // Admin only: the audit trail, newest first. body: { entity?, actorUid?, q?, from?, to?, offset?, limit? }
      case "list_audit": {
        if (role !== "admin") return json({ error: "admin_only" }, 403);
        const lim = Math.min(Math.max(Number(body.limit) || 100, 1), 500);
        const offset = Math.max(0, Number(body.offset) || 0);
        let q = admin.from("audit_log").select("*");
        if (body.entity) q = q.eq("entity", String(body.entity));
        if (body.actorUid) q = q.eq("actor_uid", String(body.actorUid));
        if (body.branch) q = q.eq("branch_id", String(body.branch));
        if (body.from) q = q.gte("at", body.from);
        if (body.to) q = q.lt("at", body.to);
        if (body.q) q = q.ilike("summary", `%${String(body.q).replace(/[%_\\]/g, "\\$&").slice(0, 80)}%`);
        const { data, error } = await q.order("at", { ascending: false }).order("id", { ascending: false }).range(offset, offset + lim - 1);
        if (error) return json({ error: error.message }, 400);
        return json({ ok: true, entries: data ?? [], done: (data ?? []).length < lim });
      }
      default:
        return json({ error: "unknown_action" }, 400);
    }
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
