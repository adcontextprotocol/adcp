---
"adcontextprotocol": patch
---

Title the six `audience_activation_methods` filter branches in `core/product-filters.json` (#9941). Each branch stated a `description` but no `title`, so a code generator named it from its array position; the same six `pattern` consts are also titled branches of `core/audience-activation-method.json`, so the untitled filter branch collided with that document's titled identifier. `title` is an annotation: no `properties`, `required`, `const`, or `additionalProperties` changes, so nothing the document accepts changes.
