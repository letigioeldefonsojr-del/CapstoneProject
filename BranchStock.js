// branchstock — Admin tool on the Inventory page: see stock per branch, recount one branch, move stock between branches.
// It builds its own window, so the Inventory page only has to load this file.

import * as SB from "./SupabaseStore.js?v=20261130a";
import { BRANCHES, branchLabel } from "./Branch.js?v=20261130a";
import { confirmDialog } from "./ConfirmDialog.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
let overlay = null;

document.addEventListener("sidebar:ready", (event) => {
  if (event.detail.role !== "admin") return;
  const bar = document.querySelector(".shared-toolbar");
  if (!bar || document.getElementById("branch-stock-btn")) return;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.id = "branch-stock-btn";
  btn.className = "btn-outline";
  btn.textContent = "Branch Stock";
  btn.addEventListener("click", open);
  bar.appendChild(btn);
});

function build() {
  overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.hidden = true;
  overlay.innerHTML = `
    <div class="modal modal--wide">
      <div class="modal__header">
        <h3>Stock by Branch</h3>
        <button type="button" class="modal__close" data-close aria-label="Close">&times;</button>
      </div>
      <div class="modal__body bs-body">
        <div id="bs-overview" class="bs-overview"></div>
        <div id="bs-check" class="bs-check"></div>
        <h4 class="bs-h">Find a product</h4>
        <input type="search" id="bs-search" class="bs-search" placeholder="Search a product name or barcode" autocomplete="off">
        <div id="bs-results" class="bs-results"></div>
        <div id="bs-detail" class="bs-detail"></div>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  overlay.addEventListener("click", (e) => { if (e.target === overlay || e.target.closest("[data-close]")) close(); });
  let timer = null;
  overlay.querySelector("#bs-search").addEventListener("input", (e) => {
    clearTimeout(timer);
    timer = setTimeout(() => search(e.target.value.trim()), 300);
  });
}

function close() { overlay.hidden = true; }

async function open() {
  if (!overlay) build();
  overlay.hidden = false;
  await loadOverview();
}

async function loadOverview() {
  const box = overlay.querySelector("#bs-overview");
  box.innerHTML = `<p class="forecast-loading">Loading...</p>`;
  try {
    const data = await SB.branchOverview();
    box.innerHTML = `<table class="audit-table"><thead><tr><th>Branch</th><th>Products stocked</th><th>Units</th><th>Out of stock</th><th>Low stock</th></tr></thead><tbody>${
      data.branches.map((b) => `<tr><td>${esc(b.name)}</td><td>${b.products_stocked}</td><td>${b.units}</td><td>${b.out_of_stock}</td><td>${b.low_stock}</td></tr>`).join("")
    }</tbody></table>`;
    overlay.querySelector("#bs-check").innerHTML = data.mismatchCount
      ? `<p class="bs-warn">${data.mismatchCount} product count${data.mismatchCount === 1 ? "" : "s"} where the all-branch total differs from the sum of the branches. Recount them below.</p>`
      : `<p class="bs-ok">Check passed: every product's total equals the sum of its three branches.</p>`;
  } catch (error) {
    console.error(error);
    box.innerHTML = `<p class="forecast-loading">Couldn't load branch totals. Run the branch SQL and redeploy the stock server first.</p>`;
  }
}

async function search(term) {
  const out = overlay.querySelector("#bs-results");
  if (term.length < 2) { out.innerHTML = ""; return; }
  try {
    const list = await SB.searchProducts(term, 12);
    out.innerHTML = list.length
      ? list.map((p) => `<button type="button" class="bs-pick" data-id="${esc(p.id)}">${esc(p.name)}</button>`).join("")
      : `<p class="bs-none">No product found.</p>`;
    out.querySelectorAll(".bs-pick").forEach((b) => b.addEventListener("click", () => showProduct(b.dataset.id)));
  } catch (error) { console.error(error); out.innerHTML = `<p class="bs-none">Search failed.</p>`; }
}

