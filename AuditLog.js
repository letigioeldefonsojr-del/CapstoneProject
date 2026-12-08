// auditlog — Admin page: one searchable list of who changed what.
// Two sources are merged by time: stock/price/refund records (Supabase) and order/account records (Firestore).

import { db } from "./firebase-config.js";
import { collection, getDocs, query, orderBy, limit, where, Timestamp } from "https://www.gstatic.com/firebasejs/10.13.0/firebase-firestore.js";
import { listAudit } from "./SupabaseStore.js?v=20261208a";
import { branchLabel } from "./Branch.js?v=20261208a";

const PAGE = 100;
const $ = (id) => document.getElementById(id);
let rows = [];            // everything loaded, newest first
let sbOffset = 0, sbDone = false;
let fsCursorMs = null, fsDone = false;
let loading = false;

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const AREA_GROUP = { stock: ["stock", "product"], sale: ["sale", "refund"], order: ["order"], account: ["account"] };
const AREA = { stock: "Inventory", product: "Inventory", order: "Orders", sale: "Sales", refund: "Sales", account: "Accounts" };

document.addEventListener("sidebar:ready", (event) => {
  if (event.detail.role !== "admin") { window.location.replace("Dashboard.html"); return; }
  ["audit-area", "audit-branch", "audit-from", "audit-to"].forEach((id) => $(id).addEventListener("change", reload));
  let timer = null;
  $("audit-search").addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(reload, 350); });
  $("audit-more").addEventListener("click", loadMore);
  $("audit-export").addEventListener("click", exportCsv);
  reload();
});

function filters() {
  const from = $("audit-from").value ? new Date($("audit-from").value + "T00:00:00") : null;
  const to = $("audit-to").value ? new Date(new Date($("audit-to").value + "T00:00:00").getTime() + 86400000) : null;
  return { area: $("audit-area").value, branch: $("audit-branch").value, q: $("audit-search").value.trim(), from, to };
}

function reload() {
  rows = []; sbOffset = 0; sbDone = false; fsCursorMs = null; fsDone = false;
  $("audit-body").innerHTML = `<tr><td colspan="5" class="inventory-empty">Loading...</td></tr>`;
  loadMore();
}

async function fetchSupabase(f) {
  if (sbDone) return [];
  if (f.area === "order" || f.area === "account") { sbDone = true; return []; }
  const { entries, done } = await listAudit({
    limit: PAGE, offset: sbOffset, branch: f.branch || undefined, q: f.q || undefined,
    from: f.from, to: f.to
  });
  sbOffset += entries.length; sbDone = done;
  return entries
    .filter((e) => !f.area || AREA_GROUP[f.area]?.includes(e.entity))
    .map((e) => ({
      ms: new Date(e.at).getTime(), who: e.actor_name || e.actor_email || e.actor_uid || "—", role: e.actor_role || "",
      area: AREA[e.entity] || e.entity, text: e.summary, branch: e.branch_id || "", action: e.action
    }));
}

async function fetchFirestore(f) {
  if (fsDone) return [];
  if (f.area === "stock" || f.area === "sale") { fsDone = true; return []; }
  const conds = [];
  if (f.from) conds.push(where("at", ">=", Timestamp.fromDate(f.from)));
  const upper = fsCursorMs ? Math.min(fsCursorMs, f.to ? f.to.getTime() : Infinity) : (f.to ? f.to.getTime() : null);
  if (upper) conds.push(where("at", "<", Timestamp.fromMillis(upper)));
  const snap = await getDocs(query(collection(db, "auditLogs"), ...conds, orderBy("at", "desc"), limit(PAGE)));
  if (snap.size < PAGE) fsDone = true;
  const out = snap.docs.map((d) => d.data()).map((e) => ({
    ms: e.at?.toMillis?.() || 0, who: e.actorName || e.actorEmail || e.actorUid || "—", role: e.actorRole || "",
    area: e.targetType === "account" ? "Accounts" : "Orders", text: e.summary || e.action, branch: e.branch || "", action: e.action
  }));
  if (out.length) fsCursorMs = out[out.length - 1].ms;
  return out;
}

async function loadMore() {
  if (loading) return;
  loading = true;
  $("audit-more").disabled = true;
  const f = filters();
  try {
    const [a, b] = await Promise.all([fetchSupabase(f), fetchFirestore(f)]);
    let incoming = [...a, ...b];
    if (f.q) { const q = f.q.toLowerCase(); incoming = incoming.filter((r) => `${r.who} ${r.text} ${r.action}`.toLowerCase().includes(q)); }
    if (f.branch) incoming = incoming.filter((r) => !r.branch || r.branch === f.branch);
    rows = [...rows, ...incoming].sort((x, y) => y.ms - x.ms);
    render();
  } catch (error) {
    console.error("Couldn't load the audit log:", error);
    $("audit-body").innerHTML = `<tr><td colspan="5" class="inventory-empty">Couldn't load the audit log right now. Make sure the latest stock server is deployed.</td></tr>`;
  } finally {
    loading = false;
    $("audit-more").disabled = false;
  }
}

function render() {
  const body = $("audit-body");
  if (!rows.length) body.innerHTML = `<tr><td colspan="5" class="inventory-empty">Nothing recorded for this filter yet.</td></tr>`;
  else body.innerHTML = rows.map((r) => `<tr>
      <td>${esc(new Date(r.ms).toLocaleString())}</td>
      <td>${esc(r.who)}${r.role ? ` <span class="audit-role">${esc(r.role)}</span>` : ""}</td>
      <td>${esc(r.area)}</td>
      <td>${esc(r.text)}</td>
      <td>${esc(r.branch ? branchLabel(r.branch) : "—")}</td></tr>`).join("");
  $("audit-count").textContent = `${rows.length} record${rows.length === 1 ? "" : "s"} shown`;
  $("audit-more").hidden = sbDone && fsDone;
}

function exportCsv() {
  const cell = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = [["When", "Who", "Role", "Area", "Action", "What happened", "Branch"].map(cell).join(",")];
  rows.forEach((r) => lines.push([new Date(r.ms).toISOString(), r.who, r.role, r.area, r.action, r.text, r.branch].map(cell).join(",")));
  const blob = new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `audit-log-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
