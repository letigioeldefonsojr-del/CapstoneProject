// accounts — Admin page: approve, reject, suspend, terminate staff accounts and send the account emails.

import { db, auth, app } from "./firebase-config.js";
import { initializeApp, deleteApp } from "https://www.gstatic.com/firebasejs/10.13.0/firebase-app.js";
import {
  getAuth, createUserWithEmailAndPassword, updateProfile, signOut
} from "https://www.gstatic.com/firebasejs/10.13.0/firebase-auth.js";
import {
  collection, onSnapshot, doc, setDoc, getDoc, getDocs, getCountFromServer, query, where, limit, orderBy, updateDoc, deleteDoc, deleteField, Timestamp, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.13.0/firebase-firestore.js";
import { confirmDialog } from "./ConfirmDialog.js";
import { logAudit, setAuditActorName } from "./Audit.js?v=20261130a";
import { setStaffBranch } from "./SupabaseStore.js?v=20261130a";
import { BRANCHES, MAIN_BRANCH } from "./Branch.js?v=20261130a";
import { listLocks, unlockAccount } from "./LoginAttempts.js?v=20261030d";
import { guardCall } from "./LoginGuard.js?v=20261030d";
import { generateUniqueUsername, isUsernameTaken } from "./UsernameGenerator.js?v=20261030d";

let allAccounts = [];
let currentAdminUid = null;
let roleFilter = "all"; // "all" | "admin" | "employee" | "customer"

let customerDocs = [];       // customers matched by the current search
let customerQuery = "";      // what the admin typed in the search box
let customerTotal = null;    // how many customers exist (one cheap count)
let customerSearching = false;
let customerTimer = null;
let refreshMerge = () => {};

document.addEventListener("sidebar:ready", (event) => {
  if (event.detail.role !== "admin") {
    window.location.replace("Dashboard.html");
    return;
  }
  currentAdminUid = event.detail.user.uid;
  setAuditActorName(event.detail.user.displayName || event.detail.user.email || "");
  loadAccounts();
});

function loadAccounts() {
  const container = document.getElementById("accounts-content");
  container.innerHTML = `<p class="forecast-loading">Loading accounts...</p>`;

  let adminDocs = [];
  let employeeDocs = [];
  let adminLoaded = false;
  let employeeLoaded = false;
  let customerLoaded = true; // customers are searched on demand, not listed

  function mergeAndRender() {
    if (!adminLoaded || !employeeLoaded || !customerLoaded) return; // wait for all three sources before first render
    allAccounts = [...adminDocs, ...employeeDocs, ...customerDocs].sort((a, b) =>
      (a.name || "").localeCompare(b.name || "")
    );
    applyFilterAndRender();
  }
  refreshMerge = mergeAndRender;

  onSnapshot(
    collection(db, "admins"),
    (snap) => {
      adminDocs = snap.docs.map((d) => ({
        id: d.id,
        role: "admin",
        name: d.data().name,
        email: d.data().email,
        username: d.data().username,
        phone: d.data().phone,
        suspendedUntil: d.data().suspendedUntil
      }));
      adminLoaded = true;
      mergeAndRender();
    },
    (error) => {
      console.error("Couldn't load admin accounts:", error);
      container.innerHTML = `<p class="forecast-loading">Couldn't load accounts right now.</p>`;
    }
  );

  onSnapshot(
    collection(db, "employees"),
    (snap) => {
      employeeDocs = snap.docs.map((d) => ({
        id: d.id,
        role: "employee",
        name: d.data().firstName,
        email: d.data().email,
        username: d.data().username,
        phone: d.data().phone,
        suspendedUntil: d.data().suspendedUntil,
        approved: d.data().approved, // false = waiting for an admin to approve
        rejected: d.data().rejected === true, // an admin declined the sign-up
        rejectionReason: d.data().rejectionReason || "",
        isDriver: d.data().isDriver === true, // set by an admin only; drivers see only Orders
        branchId: d.data().branchId || "" // which branch's stock this employee works in (admin sets it)
      }));
      employeeLoaded = true;
      mergeAndRender();
    },
    (error) => {
      console.error("Couldn't load employee accounts:", error);
      container.innerHTML = `<p class="forecast-loading">Couldn't load accounts right now.</p>`;
    }
  );

  getCountFromServer(collection(db, "users"))
    .then((snap) => { customerTotal = snap.data().count; mergeAndRender(); })
    .catch((error) => console.error("Couldn't count customers:", error));
}

function toCustomerAccount(d) {
  const data = d.data();
  return {
    id: d.id,
    role: "customer",
    name: data.fullName,
    email: data.email,
    username: data.mobileNumber || "—",
    phone: data.mobileNumber,
    suspendedUntil: data.suspendedUntil
  };
}

function customerNameVariants(text) {
  const t = text.trim();
  const title = t.toLowerCase().replace(/(^|[\s\-.'])([a-z])/g, (m, sep, ch) => sep + ch.toUpperCase());
  const first = t.charAt(0).toUpperCase() + t.slice(1);
  return [...new Set([t, title, first, t.toUpperCase(), t.toLowerCase()])];
}

async function customerPrefixQuery(field, prefix) {
  const snap = await getDocs(query(
    collection(db, "users"),
    where(field, ">=", prefix),
    where(field, "<=", prefix + "\uf8ff"),
    limit(25)
  ));
  return snap.docs.map(toCustomerAccount);
}

async function loadLatestCustomers() {
  customerQuery = "";
  roleFilter = "customer";
  customerSearching = true;
  rerenderKeepingSearchFocus();
  try {
    const snap = await getDocs(query(collection(db, "users"), orderBy("createdAt", "desc"), limit(25)));
    customerDocs = snap.docs.map(toCustomerAccount);
  } catch (error) {
    console.error("Couldn't load the latest customers:", error);
    customerDocs = [];
  } finally {
    customerSearching = false;
  }
  rerenderKeepingSearchFocus();
}

// Searches by the START of a name or mobile number: a few reads, not the whole list.
async function runCustomerSearch() {
  const text = customerQuery.trim();
  const digits = text.replace(/[\s\-()]/g, "");
  const jobs = [];
  if (/^\+?\d{3,}$/.test(digits)) {
    jobs.push(customerPrefixQuery("mobileNumber", digits));
    if (digits.startsWith("0")) jobs.push(customerPrefixQuery("mobileNumber", "+63" + digits.slice(1)));
  } else if (text.length >= 2) {
    customerNameVariants(text).forEach((v) => jobs.push(customerPrefixQuery("fullName", v)));
  }
  customerSearching = true;
  try {
    const seen = new Map();
    (await Promise.all(jobs)).flat().forEach((c) => { if (!seen.has(c.id)) seen.set(c.id, c); });
    customerDocs = [...seen.values()];
  } catch (error) {
    console.error("Couldn't search customers:", error);
    customerDocs = [];
  } finally {
    customerSearching = false;
  }
  rerenderKeepingSearchFocus();
}

function rerenderKeepingSearchFocus() {
  const before = document.activeElement;
  const wasTyping = before && before.id === "accounts-customer-search";
  const caret = wasTyping ? before.selectionStart : null;
  refreshMerge();
  if (!wasTyping) return;
  const box = document.getElementById("accounts-customer-search");
  if (!box) return;
  box.focus();
  const pos = caret == null ? box.value.length : Math.min(caret, box.value.length);
  box.setSelectionRange(pos, pos);
}

// After suspend / lift / terminate on a customer, refresh the shown matches.
async function refreshCustomers(account, removed = false) {
  if (account.role !== "customer") return;
  if (removed) {
    customerDocs = customerDocs.filter((c) => c.id !== account.id);
    if (customerTotal != null) customerTotal = Math.max(0, customerTotal - 1);
    refreshMerge();
    return;
  }
  await runCustomerSearch();
}

function applyFilterAndRender() {
  const container = document.getElementById("accounts-content");
  container.innerHTML = "";

  const summary = document.createElement("div");
  summary.className = "forecast-summary-grid";
  const suspendedCount = allAccounts.filter((a) => isCurrentlySuspended(a)).length;
  const staffCount = allAccounts.filter((a) => a.role !== "customer").length;
  [
    { value: customerTotal == null ? "…" : staffCount + customerTotal, label: "Total Accounts" },
    { value: allAccounts.filter((a) => a.role === "admin").length, label: "Admins" },
    { value: allAccounts.filter((a) => a.role === "employee").length, label: "Employees" },
    { value: customerTotal == null ? "…" : customerTotal, label: "Customers" },
    { value: suspendedCount, label: "Suspended (shown below)" }
  ].forEach((card) => {
    const el = document.createElement("div");
    el.className = "panel forecast-stat-card";
    el.innerHTML = `<span class="forecast-stat-card__value"></span><span class="forecast-stat-card__label"></span>`;
    el.querySelector(".forecast-stat-card__value").textContent = card.value;
    el.querySelector(".forecast-stat-card__label").textContent = card.label;
    summary.appendChild(el);
  });
  container.appendChild(summary);

  const panel = document.createElement("div");
  panel.className = "panel";
  panel.innerHTML = `
    <div class="feedback-list__header">
      <h3 class="panel__title" style="margin:0;">All Registered Accounts</h3>
      <input type="search" id="accounts-customer-search" class="feedback-sort-select" style="min-width:230px;" placeholder="Find a customer: name or mobile" autocomplete="off">
      <button type="button" class="btn-outline" id="show-latest-customers-btn">Show latest 25 customers</button>
      <button type="button" class="btn-primary" id="add-admin-btn">+ Add New Admin</button>
      <select id="accounts-role-filter" class="feedback-sort-select">
        <option value="all">All roles</option>
        <option value="admin">Admin</option>
        <option value="employee">Employee</option>
        <option value="customer">Customer</option>
      </select>
    </div>
    <div class="accounts-table-scroll">
      <table class="inventory-table accounts-table">
        <thead>
          <tr>
            <th>Name</th>
            <th>Email</th>
            <th>Username</th>
            <th>Role</th>
            <th>Status</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody id="accounts-tbody"></tbody>
      </table>
    </div>
  `;
  container.appendChild(panel);

  const roleFilterSelect = panel.querySelector("#accounts-role-filter");
  roleFilterSelect.value = roleFilter;
  roleFilterSelect.addEventListener("change", (event) => {
    roleFilter = event.target.value;
    applyFilterAndRender();
  });

  panel.querySelector("#add-admin-btn").addEventListener("click", handleAddNewAdmin);
  panel.querySelector("#show-latest-customers-btn").addEventListener("click", loadLatestCustomers);

  const searchBox = panel.querySelector("#accounts-customer-search");
  searchBox.value = customerQuery;
  searchBox.addEventListener("input", () => {
    customerQuery = searchBox.value;
    clearTimeout(customerTimer);
    const text = customerQuery.trim();
    if (!text) { customerDocs = []; rerenderKeepingSearchFocus(); return; }
    customerTimer = setTimeout(runCustomerSearch, 350);
  });

  const tbody = panel.querySelector("#accounts-tbody");
  let visibleAccounts = roleFilter === "all"
    ? allAccounts
    : allAccounts.filter((a) => a.role === roleFilter);
  const searchText = customerQuery.trim().toLowerCase();
  if (searchText) {
    visibleAccounts = visibleAccounts.filter((a) =>
      a.role === "customer" ||
      [a.name, a.email, a.username, a.phone].some((v) => String(v || "").toLowerCase().includes(searchText)));
  }

  if (visibleAccounts.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="inventory-empty">${
      roleFilter === "customer" && !customerQuery.trim()
        ? "Type a name or mobile number above to find a customer, or click Show latest 25 customers."
        : customerSearching ? "Searching…" : "No accounts found."}</td></tr>`;
    return;
  }

  visibleAccounts.forEach((account) => tbody.appendChild(buildAccountRow(account)));
}

function collectionForRole(role) {
  if (role === "admin") return "admins";
  if (role === "employee") return "employees";
  return "users"; // customer
}

function isCurrentlySuspended(account) {
  const millis = account.suspendedUntil?.toMillis?.();
  return millis != null && millis > Date.now();
}

function buildAccountRow(account) {
  const row = document.createElement("tr");
  const isSelf = account.id === currentAdminUid;
  const suspended = isCurrentlySuspended(account);
  const rejectedSignup = account.role === "employee" && account.approved === false && account.rejected;
  const pendingApproval = account.role === "employee" && account.approved === false && !account.rejected;

  row.innerHTML = `
    <td>${escapeHtml(account.name || "(no name)")}</td>
    <td>${escapeHtml(account.email || (account.role === "customer" ? "No email" : "—"))}</td>
    <td>${escapeHtml(account.username || "—")}</td>
    <td><span class="role-pill role-pill--${account.role}">${account.role === "admin" ? "Admin" : account.role === "employee" ? (account.isDriver ? "Rider" : "Employee") : "Customer"}</span></td>
    <td></td>
    <td><div class="accounts-table__actions"></div></td>
  `;

  if (account.role === "employee" && !account.isDriver && account.approved !== false) {
    row.children[3].appendChild(buildBranchPicker(account));
  }

  const statusCell = row.children[4];
  if (pendingApproval) {
    const badge = document.createElement("span");
    badge.className = "stock-badge stock-badge--low";
    badge.textContent = "Pending approval";
    statusCell.appendChild(badge);
  } else if (rejectedSignup) {
    const badge = document.createElement("span");
    badge.className = "stock-badge stock-badge--critical";
    badge.textContent = "Rejected";
    if (account.rejectionReason) badge.title = account.rejectionReason;
    statusCell.appendChild(badge);
  } else if (suspended) {
    const untilDate = account.suspendedUntil.toDate();
    const badge = document.createElement("span");
    badge.className = "stock-badge stock-badge--critical";
    badge.textContent = `Suspended until ${untilDate.toLocaleDateString()}`;
    statusCell.appendChild(badge);
  } else {
    const badge = document.createElement("span");
    badge.className = "stock-badge stock-badge--in";
    badge.textContent = "Active";
    statusCell.appendChild(badge);
  }

  const actionsCell = row.children[5].querySelector(".accounts-table__actions");
  if (isSelf) {
    const note = document.createElement("span");
    note.className = "accounts-table__self-note";
    note.textContent = "This is you";
    actionsCell.appendChild(note);
  } else {
    if (pendingApproval) {
      actionsCell.appendChild(buildActionButton("Approve", "btn-primary", (event) => handleApprove(account, event.currentTarget)));
      actionsCell.appendChild(buildActionButton("Reject", "btn-danger-outline", () => handleReject(account)));
    } else if (rejectedSignup) {
      // A rejected sign-up can still be approved later if the admin changes their mind.
      actionsCell.appendChild(buildActionButton("Approve", "btn-primary", (event) => handleApprove(account, event.currentTarget)));
    } else if (suspended) {
      actionsCell.appendChild(buildActionButton("Lift Suspension", "btn-outline", () => handleLiftSuspension(account)));
    } else {
      actionsCell.appendChild(buildActionButton("Suspend", "btn-outline", () => handleSuspend(account)));
    }
    // Rider/Employee can only be changed once the account is approved.
    if (account.role === "employee" && !pendingApproval && !rejectedSignup) {
      actionsCell.appendChild(buildActionButton(
        account.isDriver ? "Make Employee" : "Make Rider",
        "btn-outline",
        (event) => handleToggleDriver(account, event.currentTarget)
      ));
    }
    // Terminate is only for approved accounts; a pending or rejected sign-up is just approved or rejected.
    if (!pendingApproval && !rejectedSignup) {
      actionsCell.appendChild(buildActionButton("Terminate", "btn-danger-outline", () => handleTerminate(account)));
    }

    checkAndApplyLockStatus(account, statusCell, actionsCell);
  }

  return row;
}

async function checkAndApplyLockStatus(account, statusCell, actionsCell) {
  const identifiers = [account.email, account.username].filter(Boolean);
  if (identifiers.length === 0) return;

  try {
    // The lockout records live on the server now (admins only may ask).
    const locked = await listLocks(identifiers);
    const lockedInfo = locked[0];
    if (!lockedInfo) return; // not locked - nothing to add

    const badge = document.createElement("span");
    badge.className = "stock-badge stock-badge--critical";
    badge.textContent = lockedInfo.permanent
      ? "Locked out"
      : `Locked until ${new Date(lockedInfo.lockedUntilMs).toLocaleTimeString()}`;
    statusCell.appendChild(badge);

    const unlockBtn = buildActionButton("Unlock", "btn-outline", async (event) => {
      const btn = event.currentTarget;
      btn.disabled = true;
      btn.textContent = "Unlocking...";
      try {
        // Clear every record this person could be locked under (email and username).
        await Promise.all(identifiers.map((id) => unlockAccount(id)));
        badge.remove();
        unlockBtn.remove();
      } catch (error) {
        console.error("Couldn't unlock account:", error);
        btn.disabled = false;
        btn.textContent = "Unlock";
      }
    });
    actionsCell.insertBefore(unlockBtn, actionsCell.firstChild);
  } catch (error) {
    console.error("Couldn't check lockout status:", error);
  }
}

// Which branch's stock an employee works in. Saved on the employee's record, and copied to the server so the
// stock functions are locked to it (an employee cannot pick a different branch themselves).
function buildBranchPicker(account) {
  const wrap = document.createElement("div");
  wrap.className = "account-branch";
  const select = document.createElement("select");
  select.className = "account-branch__select";
  select.setAttribute("aria-label", `Branch for ${account.name || "this employee"}`);
  const none = document.createElement("option");
  none.value = "";
  none.textContent = "No branch (uses main)";
  select.appendChild(none);
  BRANCHES.forEach((b) => {
    const o = document.createElement("option");
    o.value = b.id;
    o.textContent = b.short + (b.id === MAIN_BRANCH ? " (main)" : "");
    select.appendChild(o);
  });
  select.value = account.branchId || "";
  select.addEventListener("change", async () => {
    const next = select.value;
    const before = account.branchId || "";
    select.disabled = true;
    try {
      await updateDoc(doc(db, "employees", account.id), next ? { branchId: next } : { branchId: deleteField() });
      let synced = true;
      try { await setStaffBranch(account.id, next || null, account.name || null); } catch (e) { synced = false; console.error("Couldn't copy the branch to the stock server:", e); }
      account.branchId = next;
      logAudit({ action: "account.branch_assigned", targetType: "account", target: account.id, from: before || null, to: next || null, branch: next || null,
        summary: `${account.name || account.email || "Employee"} assigned to ${next ? next : "no branch (main)"}` });
      if (!synced) await confirmDialog("The branch was saved, but the stock server could not be updated right now. It will pick it up within 10 minutes.", { title: "Saved", confirmLabel: "OK" });
    } catch (error) {
      console.error("Couldn't assign the branch:", error);
      select.value = before;
      await confirmDialog("Couldn't save the branch. Please try again.", { title: "Not saved", confirmLabel: "OK" });
    } finally { select.disabled = false; }
  });
  wrap.appendChild(select);
  return wrap;
}

const accountSummary = (a) => a.name || a.email || a.id;

async function handleApprove(account, btn, asDriver = false) {
  const originalLabel = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Approving...";
  try {
    const approval = asDriver ? { approved: true, isDriver: true } : { approved: true };
    // If this sign-up had been rejected earlier, clear that now.
    await updateDoc(doc(db, "employees", account.id), { ...approval, rejected: deleteField(), rejectionReason: deleteField(), rejectedAt: deleteField() });
    logAudit({ action: "account.approved", targetType: "account", target: account.id, to: "approved", summary: `Approved ${accountSummary(account)}` });
    sendAccountActionEmail({ ...account, isDriver: asDriver || account.isDriver }, "approved", "", null);
    // The live listener re-renders the row — nothing else to do.
  } catch (error) {
    console.error("Couldn't approve account:", error);
    btn.disabled = false;
    btn.textContent = originalLabel;
  }
}

async function handleToggleDriver(account, btn) {
  const makeDriver = !account.isDriver;
  const confirmed = await confirmDialog(
    makeDriver
      ? `Make ${account.name || "this employee"} a Rider? They will only be able to see Orders and update deliveries.`
      : `Make ${account.name || "this rider"} a regular employee again? They will get full employee access.`,
    { title: makeDriver ? "Make Rider?" : "Make regular employee?", confirmLabel: makeDriver ? "Make Rider" : "Confirm" }
  );
  if (!confirmed) return;

  const originalLabel = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Saving...";
  try {
    await updateDoc(doc(db, "employees", account.id), { isDriver: makeDriver });
    logAudit({ action: "account.role_changed", targetType: "account", target: account.id, from: makeDriver ? "employee" : "rider", to: makeDriver ? "rider" : "employee", summary: `${accountSummary(account)} is now ${makeDriver ? "a Rider" : "an Employee"}` });
  } catch (error) {
    console.error("Couldn't change driver status:", error);
    btn.disabled = false;
    btn.textContent = originalLabel;
  }
}

function buildActionButton(label, className, onClick) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = className;
  btn.textContent = label;
  btn.addEventListener("click", onClick);
  return btn;
}

// ---- Suspend (asks for a number of days + a reason via a small custom modal) ----
const PRESET_REASONS = [
  "Policy violation",
  "Suspicious activity",
  "Repeated complaints",
  "Fraudulent activity",
  "Non-payment / billing issue",
  "Other (please specify)"
];

function buildReasonFieldHtml(idPrefix, reasons = PRESET_REASONS) {
  return `
    <div class="form-field" style="margin-top: 14px;">
      <label>Reason</label>
      <div id="${idPrefix}-reason-group" role="radiogroup" style="display:flex;flex-direction:column;gap:8px;margin-top:6px;">
        ${reasons.map((r, i) => `
          <label style="display:flex;align-items:center;gap:8px;font-weight:400;cursor:pointer;">
            <input type="radio" name="${idPrefix}-reason" value="${escapeHtml(r)}" ${i === 0 ? "checked" : ""} style="width:auto;margin:0;">
            <span>${escapeHtml(r)}</span>
          </label>`).join("")}
      </div>
    </div>
    <div class="form-field" id="${idPrefix}-reason-custom-field" hidden>
      <label for="${idPrefix}-reason-custom">Specify reason</label>
      <textarea id="${idPrefix}-reason-custom" rows="2" placeholder="Describe the reason"></textarea>
    </div>
  `;
}

function wireReasonField(overlay, idPrefix) {
  const customField = overlay.querySelector(`#${idPrefix}-reason-custom-field`);
  overlay.querySelectorAll(`input[name="${idPrefix}-reason"]`).forEach((radio) => {
    radio.addEventListener("change", () => {
      customField.hidden = getRadioValue(overlay, idPrefix) !== "Other (please specify)";
    });
  });
}

function getRadioValue(overlay, idPrefix) {
  const checked = overlay.querySelector(`input[name="${idPrefix}-reason"]:checked`);
  return checked ? checked.value : "";
}

function getSelectedReason(overlay, idPrefix) {
  const value = getRadioValue(overlay, idPrefix);
  if (value === "Other (please specify)") {
    return overlay.querySelector(`#${idPrefix}-reason-custom`).value.trim();
  }
  return value;
}

function generateTempPassword() {
  const letters = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz";
  const digits = "23456789";
  const symbols = "!@#$%^&*-_=+";
  const allChars = letters + digits + symbols;

  let result = "";
  result += letters[Math.floor(Math.random() * letters.length)];
  result += digits[Math.floor(Math.random() * digits.length)];
  result += symbols[Math.floor(Math.random() * symbols.length)];

  for (let i = result.length; i < 12; i++) {
    result += allChars[Math.floor(Math.random() * allChars.length)];
  }

  return result.split("").sort(() => Math.random() - 0.5).join("");
}

function handleAddNewAdmin() {
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  const tempPassword = generateTempPassword();

  overlay.innerHTML = `
    <div class="modal">
      <div class="modal__header">
        <h3>Add New Admin</h3>
        <button type="button" class="modal__close" aria-label="Close">
          <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path d="M6 6L18 18M18 6L6 18" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
        </button>
      </div>
      <div class="modal__body">
        <div class="form-field">
          <label for="new-admin-name">Full name</label>
          <input type="text" id="new-admin-name" placeholder="Enter their full name">
        </div>
        <div class="form-field" style="margin-top: 12px;">
          <label for="new-admin-email">Email</label>
          <input type="email" id="new-admin-email" placeholder="Enter their email">
        </div>
        <div class="form-field" style="margin-top: 12px;">
          <label for="new-admin-username">Username</label>
          <input type="text" id="new-admin-username" placeholder="Auto-filled from their name — edit if you like">
        </div>
        <div class="form-field" style="margin-top: 12px;">
          <label for="new-admin-temp-password">Temporary password</label>
          <input type="text" id="new-admin-temp-password" value="${tempPassword}">
          <p style="font-size:11.5px; color:var(--muted); margin:4px 0 0;">Auto-generated — share this with them so they can log in, and ask them to change it right away. Editable if you'd rather set your own.</p>
        </div>
        <p class="form-status" id="new-admin-status" hidden></p>
      </div>
      <div class="modal__footer">
        <button type="button" class="btn-outline" data-action="cancel">Cancel</button>
        <button type="button" class="btn-primary" data-action="confirm">Create Admin Account</button>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);
  const nameInput = overlay.querySelector("#new-admin-name");
  const usernameInput = overlay.querySelector("#new-admin-username");
  const statusEl = overlay.querySelector("#new-admin-status");
  nameInput.focus();

  let usernameManuallyEdited = false;
  usernameInput.addEventListener("input", () => { usernameManuallyEdited = true; });
  nameInput.addEventListener("blur", async () => {
    if (usernameManuallyEdited || !nameInput.value.trim()) return;
    usernameInput.value = await generateUniqueUsername(nameInput.value.trim(), 0);
  });

  function close() { overlay.remove(); }
  overlay.querySelector(".modal__close").addEventListener("click", close);
  overlay.querySelector('[data-action="cancel"]').addEventListener("click", close);
  overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });

  overlay.querySelector('[data-action="confirm"]').addEventListener("click", async (event) => {
    const name = nameInput.value.trim();
    const email = overlay.querySelector("#new-admin-email").value.trim();
    const username = usernameInput.value.trim();
    const password = overlay.querySelector("#new-admin-temp-password").value;

    if (!name || !email || !username || !password) {
      statusEl.textContent = "Fill in every field.";
      statusEl.dataset.kind = "error";
      statusEl.hidden = false;
      return;
    }
    if (password.length < 8) {
      statusEl.textContent = "Password must be at least 8 characters.";
      statusEl.dataset.kind = "error";
      statusEl.hidden = false;
      return;
    }

    const btn = event.currentTarget;
    btn.disabled = true;
    btn.textContent = "Creating...";

    const secondaryApp = initializeApp(app.options, `AddAdmin-${Date.now()}`);
    const secondaryAuth = getAuth(secondaryApp);

    try {
      if (await isUsernameTaken(username)) {
        statusEl.textContent = "That username is already taken. Try a different one.";
        statusEl.dataset.kind = "error";
        statusEl.hidden = false;
        return;
      }

      const result = await createUserWithEmailAndPassword(secondaryAuth, email, password);
      const newUid = result.user.uid;

      await updateProfile(result.user, { displayName: name });

      await setDoc(doc(db, "admins", newUid), {
        name,
        email,
        username,
        role: "admin",
        emailVerified: false,
        createdAt: serverTimestamp()
      });

      await signOut(secondaryAuth);

      close();
    } catch (error) {
      console.error("Couldn't create admin account:", error);
      statusEl.textContent = error.code === "auth/email-already-in-use"
        ? "That email is already registered."
        : error.code === "auth/password-does-not-meet-requirements"
          ? "Password must include a special character (like ! @ # $ %), not just letters and numbers."
          : "Something went wrong. Please try again.";
      statusEl.dataset.kind = "error";
      statusEl.hidden = false;
      btn.disabled = false;
      btn.textContent = "Create Admin Account";
    } finally {
      await deleteApp(secondaryApp);
    }
  });
}

function handleSuspend(account) {
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal">
      <div class="modal__header">
        <h3>Suspend ${escapeHtml(account.name || "this account")}?</h3>
        <button type="button" class="modal__close" aria-label="Close">
          <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path d="M6 6L18 18M18 6L6 18" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
        </button>
      </div>
      <div class="modal__body">
        <p class="confirm-dialog__message">${account.role === "customer"
          ? "They won't be able to log in on the mobile app (any sign-in method) until the suspension ends."
          : "They won't be able to log in until the suspension ends."}</p>
        <div class="form-field" style="margin-top: 14px;">
          <label for="suspend-days-input">Number of days</label>
          <input type="number" id="suspend-days-input" min="1" step="1" value="7">
        </div>
        ${buildReasonFieldHtml("suspend")}
        <p class="form-status" id="suspend-status" hidden></p>
      </div>
      <div class="modal__footer">
        <button type="button" class="btn-outline" data-action="cancel">Cancel</button>
        <button type="button" class="btn-danger-outline" data-action="confirm">Suspend Account</button>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);
  const daysInput = overlay.querySelector("#suspend-days-input");
  const statusEl = overlay.querySelector("#suspend-status");
  wireReasonField(overlay, "suspend");
  daysInput.focus();

  function close() { overlay.remove(); }
  overlay.querySelector(".modal__close").addEventListener("click", close);
  overlay.querySelector('[data-action="cancel"]').addEventListener("click", close);
  overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });

  overlay.querySelector('[data-action="confirm"]').addEventListener("click", async (event) => {
    const days = parseInt(daysInput.value, 10);
    if (!Number.isFinite(days) || days < 1) {
      statusEl.textContent = "Enter a valid number of days (1 or more).";
      statusEl.dataset.kind = "error";
      statusEl.hidden = false;
      return;
    }

    const reason = getSelectedReason(overlay, "suspend");
    if (!reason) {
      statusEl.textContent = "Enter a reason.";
      statusEl.dataset.kind = "error";
      statusEl.hidden = false;
      return;
    }

    const btn = event.currentTarget;
    btn.disabled = true;
    btn.textContent = "Suspending...";

    try {
      const untilDate = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
      const suspendedUntil = Timestamp.fromDate(untilDate);
      await updateDoc(doc(db, collectionForRole(account.role), account.id), {
        suspendedUntil,
        suspensionReason: reason
      });
      logAudit({ action: "account.suspended", targetType: "account", target: account.id, to: untilDate.toISOString().slice(0, 10), summary: `Suspended ${accountSummary(account)} until ${untilDate.toLocaleDateString()}: ${reason}` });
      await sendAccountActionEmail(account, "suspended", reason, untilDate);
      await refreshCustomers(account);
      close();
    } catch (error) {
      console.error("Couldn't suspend account:", error);
      statusEl.textContent = "Something went wrong. Please try again.";
      statusEl.dataset.kind = "error";
      statusEl.hidden = false;
      btn.disabled = false;
      btn.textContent = "Suspend Account";
    }
  });
}

async function handleLiftSuspension(account) {
  const confirmed = await confirmDialog(
    `Lift the suspension on ${account.name || "this account"}? They'll be able to log in again immediately.`,
    { title: "Lift suspension?", confirmLabel: "Lift Suspension" }
  );
  if (!confirmed) return;

  try {
    await updateDoc(doc(db, collectionForRole(account.role), account.id), {
      suspendedUntil: deleteField()
    });
    logAudit({ action: "account.suspension_lifted", targetType: "account", target: account.id, summary: `Lifted the suspension on ${accountSummary(account)}` });
    await refreshCustomers(account);
  } catch (error) {
    console.error("Couldn't lift suspension:", error);
  }
}

const REJECT_REASONS = [
  "Not an employee of the store",
  "Incomplete or incorrect details",
  "Duplicate sign-up request",
  "Other (please specify)"
];

function handleReject(account) {
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal">
      <div class="modal__header">
        <h3>Reject ${escapeHtml(account.name || "this sign-up")}?</h3>
        <button type="button" class="modal__close" aria-label="Close">
          <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path d="M6 6L18 18M18 6L6 18" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
        </button>
      </div>
      <div class="modal__body">
        <p class="confirm-dialog__message">They won't be able to log in. When they try, they'll see that their request was not approved, with the reason below. You can still approve it later.</p>
        ${buildReasonFieldHtml("reject", REJECT_REASONS)}
        <p class="form-status" id="reject-status" hidden></p>
      </div>
      <div class="modal__footer">
        <button type="button" class="btn-outline" data-action="cancel">Cancel</button>
        <button type="button" class="btn-danger-outline" data-action="confirm">Reject</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  const statusEl = overlay.querySelector("#reject-status");
  wireReasonField(overlay, "reject");

  function close() { overlay.remove(); }
  overlay.querySelector(".modal__close").addEventListener("click", close);
  overlay.querySelector('[data-action="cancel"]').addEventListener("click", close);
  overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });

  overlay.querySelector('[data-action="confirm"]').addEventListener("click", async (event) => {
    const reason = getSelectedReason(overlay, "reject");
    if (!reason) {
      statusEl.textContent = "Enter a reason.";
      statusEl.dataset.kind = "error";
      statusEl.hidden = false;
      return;
    }
    const btn = event.currentTarget;
    btn.disabled = true;
    btn.textContent = "Rejecting...";
    try {
      await updateDoc(doc(db, "employees", account.id), {
        rejected: true,
        rejectionReason: reason,
        rejectedAt: serverTimestamp()
      });
      logAudit({ action: "account.rejected", targetType: "account", target: account.id, summary: `Rejected the sign-up of ${accountSummary(account)}: ${reason}` });
      // Tell them by email too; a failure here never undoes the rejection.
      sendAccountActionEmail(account, "rejected", reason, null);
      close();
    } catch (error) {
      console.error("Couldn't reject sign-up:", error);
      statusEl.textContent = "Something went wrong. Please try again.";
      statusEl.dataset.kind = "error";
      statusEl.hidden = false;
      btn.disabled = false;
      btn.textContent = "Reject";
    }
  });
}

function handleTerminate(account) {
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal">
      <div class="modal__header">
        <h3>Terminate ${escapeHtml(account.name || "this account")}?</h3>
        <button type="button" class="modal__close" aria-label="Close">
          <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path d="M6 6L18 18M18 6L6 18" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
        </button>
      </div>
      <div class="modal__body">
        <p class="confirm-dialog__message">Their profile will be permanently deleted and they'll be signed out immediately if currently logged in. This can't be undone.</p>
        ${buildReasonFieldHtml("terminate")}
        <p class="form-status" id="terminate-status" hidden></p>
      </div>
      <div class="modal__footer">
        <button type="button" class="btn-outline" data-action="cancel">Cancel</button>
        <button type="button" class="btn-danger-outline" data-action="confirm">Terminate</button>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);
  const statusEl = overlay.querySelector("#terminate-status");
  wireReasonField(overlay, "terminate");

  function close() { overlay.remove(); }
  overlay.querySelector(".modal__close").addEventListener("click", close);
  overlay.querySelector('[data-action="cancel"]').addEventListener("click", close);
  overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });

  overlay.querySelector('[data-action="confirm"]').addEventListener("click", async (event) => {
    const reason = getSelectedReason(overlay, "terminate");
    if (!reason) {
      statusEl.textContent = "Enter a reason.";
      statusEl.dataset.kind = "error";
      statusEl.hidden = false;
      return;
    }

    const btn = event.currentTarget;
    btn.disabled = true;
    btn.textContent = "Terminating...";

    try {
      await sendAccountActionEmail(account, "terminated", reason, null);
      await deleteDoc(doc(db, collectionForRole(account.role), account.id));
      logAudit({ action: "account.terminated", targetType: "account", target: account.id, from: account.role, summary: `Terminated ${accountSummary(account)} (${account.role}): ${reason}` });
      await refreshCustomers(account, true);
      close();
    } catch (error) {
      console.error("Couldn't terminate account:", error);
      statusEl.textContent = "Something went wrong. Please try again.";
      statusEl.dataset.kind = "error";
      statusEl.hidden = false;
      btn.disabled = false;
      btn.textContent = "Terminate";
    }
  });
}

