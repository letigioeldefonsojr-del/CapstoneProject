// audit — Writes an append-only record of who changed what (order status, accounts).
// The record goes into the same atomic write as the change itself, so one can't exist without the other.
// Firestore rules forbid editing or deleting these records, and only admins can read them.

import { db, auth } from "./firebase-config.js";
import { collection, doc, addDoc, serverTimestamp } from "https://www.gstatic.com/firebasejs/10.13.0/firebase-firestore.js";

export const AUDIT_COLLECTION = "auditLogs";

let cachedName = "";
export function setAuditActorName(name) { cachedName = String(name || "").slice(0, 80); }

function actorRole() {
  try { return sessionStorage.getItem("almares_role") || "staff"; } catch (e) { return "staff"; }
}

// Builds the record. `entry`: { action, target, targetType, summary, from, to, branch, extra }
export function buildAuditEntry(entry) {
  const user = auth.currentUser;
  return {
    action: String(entry.action || "").slice(0, 60),
    targetType: String(entry.targetType || "order").slice(0, 30),
    target: String(entry.target || "").slice(0, 120),
    summary: String(entry.summary || "").slice(0, 300),
    from: entry.from == null ? null : String(entry.from).slice(0, 60),
    to: entry.to == null ? null : String(entry.to).slice(0, 60),
    branch: entry.branch ? String(entry.branch).slice(0, 40) : null,
    actorUid: user ? user.uid : "",
    actorEmail: user ? (user.email || "") : "",
    actorName: cachedName || (user ? (user.displayName || "") : ""),
    actorRole: actorRole(),
    at: serverTimestamp()
  };
}

// Adds an audit record to a Firestore write batch or transaction (both have .set()).
export function addAudit(writer, entry) {
  writer.set(doc(collection(db, AUDIT_COLLECTION)), buildAuditEntry(entry));
}

// For changes that are not part of a batch (account actions). Never blocks or breaks the action itself.
export async function logAudit(entry) {
  try { await addDoc(collection(db, AUDIT_COLLECTION), buildAuditEntry(entry)); }
  catch (error) { console.error("Couldn't write the audit record:", error); }
}
