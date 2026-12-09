---
"adcontextprotocol": patch
---

Compliance storyboards (4.0): `media_buy_seller/get_products_rejected` and `media_buy_seller/terminal_package_retention` no longer send `adcp_major_version: 3`. The runner already supplies its release pin as `adcp_version`, and on the 4.x bundle that pin is a 4.x release (`4.0-beta.0` for the first beta). AdCP 4.0 removes `adcp_major_version`, and a seller correctly answers `VERSION_UNSUPPORTED` ("majors must agree") when a request carries `adcp_major_version: 3` next to a 4.x `adcp_version`. This is the same fix #9374 made for `universal/error_compliance`. `terminal_package_retention` also accepts a served 4.x release where it checked that the seller served 3.3, since 4.x carries the 3.3 retention contract. No seller change is needed: a seller that passed these storyboards at 3.3 passes them at 3.3 and at 4.x. The 3.3.x line and released 3.x bundles are unchanged.