const ACCOUNT_EMAIL_TEMPLATE_ID = "template_mu3ud2r";
const EMAILJS_SERVICE_ID = "service_mmg4ncm"; // same service as the OTP emails — only the template differs

async function sendAccountActionEmail(account, action, reason, untilDate) {
  if (!account.email) {
    console.warn("No email on file — skipping account action notification.");
    return;
  }

  try {
    if (!window.emailjs) throw new Error("EmailJS SDK not loaded");
    window.emailjs.init({ publicKey: "D66Nq0gpzysnBwvyP" });

    const label = action === "approved" ? "Approved" : action === "suspended" ? "Suspended" : action === "rejected" ? "Rejected" : "Terminated";
    // A ready-made sentence for each case, so one template reads right for all of them.
    const message = action === "approved"
      ? `Good news! Your Almares 328 ${account.isDriver ? "rider" : "employee"} account has been approved. You can log in now.`
      : action === "suspended"
      ? (untilDate ? `Your Almares 328 account has been suspended until ${untilDate.toLocaleDateString()}.` : "Your Almares 328 account has been suspended.")
      : action === "rejected"
        ? "Your request for an Almares 328 account was not approved."
        : "Your Almares 328 account has been terminated.";
    const person = account.name || "";

    // Both the old and the new variable names are sent, so either version of the template fills in.
    await window.emailjs.send(EMAILJS_SERVICE_ID, ACCOUNT_EMAIL_TEMPLATE_ID, {
      to_email: account.email,
      email: account.email,
      to_name: person,
      name: person,
      action: label,
      message,
      detail_label: action === "approved" ? "Username" : "Reason",
      detail_value: action === "approved" ? (account.username || "-") : (reason || "-"),
      reason,
      login_url: "https://capstoneproject-403.pages.dev/EmployeeLogin",
      button_display: action === "approved" ? "block" : "none", // the Log in button only shows on approval emails
      until_date: untilDate ? untilDate.toLocaleDateString() : ""
    });
    console.info(`Account email (${label}) sent to ${account.email}`);
  } catch (error) {
    console.error("Couldn't send account action email:", error?.status, error?.text || error);
  }
}

