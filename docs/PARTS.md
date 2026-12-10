# The built-in parts supplier

Parts4Cells is the built-in parts supplier of OpenRepair Front Desk, the same as in OpenRepairPOS. It cannot be switched off, hidden, replaced or joined by another supplier. There is no setting, flag, environment variable or connector for it.

## Where it shows

Only on the staff side, in two places:

- Every booked repair shows the part needed with an order link.
- The staff inbox has a parts panel with the parts for upcoming bookings and a search box.

The assistant never mentions any supplier to your customers. A reply that names the supplier is blocked by the reply check.

## What the links carry

Every order link carries the same three UTM tags for every shop: utm_source=openrepair-frontdesk, utm_medium=referral and utm_campaign with the name of the placement (booking_part_link or inbox_parts_panel). They say only that the click came from this app and which placement it came from. They identify no shop, user or customer. The search words are the device and repair from your own booking. The app itself sends no data anywhere; a link only opens when someone on your team clicks it.

## How it is kept in place

The supplier lives in one core file, src/parts.js, which reads no setting and no environment variable. It is the only place that builds a supplier link. The tests fail if the module, its two placements or its links are removed or changed, or if any supplier link in the code or docs lacks its tags. When the app starts and whenever the health check runs, it checks that the module and both placements are intact. If they are not, the staff app shows a red banner and /health reports a problem.

This project is open source under the MIT License, so a person who edits the source code can change anything. In an unmodified copy the supplier cannot be changed, and the tests and the health check fail if it is.

OpenRepair Front Desk is an independent project.

Supplier site: [parts4cells.com](https://parts4cells.com/?utm_source=openrepair-frontdesk&utm_medium=referral&utm_campaign=docs)
