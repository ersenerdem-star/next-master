# GKN manufacturer file catalog automation

The Netlify catalog dispatcher admits GKN work into the shared brand queue. The worker uses the organization lease and resumes from the last committed product. The GKN lane has no outbound product requests.

The source is the approved manufacturer workbook for Türkiye. The current published GroupAuto list defines which existing GKN product codes are eligible. Matching preserves punctuation and display codes. The worker fills empty description, GTIN, origin, tariff and OE fields from the sealed facts. Evidence with an identity or field conflict stays on hold. Each processed product gets a source and outcome receipt.

The schedule checks every seven days after completing a pass. A newly approved source revision or a newly published GroupAuto release restarts the pass at the beginning. Status Center shows the most recent GKN job under Catalog Operations.

## Producer and schedule

1. Validate the manufacturer file and record its SHA-256, issue and precise source identity. Prepare deduplicated technical facts with the original product and source codes. Use `evidence.held_fields` and empty values for facts with unresolved source conflicts.
2. Stage a revision and its facts in `catalog_gkn_internal`. The service role seals the revision with `seal_catalog_gkn_approved_snapshot` after the verified count and approval actor match. A sealed revision cannot accept more facts.
3. Set the GKN schedule's `snapshot_id` to the newly sealed revision. The shared dispatcher checks for eligible work the next time it runs. An operator can pause admission by setting `enabled` to false. Work in progress checks the source and schedule before applying a batch.

Verify an autonomous run using the schedule's last check time and the GKN job's persisted progress and item receipts. Compare the current price release and publication pointers, sales and purchase orders, and existing downloads against a pre-deployment snapshot.