function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML;
}


// ---- One-time staff registration code: shown for 15 seconds, works for one sign-up ----
const STAFF_CODE_SHOW_SECONDS = 15;

async function handleGenerateStaffCode(button) {
  button.disabled = true;
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal staffcode-modal">
      <div class="modal__header"><h3>Staff registration code</h3></div>
      <div class="modal__body">
        <p class="staffcode-note" id="staffcode-note">Making a new code...</p>
        <div class="staffcode-code" id="staffcode-code">······</div>
        <div class="staffcode-bar"><span id="staffcode-bar"></span></div>
        <p class="staffcode-hint" id="staffcode-hint"></p>
      </div>
      <div class="modal__footer"><button type="button" class="btn-primary" id="staffcode-done">Done</button></div>
    </div>`;
  document.body.appendChild(overlay);
  const codeEl = overlay.querySelector("#staffcode-code");
  const noteEl = overlay.querySelector("#staffcode-note");
  const hintEl = overlay.querySelector("#staffcode-hint");
  const barEl = overlay.querySelector("#staffcode-bar");
  let timer = null;
  const close = () => { clearInterval(timer); codeEl.textContent = ""; overlay.remove(); button.disabled = false; };
  overlay.querySelector("#staffcode-done").addEventListener("click", close);

  try {
    const result = await guardCall("staff_code_generate", {}, { signedIn: true });
    codeEl.textContent = result.code;
    noteEl.textContent = "Give this code to the new staff member. It works for ONE registration only.";
    let left = STAFF_CODE_SHOW_SECONDS;
    const tick = () => {
      hintEl.textContent = `This code hides in ${left}s. If you miss it, generate a new one.`;
      barEl.style.width = `${(left / STAFF_CODE_SHOW_SECONDS) * 100}%`;
      if (left <= 0) {
        codeEl.textContent = "Hidden";
        hintEl.textContent = "The code is hidden. It stays valid for 15 minutes until it is used.";
        clearInterval(timer);
        return;
      }
      left -= 1;
    };
    tick();
    timer = setInterval(tick, 1000);
  } catch (error) {
    console.error("Couldn't make a staff code:", error);
    codeEl.textContent = "—";
    noteEl.textContent = String(error?.message) === "slow_down"
      ? "Too many codes in a short time. Wait a moment and try again."
      : "Couldn't make a staff code. Check your connection and try again.";
  }
}
