---
"adcontextprotocol": minor
---

For consistency in 4.0, every timestamp is now `core/timestamp.json`: an RFC 3339 date-time in UTC, with an uppercase `T` and `Z`. Fractional seconds stay valid; a numeric offset such as `-04:00` or `+00:00` is rejected. Every calendar date is now `core/calendar-date.json` (`format: date`), with no change in what it accepts. `core/start-timing.json` is `"asap"` or a timestamp. The OOH posting record's date-only `occurred_at` is renamed `occurred_date`, because `_at` names a timestamp and `_date` a calendar date.
