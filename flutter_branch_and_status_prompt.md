# Flutter app changes for panel comments (batch 1)

The web storefront already does all of this. The app must match it. Keep the app's current look; change behavior and wording only.

## 1. Order status wording (stored values do NOT change)
Show these labels wherever a status is shown (My orders list, order details, notifications):

| Stored `status` | Label shown |
|---|---|
| pending | Pending |
| approved | Confirmed |
| preparing | Preparing  (NEW value, must be handled everywhere) |
| ready_for_pickup | Ready for pickup |
| on_the_way | Out for delivery |
| delivered | Delivered, but **Picked up** when `fulfillmentType == "pickup"` |
| cancelled / rejected | Cancelled / Rejected |
| undelivered | Delivery failed |

Progress steps: delivery = Pending, Confirmed, Preparing, Out for delivery, Delivered. Pickup = Pending, Confirmed, Preparing, Ready for pickup, Picked up.
Add `preparing` to the list of "active" statuses (the query that shows current orders) so a Preparing order does not disappear.

## 2. Stock is per branch
Call `store-api` with a `branch` field (the branch id or the full branch name):
- `app_list_products`, `app_get_products`: pass `branch`. Pick-up: the branch the customer chose. Delivery: "Balete Relocation Site, Batangas City".
- `app_apply_sale`: pass the same `branch`. Without it the server uses the main branch (Balete).
- `app_restock` needs nothing: the server remembers which branch the stock came from.
- `app_branches` returns the branch list if the app wants to load it instead of hard-coding it.
On checkout with pick-up, after the customer picks a branch, call `app_get_products` with that branch and warn if any cart item has less stock than the quantity ("This branch doesn't have enough of ...").
If the server answers `insufficient_stock`, say which branch ran out.

## 3. Retail vs wholesale on the product screen
Show two cards side by side above the quantity total:
- Retail: price each, "1 to 5 pcs".
- Wholesale: price each, "Minimum 6 pcs", "Save P{unit - ws} per pc ({pct}% off)".
Highlight the card that applies to the current quantity. Under them: "Wholesale applies to every full set of 6 pieces. Pieces left over are charged at the retail price." and a button "Set quantity to {next multiple of 6} pcs". If the item has no wholesale price, show only the retail card with "Sold at the retail price only."

## 4. Ordering steps
At the top of the cart and checkout screens show: 1 Choose items & quantity, 2 Retail / wholesale price, 3 Pick-up or delivery, 4 Confirm order. On checkout add a "Review your order" card (how, where, number of items and pieces, payment) before the Confirm button.

## 5. Chatbot speed
Send only the last 6 messages (max 600 characters each, first one must be a user message). Use a 20 second timeout with a friendly retry message. Answer fixed questions (how to order, wholesale, branches, cancelling, statuses, pick-up) locally without calling the server.
