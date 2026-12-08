# Flutter app changes for security fixes V-03, V-04, V-05

Keep the current look. Change behavior only. The web shop already works this way.

## V-03 and V-05: placing an order
1. Call `app_apply_sale` with these extra fields: `fulfillment` ("pickup" or "delivery"), and for delivery the pin `lat` and `lng`.
   The server now works out the price and delivery fee itself and saves it. The store's page compares the order against that before it can confirm it.
2. The order document written to Firestore must contain: `items` (list), `itemsSubtotal`, `deliveryFee`, `total`, `fulfillmentType`, `userId`, `status: "pending"`.
   - `total` must equal `itemsSubtotal + deliveryFee` (to the centavo).
   - Pickup: `deliveryFee` is 0.
   - Delivery with a pin: `deliveryDistanceKm` is required and `deliveryFee` must be the tier for it: up to 2 km = 15, up to 5 km = 30, up to 10 km = 60, farther = 100.
   - Delivery with no pin yet: `deliveryFeeUnresolved: true` and `deliveryFee: 0`.
   Firestore now refuses any other combination (permission-denied).
3. Handle the new error from `app_apply_sale`: `too_many_pending` (HTTP 429). Show: "You already have several orders waiting for the store to confirm. Please wait for them to be confirmed or cancel one first." The limit is 3 unconfirmed orders per customer.
4. The app must NOT write `stockCount`, `available` or `flavors` on `products` in Firestore. Firestore now refuses it for customers. Stock only changes through `app_apply_sale` and `app_restock`.
5. Orders the store does not confirm within 24 hours are cancelled automatically. When the app opens and sees its own pending order older than 24 hours it may cancel it itself: update `status: "cancelled"` and `cancelReason: "Not confirmed by the store within 24 hours (cancelled automatically)"` (only those two fields), then call `app_restock` with `{ ref: orderId }`.

## V-04: chatbot
- If the chat service answers HTTP 429, show its `message` text as the bot reply (it says "Too many requests..."). Do not retry automatically.
- Do not allow more than 10 messages a minute from the app itself: after that show "You're sending messages too quickly. Please wait a moment and try again." without calling the service.
