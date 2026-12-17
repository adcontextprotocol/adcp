---
"adcontextprotocol": minor
---

Adds two shared time-of-day types. `core/time-of-day.json` is a clock time in `HH:MM` form from `00:00` to `23:59`; `core/time-of-day-end.json`, the exclusive end of a daily window, also accepts `24:00`, which means "until midnight". Daypart and business-calendar windows and hotel check-in and check-out times reference them. Hotel `check_in_time` and `check_out_time` now reject hours 24 to 29 (such as `25:00`), which the old pattern accepted. A daypart `end_time` now accepts `24:00`. The business calendar accepts exactly what it did before. The naming rule now says that `_time` names a timestamp, a start timing, or a time of day.
