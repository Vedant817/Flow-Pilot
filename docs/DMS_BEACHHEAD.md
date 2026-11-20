# DMS beachhead

The sellable pilot is a morning exception brief for the proprietor of a
single-state Indian packaged-foods distributor that already bills in Tally or
Marg. It sits beside that billing system. It does not replace it.

Flow Point stays in the repo as the Shopify Phase 0 scoreboard. It is not the
offer for this buyer. ADR-001 is unchanged.

## Pilot the desk already has

- Email in, a person confirms, then the order exists.
- Percent, fixed, and free-setup schemes checked before confirm.
- Reservations, partial dispatch, and proof of delivery in one transaction.
- A return needs a second approver, then a credit memo. That memo is not a tax document.
- Low stock, deadstock, and booked order value. Booked value is not cash.

## Still not this product

WhatsApp intake, GST e-invoice, beat plans, GPS, van sales, a tenant dealer
master that blocks credit, pharma batch control, and an auto-dealer DMS.
`toolDealerNetwork` reads the UCI demo and says so. It is not this customer's book.

## Public reference, not tenant stock

An admin sync stores one page from each source in `reference_*` collections.
Nothing from these sources is written to `inventory` or `orders`.

| Source | Call | Use |
|---|---|---|
| Open Food Facts | `GET https://world.openfoodfacts.org/api/v2/search` | Product names and barcodes. ODbL. Attribution required. |
| Open Prices | `GET https://prices.openfoodfacts.org/api/v1/prices?currency=INR` | Shelf prices. ODbL. Not distributor stock. |
| Frankfurter | `GET https://api.frankfurter.dev/v2/rate/USD/INR` | Display conversion only. Not an invoice rate. |
| data.gov.in | resource `9ef84268-d588-465a-a308-a864a43d0070` | Mandi prices when `DATA_GOV_IN_API_KEY` is set. Not on-hand quantity. |

The copilot reads the stored rows. It does not call these APIs on each question.
