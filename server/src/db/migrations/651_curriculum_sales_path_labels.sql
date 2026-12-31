-- Teach the current definitions of the sales-path labels in C2.
--
-- Migration 401 taught relationship (brand.json) by who is "in charge" and
-- whether a seller is "a path, not the path". PR #9841 replaced that text:
-- relationship and delegation_type (adagents.json) now share one definition,
-- based on who makes the sales decisions. Learners taught the old text would
-- label some paths differently from the published docs and schemas.
--
-- Only the "Relationship types" concept changes. The labels are taught, not
-- graded: no objective or success criterion mentions their definitions.

DO $$
DECLARE
  plan jsonb;
  concepts jsonb := '[]'::jsonb;
  concept jsonb;
  replaced boolean := false;
  label_topic text := 'Relationship types';
  label_notes text := $notes$These labels say who makes the sales decisions: what is offered, at what price, and whether to accept a buy. They do not say who runs the software. relationship in brand.json and delegation_type in adagents.json share three labels with the same definitions. direct = the owner makes the sales decisions, even if another company runs the software or the endpoint. delegated = another company makes the sales decisions for the owner, and sells the inventory as the owner's. ad_network = another company makes the sales decisions, and sells the inventory inside its own offer, together with inventory from other owners. brand.json also has owned, the default, for properties the company operates itself.

To choose, take the first answer that fits. Does the owner make the sales decisions? Use direct. Does the buyer get the inventory as part of the other company's combined offer? Use ad_network. Otherwise, use delegated.

Use fictional examples. StreamHaus sets its own products and prices, and a platform hosts its sales agent: direct. Northwind Media decides the offers and prices and sells StreamHaus by name: delegated. A network sells packages that mix StreamHaus with other publishers: ad_network. An SSP can be direct, when the publisher makes the sales decisions in its own account there, or ad_network, when the SSP sells the inventory inside its own offer.

The label belongs to the entry, not to the company. A network that sells a publisher's homepage by name and the rest inside a package has two adagents.json entries, delegated and ad_network, and can list the property in brand.json once for each. A buyer looks for the brand.json entry with the same label; the other label describes a different path and is not a mismatch.

Do not teach that a label shows whether the path is exclusive, who the buyer contracts with, or who is paid. Do not equate direct with DIRECT in ads.txt: ads.txt says who controls the account on the selling system, not who makes the sales decisions. Full definitions: /docs/governance/property/adagents#delegation_type.$notes$;
BEGIN
  SELECT lesson_plan INTO plan
  FROM certification_modules
  WHERE id = 'C2';

  IF plan IS NULL OR jsonb_typeof(plan->'key_concepts') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Module C2 not found or has no key_concepts array';
  END IF;

  FOR concept IN SELECT * FROM jsonb_array_elements(plan->'key_concepts')
  LOOP
    IF concept->>'topic' = label_topic THEN
      replaced := true;
      concept := (concept - 'explanation') || jsonb_build_object('teaching_notes', label_notes);
    END IF;
    concepts := concepts || jsonb_build_array(concept);
  END LOOP;

  IF NOT replaced THEN
    RAISE EXCEPTION 'C2 key concept "%" not found', label_topic;
  END IF;

  UPDATE certification_modules
  SET lesson_plan = jsonb_set(plan, '{key_concepts}', concepts)
  WHERE id = 'C2';
END;
$$;
