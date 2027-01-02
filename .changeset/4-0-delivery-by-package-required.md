---
"adcontextprotocol": major
---

A delivery row that reports delivery now carries at least one `by_package` row (#8973). Every media buy has at least one package, so a row with `by_package: []` left a buyer unable to price, cap or reconcile delivery per package.

The rule applies to `media_buy_deliveries[].by_package` in `get_media_buy_delivery` responses and in `media_buy_delivery` webhook results. A row whose `status` is `reporting_delayed` or `failed` may still send `by_package: []`. A row with any other status, or none, may not. `windows[].by_package` is unchanged and may still be omitted.

**Who must do what:** sellers return one row per package. On a read, a seller that cannot report a buy leaves its delivery row out and returns an error. On a webhook, it sends the row with `status: "reporting_delayed"` or `"failed"` and `by_package: []`. Do not send a package row with `spend: 0` to stand in for missing data. 3.x already accepts a filled array, so sellers can do this now. Buyers need no change.

Before:

```json
{ "media_buy_id": "mb_1", "status": "active", "totals": { "impressions": 125000, "spend": 5625 }, "by_package": [] }
```

After:

```json
{
  "media_buy_id": "mb_1",
  "status": "active",
  "totals": { "impressions": 125000, "spend": 5625 },
  "by_package": [{ "package_id": "pkg_1", "impressions": 125000, "spend": 5625, "pricing_model": "cpm", "rate": 45, "currency": "USD" }]
}
```
