/**
 * Listing names at the served release. AdCP 4.0 renames the "wholesale"
 * buying and discovery mode to `listed`, and its feed fields to `listing_*`
 * (#9543).
 *
 * Handlers read and emit the 3.x names, as they do behind @adcp/sdk while its
 * pin is on 3.3. Every request adapter reads either release's names with
 * `handlerListingNames`, and every response or webhook this process writes
 * outside the SDK pipeline goes through `listingNamesForRelease`. Which
 * release speaks which names is the SDK's decision
 * (`listingVocabularyForRelease`), so both paths always agree.
 *
 * Handlers compare the mode with the SDK's `isListedMode`, never a literal.
 */

import {
  LEGACY_LISTED_BUYING_MODE,
  LISTING_RENAMES_4_0,
  listingVocabularyForRelease,
  renameListingVocabulary,
} from '@adcp/sdk';

type LegacyListingName =
  | typeof LEGACY_LISTED_BUYING_MODE
  | (typeof LISTING_RENAMES_4_0.fields)[number]['legacy'];

/** A request in either release's names, as the names handlers read. */
export function handlerListingNames<T>(request: T): T {
  return renameListingVocabulary(request, 'legacy');
}

/** `payload` in the names `servedAdcpVersion` speaks; the 3.x names when it is unknown. */
export function listingNamesForRelease<T>(payload: T, servedAdcpVersion: string | undefined): T {
  return renameListingVocabulary(payload, listingVocabularyForRelease(servedAdcpVersion));
}

/** One 3.x name as `servedAdcpVersion` spells it, for error `field` and message text. */
export function listingName(name: LegacyListingName, servedAdcpVersion: string | undefined): string {
  const renames = [...LISTING_RENAMES_4_0.fields, ...LISTING_RENAMES_4_0.values];
  return renames.find(rename => rename.legacy === name)?.[listingVocabularyForRelease(servedAdcpVersion)] ?? name;
}
