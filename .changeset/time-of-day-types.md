---
"adcontextprotocol": minor
---

Adds two shared time-of-day types. `core/time-of-day.json` is a clock time in `HH:MM` form from `00:00` to `23:59`; daypart `start_time` and `end_time`, the business calendar's `start_time`, and hotel `check_in_time` and `check_out_time` reference it. `core/time-of-day-end.json`, the end of a business-calendar working period, also accepts `24:00`, the calendar's existing spelling for a period that ends at midnight; a daypart window that ends at midnight still ends at `00:00`. Hotel `check_in_time` and `check_out_time` now reject hours 24 to 29 (such as `25:00`), which the old pattern accepted. Dayparts and the business calendar accept exactly what they did before. The naming rule now says that `_time` names a timestamp, a start timing, or a time of day.