async function showProduct(id) {
  const box = overlay.querySelector("#bs-detail");
  box.innerHTML = `<p class="forecast-loading">Loading...</p>`;
  try {
    const { product, rows } = await SB.listStockByBranch(id);
    if (!product) { box.innerHTML = `<p class="bs-none">Product not found.</p>`; return; }
    const variants = product.variants.length ? product.variants : [""];
    const qty = (variant, branch) => (rows.find((r) => (r.variant || "") === variant && r.branch_id === branch) || {}).qty ?? 0;
    box.innerHTML = `<h4 class="bs-h">${esc(product.name)}</h4>
      <table class="audit-table"><thead><tr><th>${product.variants.length ? "Variant" : "Item"}</th>${BRANCHES.map((b) => `<th>${esc(b.short)}</th>`).join("")}<th>Total</th><th></th></tr></thead><tbody>${
        variants.map((v) => {
          const vals = BRANCHES.map((b) => qty(v, b.id));
          return `<tr data-variant="${esc(v)}"><td>${esc(v || product.name)}</td>${vals.map((n, i) =>
            `<td><input type="number" min="0" class="bs-qty" data-branch="${BRANCHES[i].id}" value="${n}" data-orig="${n}"></td>`).join("")}
            <td>${vals.reduce((a, b) => a + b, 0)}</td>
            <td class="bs-actions"><button type="button" class="btn-outline bs-save">Save counts</button> <button type="button" class="btn-outline bs-move">Transfer</button></td></tr>`;
        }).join("")}</tbody></table>
      <p class="bs-note">Saving a count records a recount for that branch only. Use Transfer to move units from one branch to another.</p>`;
    box.querySelectorAll("tr[data-variant]").forEach((tr) => {
      const variant = tr.dataset.variant;
      tr.querySelector(".bs-save").addEventListener("click", async (e) => {
        const btn = e.currentTarget;
        const changed = [...tr.querySelectorAll(".bs-qty")].filter((i) => i.value !== i.dataset.orig);
        if (!changed.length) return;
        btn.disabled = true;
        try {
          for (const i of changed) {
            const n = Math.trunc(Number(i.value));
            if (!(n >= 0)) throw new Error("Counts can't be negative.");
            await SB.setStock(id, variant, n, "Recount (Branch Stock)", i.dataset.branch);
          }
          await showProduct(id); await loadOverview();
        } catch (err) {
          await confirmDialog(String(err.message || err), { title: "Not saved", confirmLabel: "OK" });
          btn.disabled = false;
        }
      });
      tr.querySelector(".bs-move").addEventListener("click", () => transferDialog(id, product.name, variant, (b) => qty(variant, b)));
    });
  } catch (error) { console.error(error); box.innerHTML = `<p class="bs-none">Couldn't load this product.</p>`; }
}

function transferDialog(id, name, variant, have) {
  const wrap = document.createElement("div");
  wrap.className = "modal-overlay";
  const opts = BRANCHES.map((b) => `<option value="${b.id}">${esc(b.name)}</option>`).join("");
  wrap.innerHTML = `<div class="modal"><div class="modal__header"><h3>Transfer stock</h3><button type="button" class="modal__close" data-x aria-label="Close">&times;</button></div>
    <div class="modal__body bs-form">
      <p><strong>${esc(name)}${variant ? " · " + esc(variant) : ""}</strong></p>
      <label>From<select id="t-from">${opts}</select></label>
      <label>To<select id="t-to">${opts}</select></label>
      <label>Quantity<input type="number" id="t-qty" min="1" value="1"></label>
      <label>Note (optional)<input type="text" id="t-note" maxlength="120"></label>
      <p id="t-msg" class="bs-note"></p>
      <div class="bs-actions"><button type="button" class="btn-outline" data-x>Cancel</button> <button type="button" class="btn-primary" id="t-go">Transfer</button></div>
    </div>`;
  document.body.appendChild(wrap);
  const $ = (s) => wrap.querySelector(s);
  $("#t-to").selectedIndex = 1;
  const hint = () => { $("#t-msg").textContent = `${branchLabel($("#t-from").value)} has ${have($("#t-from").value)} in stock.`; };
  $("#t-from").addEventListener("change", hint); hint();
  wrap.addEventListener("click", (e) => { if (e.target === wrap || e.target.closest("[data-x]")) wrap.remove(); });
  $("#t-go").addEventListener("click", async () => {
    const from = $("#t-from").value, to = $("#t-to").value, qty = Math.trunc(Number($("#t-qty").value));
    if (from === to) { $("#t-msg").textContent = "Pick two different branches."; return; }
    if (!(qty >= 1)) { $("#t-msg").textContent = "Enter a quantity of 1 or more."; return; }
    $("#t-go").disabled = true;
    try {
      await SB.transferStock({ id, variant, from, to, qty, note: $("#t-note").value.trim() });
      wrap.remove();
      await showProduct(id); await loadOverview();
    } catch (err) {
      $("#t-msg").textContent = err.code === "insufficient_stock" || /insufficient|not enough/i.test(String(err.message)) ? `${branchLabel(from)} doesn't have ${qty} to move.` : (err.message || "Couldn't transfer.");
      $("#t-go").disabled = false;
    }
  });
}
