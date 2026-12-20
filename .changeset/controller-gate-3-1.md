---
"adcontextprotocol": patch
---

Compliance storyboards that need `comply_test_controller` now declare `requires: [controller]`. That covers storyboards that seed fixtures through the controller (`prerequisites.controller_seeding: true`) and storyboards that list it in `required_tools`. `required_tools` is an any-of list, so naming the controller there never gated a storyboard: a seller without a controller ran it, had every controller-dependent step skipped, and failed it. Such a seller now gets one storyboard-level `requirement_unmet` skip naming `controller`, and the storyboard is not applicable. A controller lost mid-run still grades per step. This backports #7986 to 3.1: 38 storyboards gain the gate and a patch version bump, including `delivery_reporting`, `dependency_impairment` and `dependency_impairment_cardinality`. A new lint (`lint-storyboard-controller-requires`, wired into the compliance build) fails if a storyboard needs the controller without the gate.
