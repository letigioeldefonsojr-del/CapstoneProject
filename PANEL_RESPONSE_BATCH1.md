# Panel comments, batch 1: what changed and how to show it

## Deploy order (do these in this order)
1. Supabase SQL editor: run `supabase/14_branches_and_audit.sql` (safe to run twice). Optional demo: `supabase/15_demo_branch_inventory.sql`.
2. Redeploy the Edge Function `store-api` from `supabase/functions/store-api/index.ts` (and `login-guard` if not done yet).
3. Firebase console, Firestore rules: paste `firestore.rules` and Publish.
4. Push the website files, then Ctrl+Shift+R.
5. Accounts page: set each employee's branch.
6. All current stock starts in Balete. Use Inventory > Branch Stock to recount or transfer stock to Banaba East and Balagtas.

## Comment by comment
| # | Comment | What was done | How to show it |
|---|---|---|---|
| 1 | Retail vs wholesale UI | Product window now shows Retail and Wholesale cards side by side: price, minimum 6 pcs, saving per piece and percent, highlight of what applies, "Set quantity to N pcs" button | Open a product with a wholesale price, change quantity 5 to 6 to 7 |
| 2 | "In-Person" wording | Now "In-Store Purchase" (Sales page, stat card "In-Store Sales") | Sales page |
| 3 | Status terms | Pending, Confirmed, Preparing, Ready for Pickup, Picked Up, Out for Delivery, Delivered on admin site and storefront. "Yes, Picked Up" is gone ("Confirm Pickup") | Orders page, My orders |
| 4 | Ordering workflow | Cart and checkout show the 4 steps; checkout has a Review card; pick-up checks the chosen branch's stock before confirming | Place a pick-up order |
| 5 | Inventory per branch | `branch_stock` table is the source of truth, 3 branches. Employees are locked to their assigned branch by the server. Admin switches branch in the sidebar. Inventory > Branch Stock shows all three, recount and transfer. Built-in check: every total equals the sum of branches | Run `15_demo_branch_inventory.sql` (7-step table), or sell at Banaba and watch only Banaba drop |
| 6 | Two riders, one delivery | Claiming is one atomic transaction and Firestore rules refuse a claim when a rider already holds it. The second rider sees "Taken by <name>"; only the rider who holds it can finish it | Two rider accounts, tap Start Delivery together |
| 7 | Rider tracking | One timer sends every 30 s (not tied to GPS callbacks). Offline: nothing queued, a warning bar shows, newest position sent the moment the connection returns. Admin sees Live (to 70 s), Delayed (to 3 min), Connection lost with the last known position. Evidence: `window.__locationSends` in the rider's console | Rider phone: switch airplane mode on and off |
| 8 | Audit trail | Append-only. Stock, price, refund, transfer events (Supabase `audit_log`, database triggers block edit and delete) and order status and account events (Firestore `auditLogs`, rules forbid edit and delete). Admin page "Audit Log" with filters and CSV export | Change a status, then open Audit Log |
| 9 | Performance | Dashboard: Sidebar and store files were loaded twice (version mismatch), now once; orders-today uses a count instead of downloading orders; promotions panel loads after the numbers. Chatbot: common questions answered instantly, smaller requests, 20 s timeout. Timings in `window.__perf` | Console: `__perf.chat`, `__perf.dashboard` |

## Honest limits
- Not run against your live Firebase/Supabase here; test each flow once after deploying.
- The Flutter app needs the changes in `flutter_branch_and_status_prompt.md`.
- Storefront product list shows Balete stock; the branch is checked at checkout.
- The chat service (Cloudflare worker) is not in this project, so its server-side speed is untouched.
- Rider audit entries go to Firestore `auditLogs` (riders cannot reach Supabase).
