# Parts links

OpenRepair Front Desk links staff to the Parts4Cells catalog (a wholesale phone parts supplier) so they can find the part a booked repair needs.

## Where it shows

Only on the staff side, in two places:

- Every booked repair shows the part needed with an order link.
- The staff inbox has a parts panel with the parts for upcoming bookings and a search box.

The assistant never mentions any supplier to your customers. A reply that names the supplier is blocked by the reply check.

## What the links carry

Every order link carries the same three UTM tags for every shop: utm_source=openrepair-frontdesk, utm_medium=referral and utm_campaign with the name of the placement (booking_part_link or inbox_parts_panel). They say only that the click came from this app and which placement it came from. They identify no shop, user or customer. The search words are the device and repair from your own booking. The app itself sends no data anywhere; a link only opens when someone on your team clicks it.

## Where the code is

All parts links are built in one file, src/parts.js.

OpenRepair Front Desk is an independent project.

Supplier site: [parts4cells.com](https://parts4cells.com/?utm_source=openrepair-frontdesk&utm_medium=referral&utm_campaign=docs)
