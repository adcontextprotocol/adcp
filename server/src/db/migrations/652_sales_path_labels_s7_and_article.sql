-- Finish teaching the current sales-path labels. 651 updated lesson C2.
--
-- 1. S7 named two of the three delegation_type labels and left out ad_network.
-- 2. The article "Why adagents.json is more expressive than ads.txt" labelled
--    an exchange as delegated. Under the definitions published with PR #9841,
--    an exchange's path is direct or ad_network. The example now uses a sales
--    house, which sells the publisher by name: delegated.

DO $$
DECLARE
  old_text text := 'names authorized_agents[] with a delegation_type (direct vs delegated).';
  new_text text := 'names authorized_agents[], each with a delegation_type that says who makes the sales decisions: direct (the owner), delegated (another company, which sells the inventory as the owner''s) or ad_network (another company, which sells the inventory inside its own offer, together with inventory from other owners).';
  plan_text text;
BEGIN
  SELECT lesson_plan::text INTO plan_text
  FROM certification_modules
  WHERE id = 'S7';

  IF plan_text IS NULL THEN
    RAISE EXCEPTION 'Module S7 not found or has no lesson plan';
  END IF;

  IF position(new_text IN plan_text) > 0 THEN
    RETURN;
  END IF;

  IF position(old_text IN plan_text) = 0 THEN
    RAISE EXCEPTION 'S7 passage on delegation_type not found';
  END IF;

  UPDATE certification_modules
  SET lesson_plan = replace(plan_text, old_text, new_text)::jsonb
  WHERE id = 'S7';
END;
$$;

-- The article can be edited on the site, so a changed passage must not block
-- a deployment: leave the whole article alone and say so.
DO $$
DECLARE
  article text;
  edits text[][] := ARRAY[
    [
      'Another path may be delegated to a programmatic sales channel for banners and native units.',
      'Another path may be delegated to a sales house for banners and native units.'
    ],
    [
      'That tells a buyer very little about the shape of the inventory',
      'The second line is an exchange account that belongs to Northwind, the sales house that sells Pinnacle''s banners. Nothing in the file says so. The file tells a buyer very little about the shape of the inventory'
    ],
    [
      '"url": "https://ssp.novaexchange.example",',
      '"url": "https://sales.northwind.example",'
    ],
    [
      '"authorized_for": "Programmatic supply",',
      '"authorized_for": "Programmatic banners, sold by publisher name",'
    ]
  ];
  edit text[];
BEGIN
  SELECT content INTO article
  FROM perspectives
  WHERE slug = 'adagents-json-vs-ads-txt';

  IF article IS NULL THEN
    RAISE WARNING 'Article adagents-json-vs-ads-txt not found; nothing updated';
    RETURN;
  END IF;

  FOREACH edit SLICE 1 IN ARRAY edits
  LOOP
    IF position(edit[2] IN article) > 0 OR position(edit[1] IN article) = 0 THEN
      RAISE WARNING 'Article adagents-json-vs-ads-txt has other text than expected; nothing updated';
      RETURN;
    END IF;
    article := replace(article, edit[1], edit[2]);
  END LOOP;

  UPDATE perspectives
  SET content = article, updated_at = NOW()
  WHERE slug = 'adagents-json-vs-ads-txt';
END;
$$;
