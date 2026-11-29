// branch — Which branch this person works in. Stock is kept separately for each branch.
//
// Admins can switch branch (the choice is remembered on this device). An employee is locked to the branch an
// admin assigned on the Accounts page; the SERVER enforces that, so the page never has to be trusted for it.

export const BRANCHES = [
  { id: "balete", name: "Balete Relocation Site, Batangas City", short: "Balete", delivery: true },
  { id: "banaba", name: "Banaba East, Batangas City", short: "Banaba East", delivery: false },
  { id: "balagtas", name: "Balagtas, Batangas City", short: "Balagtas", delivery: false }
];
export const MAIN_BRANCH = "balete";

const ADMIN_KEY = "almares_admin_branch";
const INFO_KEY = "almares_branch_info";

export const branchById = (id) => BRANCHES.find((b) => b.id === id) || null;
export const branchLabel = (id) => (branchById(id) || { short: id || "—" }).short;

const isAdminSession = () => {
  try { return sessionStorage.getItem("almares_role") === "admin"; } catch (e) { return false; }
};

// What the pages send to the server. Employees send nothing: the server uses their assigned branch.
export function branchParam() {
  if (!isAdminSession()) return undefined;
  try {
    const saved = localStorage.getItem(ADMIN_KEY);
    return branchById(saved) ? saved : undefined;
  } catch (e) { return undefined; }
}

// The branch shown to the person right now (admin: their choice; employee: what the server said).
export function activeBranchId() {
  if (isAdminSession()) return branchParam() || MAIN_BRANCH;
  try {
    const info = JSON.parse(sessionStorage.getItem(INFO_KEY) || "null");
    if (info && branchById(info.branch)) return info.branch;
  } catch (e) { /* none saved */ }
  return MAIN_BRANCH;
}

export function rememberBranchInfo(info) {
  try { sessionStorage.setItem(INFO_KEY, JSON.stringify(info)); } catch (e) { /* fine */ }
}
export function savedBranchInfo() {
  try { return JSON.parse(sessionStorage.getItem(INFO_KEY) || "null"); } catch (e) { return null; }
}

// Admin only. Reloads the page so every number on it is that branch's.
export function chooseBranch(id) {
  if (!branchById(id)) return;
  try { localStorage.setItem(ADMIN_KEY, id); } catch (e) { /* fine */ }
  window.location.reload();
}

export function forgetBranchChoice() {
  try { sessionStorage.removeItem(INFO_KEY); } catch (e) { /* fine */ }
}
