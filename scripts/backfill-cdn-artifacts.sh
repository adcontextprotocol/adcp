#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'USAGE'
Backfill AdCP static release artifacts to a Cloudflare R2 bucket.

Usage:
  scripts/backfill-cdn-artifacts.sh --bucket BUCKET [options]

Options:
  --bucket NAME       Destination R2 bucket name. Can also be set with
                      ADCP_ARTIFACT_R2_BUCKET.
  --endpoint URL      R2 S3 endpoint. Defaults to R2_ENDPOINT or
                      https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com.
  --env-file PATH     Load credentials from an env file. Default: .env.local
                      when present.
  --dry-run           Print the planned AWS sync/cp operations.
  --aws-dry-run       Execute AWS with --dryrun. Very verbose: AWS prints
                      every object it would upload. Also computes and prints
                      the root discovery pointers from the live bucket without
                      uploading them.
  --build-latest      Rebuild dist/*/latest and dist/protocol/latest.tgz first.
  --latest-only       Upload only mutable artifacts: dist/*/latest plus the
                      root discovery pointers, rebuilt from the versions the
                      bucket already serves (routine deploy). Afterwards,
                      deletes schemas/latest/**.json objects that this build
                      no longer contains. Nothing else is ever deleted.
  --pointer-output-dir DIR
                      Keep the published schemas/index.json and
                      schemas/latest.json in DIR so a post-publication check
                      can verify the exact uploaded bytes.
  --version VERSION   Publish only this already-approved, tagged GitHub release.
                      Existing objects must match; missing objects are created
                      conditionally. Requires --skip-latest.
  --skip-latest       Upload only versioned artifacts; do not update mutable
                      schemas/latest, compliance/latest, protocol/latest, or
                      the root discovery pointers.
  --apply-cors        Apply public read CORS config to the bucket via Wrangler.
  --quiet             Pass --only-show-errors to aws s3 operations.
  -h, --help          Show this help.

Required credentials:
  AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, and R2_ACCOUNT_ID or R2_ENDPOINT.

The destination object layout preserves the public URL contract:
  r2://BUCKET/schemas/...
  r2://BUCKET/compliance/...
  r2://BUCKET/protocol/...

Fly remains the app origin/fallback. Cloudflare should route the public
adcontextprotocol.org paths to these R2 objects once shadow validation passes.
USAGE
}

bucket="${ADCP_ARTIFACT_R2_BUCKET:-}"
endpoint="${R2_ENDPOINT:-}"
env_file=""
dry_run=0
aws_dry_run=0
build_latest=0
skip_latest=0
latest_only=0
release_version=""
pointer_output_dir=""
apply_cors=0
quiet=0

if [[ -f ".env.local" ]]; then
  env_file=".env.local"
fi

require_option_value() {
  local option="$1"
  local value="${2:-}"
  if [[ -z "$value" || "$value" == -* ]]; then
    echo "$option requires a value." >&2
    exit 2
  fi
  printf '%s' "$value"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bucket)
      bucket="$(require_option_value "$1" "${2:-}")"
      shift 2
      ;;
    --endpoint)
      endpoint="$(require_option_value "$1" "${2:-}")"
      shift 2
      ;;
    --env-file)
      env_file="$(require_option_value "$1" "${2:-}")"
      shift 2
      ;;
    --dry-run)
      dry_run=1
      shift
      ;;
    --aws-dry-run)
      dry_run=1
      aws_dry_run=1
      shift
      ;;
    --build-latest)
      build_latest=1
      shift
      ;;
    --latest-only)
      latest_only=1
      shift
      ;;
    --pointer-output-dir)
      pointer_output_dir="$(require_option_value "$1" "${2:-}")"
      shift 2
      ;;
    --version)
      release_version="$(require_option_value "$1" "${2:-}")"
      shift 2
      ;;
    --skip-latest)
      skip_latest=1
      shift
      ;;
    --apply-cors)
      apply_cors=1
      shift
      ;;
    --delete)
      echo "--delete is intentionally unsupported by this helper. --latest-only already removes schemas/latest/ files that main deleted; remove any other stale CDN object manually." >&2
      exit 2
      ;;
    --quiet)
      quiet=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

# Live bulk backfills could publish unapproved versions. Select one authority.
if [[ "$latest_only" -eq 1 && ( "$skip_latest" -eq 1 || -n "$release_version" ) ]]; then
  echo "--latest-only cannot be combined with versioned publication." >&2
  exit 2
fi
if [[ -n "$pointer_output_dir" && "$latest_only" -ne 1 ]]; then
  echo "--pointer-output-dir only applies to --latest-only publication." >&2
  exit 2
fi
if [[ -n "$release_version" && ( ! "$release_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ || "$skip_latest" -ne 1 || "$build_latest" -eq 1 || "$apply_cors" -eq 1 ) ]]; then
  echo "--version requires exact semver, --skip-latest, committed artifacts, and no bucket policy changes." >&2
  exit 2
fi
if [[ "$dry_run" -eq 0 && "$latest_only" -eq 0 && -z "$release_version" ]]; then
  echo "Live bulk backfill is disabled; use --latest-only or --version VERSION --skip-latest. See RELEASING.md." >&2
  exit 2
fi

if [[ -n "$env_file" ]]; then
  if [[ ! -f "$env_file" ]]; then
    echo "Env file not found: $env_file" >&2
    exit 2
  fi
  set -a
  # shellcheck disable=SC1090
  source "$env_file"
  set +a
  endpoint="${endpoint:-${R2_ENDPOINT:-}}"
  bucket="${bucket:-${ADCP_ARTIFACT_R2_BUCKET:-}}"
fi

if [[ -z "$bucket" ]]; then
  echo "Missing destination bucket. Pass --bucket BUCKET or set ADCP_ARTIFACT_R2_BUCKET." >&2
  exit 2
fi

if [[ "$bucket" == gs://* || "$bucket" == s3://* || "$bucket" == r2://* ]]; then
  echo "Pass the R2 bucket name only, not a URL: $bucket" >&2
  exit 2
fi

if [[ -z "$endpoint" && -n "${R2_ACCOUNT_ID:-}" ]]; then
  endpoint="https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com"
fi

if [[ -z "$endpoint" ]]; then
  echo "Missing R2 endpoint. Set R2_ENDPOINT or R2_ACCOUNT_ID, or pass --endpoint." >&2
  exit 2
fi

if [[ -z "${AWS_ACCESS_KEY_ID:-}" || -z "${AWS_SECRET_ACCESS_KEY:-}" ]]; then
  echo "Missing AWS_ACCESS_KEY_ID or AWS_SECRET_ACCESS_KEY for R2 S3 API access." >&2
  exit 2
fi

if ! command -v aws >/dev/null 2>&1; then
  echo "aws CLI is required for bulk R2 uploads." >&2
  exit 1
fi

if [[ "$apply_cors" -eq 1 ]] && [[ "$dry_run" -eq 0 ]] && ! command -v wrangler >/dev/null 2>&1; then
  echo "wrangler is required for --apply-cors." >&2
  exit 1
fi

export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-auto}"

if [[ "$build_latest" -eq 1 ]]; then
  npm run build:schemas
  npm run build:compliance
  npm run build:protocol-tarball
fi

for dir in dist/schemas dist/compliance dist/protocol; do
  if [[ ! -d "$dir" ]]; then
    echo "Required artifact directory is missing: $dir" >&2
    exit 1
  fi
done

if [[ "$skip_latest" -eq 0 && ( ! -d dist/schemas/latest || ! -d dist/compliance/latest || ! -f dist/protocol/latest.tgz ) ]]; then
  cat >&2 <<'WARN'
Warning: one or more latest artifacts are missing.
Run with --build-latest if this checkout has not already run the artifact build.
WARN
fi

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fence_script="$script_dir/check-release-state.cjs"
# --version publishes one already-committed release, so an unrelated later
# branch commit does not invalidate it. Mutable latest publication (deploy)
# keeps the strict exact-head fence.
fence_mode=current
if [[ -n "$release_version" ]]; then fence_mode=publication-current; fi
pointer_builder="$script_dir/build-schema-discovery-pointers.cjs"
if [[ "$dry_run" -eq 0 ]]; then
  node "$fence_script" "$fence_mode"
  if [[ -n "$release_version" ]]; then
    node "$fence_script" committed "$release_version"
    node "$fence_script" approval
    node "$fence_script" published "$release_version"
    # Readback is sequential: a previously compared local file may change.
    # Revalidate the complete committed surface before enumerating R2 writes.
    node "$fence_script" committed "$release_version"
  fi
fi

planned_count="$(find dist/schemas dist/compliance dist/protocol -type f ! -path '*/.staging/*' | wc -l | tr -d ' ')"
planned_bytes="$(du -sk dist/schemas dist/compliance dist/protocol | awk '{sum += $1} END {printf "%.0f", sum * 1024}')"

common_aws_args=(--endpoint-url "$endpoint" --no-cli-pager --no-progress --region "$AWS_DEFAULT_REGION")
if [[ "$aws_dry_run" -eq 1 ]]; then
  common_aws_args+=(--dryrun)
fi
if [[ "$quiet" -eq 1 ]]; then
  common_aws_args+=(--only-show-errors)
fi

apply_bucket_cors() {
  local cors_file
  cors_file="$(mktemp)"
  cat > "$cors_file" <<'JSON'
{
  "rules": [
    {
      "allowed": {
        "origins": ["*"],
        "methods": ["GET", "HEAD"],
        "headers": ["*"]
      },
      "exposeHeaders": ["Content-Type", "Cache-Control", "ETag", "Last-Modified"],
      "maxAgeSeconds": 3600
    }
  ]
}
JSON
  node "$fence_script" "$fence_mode"
  wrangler r2 bucket cors set "$bucket" --file "$cors_file" --force
  rm -f "$cors_file"
}

run_cmd() {
  printf '+'
  printf ' %q' "$@"
  printf '\n'
  if [[ "$dry_run" -eq 1 && "$aws_dry_run" -eq 0 ]]; then
    return 0
  fi
  if [[ "$dry_run" -eq 0 ]]; then node "$fence_script" "$fence_mode"; fi
  "$@"
  if [[ "$dry_run" -eq 0 ]]; then node "$fence_script" "$fence_mode"; fi
}

# R2 writes are atomic per object, not per bundle. Compare every existing
# object byte-for-byte; conditional creation closes the head/put overwrite race.
# Only this private original-Git body is read after the full committed preflight;
# concurrent working-tree writes cannot change the bytes supplied to AWS.
#
# A transient storage error (R2 answering ServiceUnavailable after the CLI's
# own AWS_MAX_ATTEMPTS, a throttle, a dropped connection) resumes that one
# object's whole conditional sequence a bounded number of times, with backoff,
# instead of failing a long publication. Resuming is safe only because the
# sequence never overwrites: it re-checks the fence, re-reads existence, and
# either byte-compares the existing object or creates it with If-None-Match: *.
# A write whose response was lost therefore resumes as "exists, compare", and
# a 412 from a racing writer resumes the same way. Byte mismatches, fence
# refusals and anything not recognised as transient are never retried.
r2_object_attempts="${R2_OBJECT_ATTEMPTS:-3}"
r2_resume_delay="${R2_RESUME_DELAY_SECONDS:-30}"
if [[ ! "$r2_object_attempts" =~ ^[1-5]$ || ! "$r2_resume_delay" =~ ^[0-9]{1,3}$ ]]; then
  echo "R2_OBJECT_ATTEMPTS must be 1-5 and R2_RESUME_DELAY_SECONDS 0-999." >&2
  exit 2
fi
transient_r2_error() {
  grep -Eq 'ServiceUnavailable|SlowDown|InternalError|RequestTimeout|Throttl|PreconditionFailed|\((500|502|503|504|412)\)|Could not connect|Connection was closed|Connection reset|Read timeout|timed out|EndpointConnectionError' "$1"
}
immutable_tmpdir=""
immutable_lists_dir=""
cleanup_immutable_body() {
  if [[ -n "$immutable_tmpdir" ]]; then rm -rf -- "$immutable_tmpdir"; fi
}
cleanup_immutable_publication() {
  cleanup_immutable_body
  if [[ -n "$immutable_lists_dir" ]]; then rm -rf -- "$immutable_lists_dir"; fi
}
verify_immutable_body() {
  if [[ ! -f "$1" || -L "$1" || "$(stat -c '%a' "$1")" != 600 || "$(sha256sum "$1" | cut -d ' ' -f1)" != "$2" ]]; then
    echo 'Private immutable publication body changed; refusing object mutation.' >&2
    exit 1
  fi
}
# One attempt of the conditional sequence for one object. It runs in a
# subshell under set -e: exit 75 marks a transient storage error the caller
# may resume; every other failure exits non-zero and is final.
put_immutable_once() {
  local source="$1" body_digest="$2" key="$3" cache_control="$4" content_type="$5"
  local existing="$immutable_tmpdir/existing" aws_error="$immutable_tmpdir/aws-error"
  rm -f "$existing" "$aws_error"
  verify_immutable_body "$source" "$body_digest"
  node "$fence_script" "$fence_mode"
  if aws s3api head-object --bucket "$bucket" --key "$key" \
      --endpoint-url "$endpoint" --region "$AWS_DEFAULT_REGION" --no-cli-pager >/dev/null 2>"$aws_error"; then
    if ! aws s3 cp "s3://${bucket}/${key}" "$existing" "${common_aws_args[@]}" 2>"$aws_error"; then
      cat "$aws_error" >&2
      transient_r2_error "$aws_error" && exit 75
      exit 1
    fi
    verify_immutable_body "$source" "$body_digest"
    if ! cmp -s "$source" "$existing"; then
      echo "Immutable object differs: $key; refusing overwrite." >&2
      exit 1
    fi
  else
    if ! grep -Eq 'An error occurred \(404\)|\(NoSuchKey\)' "$aws_error"; then
      cat "$aws_error" >&2
      transient_r2_error "$aws_error" && exit 75
      exit 1
    fi
    node "$fence_script" "$fence_mode"
    verify_immutable_body "$source" "$body_digest"
    if ! aws s3api put-object --bucket "$bucket" --key "$key" --body "$source" \
        --if-none-match '*' --endpoint-url "$endpoint" --region "$AWS_DEFAULT_REGION" \
        --no-cli-pager --cache-control "$cache_control" --content-type "$content_type" >/dev/null 2>"$aws_error"; then
      cat "$aws_error" >&2
      transient_r2_error "$aws_error" && exit 75
      exit 1
    fi
  fi
  node "$fence_script" "$fence_mode"
}
put_immutable() {
  local source="$1" key="$2" cache_control="$3" content_type="$4"
  local body_digest attempt status delay
  immutable_tmpdir="$(mktemp -d "${TMPDIR:-/tmp}/adcp-immutable-body.XXXXXX")"
  trap cleanup_immutable_publication EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  # One exact original blob read per object; no per-object tree/API enumeration.
  # Missing/unapproved paths and unsupported tree objects fail before AWS calls.
  (umask 077; git cat-file blob "${RELEASE_SHA}:${source}" > "$immutable_tmpdir/body")
  source="$immutable_tmpdir/body"
  body_digest="$(sha256sum "$source" | cut -d ' ' -f1)"
  verify_immutable_body "$source" "$body_digest"
  for ((attempt = 1; ; attempt++)); do
    set +e
    (set -e; put_immutable_once "$source" "$body_digest" "$key" "$cache_control" "$content_type")
    status=$?
    set -e
    if [[ "$status" -eq 0 ]]; then break; fi
    if [[ "$status" -ne 75 ]]; then exit "$status"; fi
    if [[ "$attempt" -ge "$r2_object_attempts" ]]; then
      echo "R2 stayed unavailable for $key after $attempt attempt(s); objects already written are complete and immutable. Resume with recover-protocol-cdn.yml (surfaces=all)." >&2
      exit 75
    fi
    delay=$((r2_resume_delay * attempt * attempt))
    echo "::warning::Transient R2 error on ${key} (attempt ${attempt} of ${r2_object_attempts}); resuming this object in ${delay}s."
    sleep "$delay"
  done
  cleanup_immutable_body
  immutable_tmpdir=""
}

publish_filtered() {
  local root="$1" prefix="$2" cache_control="$3" content_type="$4"
  shift 4
  local file relative pattern file_list
  if [[ -z "$immutable_lists_dir" ]]; then
    immutable_lists_dir="$(mktemp -d "${TMPDIR:-/tmp}/adcp-immutable-list.XXXXXX")"
    trap cleanup_immutable_publication EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
  fi
  file_list="$immutable_lists_dir/$(printf '%s' "$root" | sha256sum | cut -d ' ' -f1).list"
  if [[ ! -f "$file_list" ]]; then
    # One successful original-tree enumeration per surface, cached across MIME
    # filters. Mutable index additions/removals cannot alter publication scope.
    (umask 077; git ls-tree -r -z --name-only "$RELEASE_SHA" -- "$root" > "$file_list")
    [[ -s "$file_list" ]] || { echo "Empty original publication surface: $root" >&2; exit 1; }
  fi
  while IFS= read -r -d '' file; do
    [[ -f "$file" && ! -L "$file" ]] || { echo "Missing or symlinked artifact: $file" >&2; exit 1; }
    relative="${file#"$root"/}"
    for pattern in "$@"; do
      # Deliberately use the same extension globs as the AWS filters.
      # shellcheck disable=SC2053
      if [[ "$relative" == $pattern ]]; then
        put_immutable "$file" "$prefix/$relative" "$cache_control" "$content_type"
        break
      fi
    done
  done < "$file_list"
}

sync_filtered() {
  local source_dir="$1"
  local dest_prefix="$2"
  local cache_control="$3"
  local content_type="$4"
  shift 4
  local patterns=("$@")
  if [[ -n "$release_version" && "$dry_run" -eq 0 ]]; then
    publish_filtered "$source_dir" "$dest_prefix" "$cache_control" "$content_type" "${patterns[@]}"
    return
  fi
  local args=(
    s3 sync
    "$source_dir"
    "s3://${bucket}/${dest_prefix}"
    "${common_aws_args[@]}"
    --no-follow-symlinks
    --size-only
    --no-guess-mime-type
    --cache-control "$cache_control"
    --content-type "$content_type"
    --exclude "*"
  )
  local pattern
  for pattern in "${patterns[@]}"; do
    args+=(--include "$pattern")
  done
  if [[ "${exclude_latest:-0}" -eq 1 ]]; then
    args+=(--exclude "latest/*" --exclude "latest.*")
  fi
  run_cmd aws "${args[@]}"
}

cp_filtered_recursive() {
  local source_dir="$1"
  local dest_prefix="$2"
  local cache_control="$3"
  local content_type="$4"
  shift 4
  local patterns=("$@")
  if [[ -n "$release_version" && "$dry_run" -eq 0 ]]; then
    publish_filtered "$source_dir" "$dest_prefix" "$cache_control" "$content_type" "${patterns[@]}"
    return
  fi
  local args=(
    s3 cp
    "$source_dir"
    "s3://${bucket}/${dest_prefix}"
    --recursive
    "${common_aws_args[@]}"
    --no-follow-symlinks
    --no-guess-mime-type
    --cache-control "$cache_control"
    --content-type "$content_type"
    --exclude "*"
  )
  local pattern
  for pattern in "${patterns[@]}"; do
    args+=(--include "$pattern")
  done
  if [[ "${exclude_latest:-0}" -eq 1 ]]; then
    args+=(--exclude "latest/*" --exclude "latest.*")
  fi
  run_cmd aws "${args[@]}"
}

cp_file() {
  local file="$1"
  local dest_key="$2"
  local cache_control="$3"
  local content_type="$4"
  if [[ -n "$release_version" && "$dry_run" -eq 0 ]]; then
    put_immutable "$file" "$dest_key" "$cache_control" "$content_type"
    return
  fi
  run_cmd aws s3 cp "$file" "s3://${bucket}/${dest_key}" \
    "${common_aws_args[@]}" \
    --no-guess-mime-type \
    --cache-control "$cache_control" \
    --content-type "$content_type"
}

sync_schema_tree() {
  local root="$1"
  local dest_prefix="$2"
  local cache_control="$3"
  sync_filtered "$root" "$dest_prefix" "$cache_control" "application/json; charset=utf-8" "*.json"
}

cp_schema_tree() {
  local root="$1"
  local dest_prefix="$2"
  local cache_control="$3"
  cp_filtered_recursive "$root" "$dest_prefix" "$cache_control" "application/json; charset=utf-8" "*.json"
}

sync_compliance_tree() {
  local root="$1"
  local dest_prefix="$2"
  local cache_control="$3"
  sync_filtered "$root" "$dest_prefix" "$cache_control" "application/yaml; charset=utf-8" "*.yaml" "*.yml"
  sync_filtered "$root" "$dest_prefix" "$cache_control" "application/json; charset=utf-8" "*.json"
  sync_filtered "$root" "$dest_prefix" "$cache_control" "application/x-ndjson; charset=utf-8" "*.jsonl"
  sync_filtered "$root" "$dest_prefix" "$cache_control" "text/markdown; charset=utf-8" "*.md" "*.mdx"
  sync_filtered "$root" "$dest_prefix" "$cache_control" "text/plain; charset=utf-8" "*.txt"
}

cp_compliance_tree() {
  local root="$1"
  local dest_prefix="$2"
  local cache_control="$3"
  cp_filtered_recursive "$root" "$dest_prefix" "$cache_control" "application/yaml; charset=utf-8" "*.yaml" "*.yml"
  cp_filtered_recursive "$root" "$dest_prefix" "$cache_control" "application/json; charset=utf-8" "*.json"
  cp_filtered_recursive "$root" "$dest_prefix" "$cache_control" "application/x-ndjson; charset=utf-8" "*.jsonl"
  cp_filtered_recursive "$root" "$dest_prefix" "$cache_control" "text/markdown; charset=utf-8" "*.md" "*.mdx"
  cp_filtered_recursive "$root" "$dest_prefix" "$cache_control" "text/plain; charset=utf-8" "*.txt"
}

# Root discovery pointers (schemas/index.json, schemas/latest.json).
#
# These name versions, so routine deployment may only advertise versions that
# release authority already published. The builder enforces that: `versions[]`
# comes from the bucket's `schemas/` prefixes, but an alias may only resolve to
# a release whose `schemas/<version>/index.json` object is confirmed below. A
# prefix appears as soon as release publication writes its first object, so
# prefix existence alone would let a half-uploaded release win an alias.
#
# See RELEASING.md "Publication authority and ordering" and #8318.
pointer_scratch=""
cleanup_pointer_scratch() {
  if [[ -n "$pointer_scratch" ]]; then rm -rf -- "$pointer_scratch"; fi
  cleanup_immutable_publication
}
pointer_head_object() {
  # 0 = present, 1 = confirmed absent. Any other outcome aborts: "cannot tell"
  # must never read as "absent".
  local key="$1" error="$2"
  if aws s3api head-object --bucket "$bucket" --key "$key" \
      --endpoint-url "$endpoint" --region "$AWS_DEFAULT_REGION" --no-cli-pager >/dev/null 2>"$error"; then
    return 0
  fi
  if grep -Eq 'An error occurred \(404\)|\(NoSuchKey\)' "$error"; then
    return 1
  fi
  cat "$error" >&2
  echo "Could not determine whether s3://${bucket}/${key} exists; refusing to republish pointers." >&2
  exit 1
}
publish_root_pointers() {
  if [[ ! -f dist/schemas/index.json ]]; then
    echo "Missing dist/schemas/index.json; run with --build-latest." >&2
    exit 1
  fi
  local staging listing existing head_error confirmed candidates minor version claimed

  # Scratch inputs stay out of --pointer-output-dir, whose contract is the two
  # published documents and nothing else.
  pointer_scratch="$(mktemp -d "${TMPDIR:-/tmp}/adcp-schema-pointers.XXXXXX")"
  trap cleanup_pointer_scratch EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  staging="${pointer_output_dir:-$pointer_scratch}"
  mkdir -p "$staging"
  listing="$pointer_scratch/listing.json"
  existing="$pointer_scratch/published-index.json"
  head_error="$pointer_scratch/head-error"
  confirmed="$pointer_scratch/confirmed"
  candidates="$pointer_scratch/candidates"

  # Plain --dry-run stays offline. --aws-dry-run runs the whole read-only
  # computation against the real bucket and prints the documents it would
  # publish, which is how to preview the pointer state before a deploy.
  if [[ "$dry_run" -eq 1 && "$aws_dry_run" -eq 0 ]]; then
    echo "Would rebuild and upload schemas/index.json and schemas/latest.json from the published version set"
    return 0
  fi
  if [[ "$dry_run" -eq 0 ]]; then node "$fence_script" "$fence_mode"; fi
  # One delimited listing names every published schemas/<version>/ prefix.
  aws s3api list-objects-v2 --bucket "$bucket" --prefix 'schemas/' --delimiter '/' \
    --endpoint-url "$endpoint" --region "$AWS_DEFAULT_REGION" --no-cli-pager --output json > "$listing"

  # Walk each line newest-first and take the first release whose manifest
  # object actually exists. Typically one HEAD per release line.
  node "$pointer_builder" candidates --source dist/schemas/index.json --listing "$listing" > "$candidates"
  : > "$confirmed"
  claimed=""
  while read -r minor version; do
    [[ -n "$minor" && -n "$version" ]] || continue
    case " $claimed " in *" $minor "*) continue ;; esac
    if pointer_head_object "schemas/${version}/index.json" "$head_error"; then
      claimed="$claimed $minor"
      printf '%s\n' "$version" >> "$confirmed"
    fi
  done < "$candidates"

  rm -f "$existing"
  if pointer_head_object schemas/index.json "$head_error"; then
    aws s3 cp "s3://${bucket}/schemas/index.json" "$existing" \
      --endpoint-url "$endpoint" --region "$AWS_DEFAULT_REGION" \
      --no-cli-pager --no-progress --only-show-errors
  fi

  node "$pointer_builder" build \
    --source dist/schemas/index.json \
    --listing "$listing" \
    --confirmed "$confirmed" \
    --published-index "$existing" \
    --out-index "$staging/index.json" \
    --out-latest "$staging/latest.json"

  if [[ "$dry_run" -eq 1 ]]; then
    echo "Would upload schemas/index.json and schemas/latest.json:"
    cat "$staging/index.json" "$staging/latest.json"
    return 0
  fi

  cp_file "$staging/index.json" schemas/index.json "$revalidate_cache" "application/json; charset=utf-8"
  cp_file "$staging/latest.json" schemas/latest.json "$revalidate_cache" "application/json; charset=utf-8"
}

# Uploads never remove anything, so schemas deleted from main stayed public at
# /schemas/latest/. Delete only those, and only after everything has uploaded, so
# no served schema points at a file that is already gone. The planner refuses
# keys outside schemas/latest/, unmatched trees and implausibly large deletions.
prune_scratch=""
cleanup_prune_scratch() {
  if [[ -n "$prune_scratch" ]]; then rm -rf -- "$prune_scratch"; fi
  cleanup_pointer_scratch
}
prune_latest_schemas() {
  if [[ "$dry_run" -eq 1 && "$aws_dry_run" -eq 0 ]]; then
    echo "Would delete schemas/latest/ files that are no longer in this build"
    return 0
  fi
  local planner="$script_dir/plan-latest-schema-prune.cjs" payload result
  local plan_args=(plan --root dist/schemas/latest)
  prune_scratch="$(mktemp -d "${TMPDIR:-/tmp}/adcp-latest-prune.XXXXXX")"
  trap cleanup_prune_scratch EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  plan_args+=(--listing "$prune_scratch/listing.json" --out-dir "$prune_scratch")
  if [[ "$dry_run" -eq 1 ]]; then plan_args+=(--not-uploaded); fi
  # The AWS CLI follows pagination and prints one merged document.
  aws s3api list-objects-v2 --bucket "$bucket" --prefix 'schemas/latest/' \
    --endpoint-url "$endpoint" --region "$AWS_DEFAULT_REGION" --no-cli-pager --output json > "$prune_scratch/listing.json"
  node "$planner" "${plan_args[@]}"
  if [[ "$dry_run" -eq 1 ]]; then return 0; fi
  for payload in "$prune_scratch"/delete-*.json; do
    [[ -f "$payload" ]] || continue
    result="$prune_scratch/result.json"
    node "$fence_script" "$fence_mode"
    aws s3api delete-objects --bucket "$bucket" --delete "file://$payload" \
      --endpoint-url "$endpoint" --region "$AWS_DEFAULT_REGION" --no-cli-pager --output json > "$result"
    node "$planner" check-result --result "$result"
    node "$fence_script" "$fence_mode"
  done
}

if [[ "$apply_cors" -eq 1 ]]; then
  if [[ "$dry_run" -eq 1 ]]; then
    echo "Would apply public GET/HEAD CORS config to R2 bucket $bucket"
  else
    apply_bucket_cors
  fi
fi

immutable_cache="public, max-age=31536000, immutable"
revalidate_cache="public, no-cache, must-revalidate"

if [[ "$latest_only" -eq 0 ]]; then
if [[ -n "$release_version" ]]; then
  # Exact version scope must not disappear from mutable directory discovery.
  sync_schema_tree "dist/schemas/$release_version" "schemas/$release_version" "$immutable_cache"
else
for schema_dir in dist/schemas/*; do
  if [[ ! -d "$schema_dir" ]]; then
    continue
  fi
  schema_version="$(basename "$schema_dir")"
  if [[ "$schema_version" == "latest" || ( -n "$release_version" && "$schema_version" != "$release_version" ) ]]; then
    continue
  fi
  sync_schema_tree "$schema_dir" "schemas/$schema_version" "$immutable_cache"
done
fi
fi
if [[ "$skip_latest" -eq 0 ]]; then
  # Never upload dist/schemas/index.json directly: the published pointers must
  # always go through the authority filter in publish_root_pointers.
  publish_root_pointers
  if [[ -d dist/schemas/latest ]]; then
    cp_schema_tree dist/schemas/latest schemas/latest "$revalidate_cache"
  fi
fi

if [[ -n "$release_version" ]]; then
  sync_compliance_tree "dist/compliance/$release_version" "compliance/$release_version" "$immutable_cache"
elif [[ "$latest_only" -eq 0 ]]; then
  exclude_latest=1 sync_compliance_tree dist/compliance compliance "$immutable_cache"
fi
if [[ "$skip_latest" -eq 0 && -d dist/compliance/latest ]]; then
  cp_compliance_tree dist/compliance/latest compliance/latest "$revalidate_cache"
fi

if [[ -n "$release_version" ]]; then
  cp_file "dist/protocol/$release_version.tgz" "protocol/$release_version.tgz" "$immutable_cache" "application/gzip"
  cp_file "dist/protocol/$release_version.tgz.sha256" "protocol/$release_version.tgz.sha256" "$immutable_cache" "text/plain; charset=utf-8"
  cp_file "dist/protocol/$release_version.tgz.sig" "protocol/$release_version.tgz.sig" "$immutable_cache" "application/octet-stream"
  cp_file "dist/protocol/$release_version.tgz.crt" "protocol/$release_version.tgz.crt" "$immutable_cache" "application/x-pem-file"
elif [[ "$latest_only" -eq 0 ]]; then
exclude_latest=1 sync_filtered dist/protocol protocol "$immutable_cache" "application/gzip" "*.tgz"
exclude_latest=1 cp_filtered_recursive dist/protocol protocol "$revalidate_cache" "text/plain; charset=utf-8" "*.sha256"
exclude_latest=1 cp_filtered_recursive dist/protocol protocol "$revalidate_cache" "application/octet-stream" "*.sig"
exclude_latest=1 cp_filtered_recursive dist/protocol protocol "$revalidate_cache" "application/x-pem-file" "*.crt"

fi

if [[ "$skip_latest" -eq 0 && -f dist/protocol/latest.tgz ]]; then
  cp_file dist/protocol/latest.tgz protocol/latest.tgz "$revalidate_cache" "application/gzip"
fi
if [[ "$skip_latest" -eq 0 && -f dist/protocol/latest.tgz.sha256 ]]; then
  cp_file dist/protocol/latest.tgz.sha256 protocol/latest.tgz.sha256 "$revalidate_cache" "text/plain; charset=utf-8"
fi
if [[ "$skip_latest" -eq 0 && -f dist/protocol/latest.tgz.sig ]]; then
  cp_file dist/protocol/latest.tgz.sig protocol/latest.tgz.sig "$revalidate_cache" "application/octet-stream"
fi
if [[ "$skip_latest" -eq 0 && -f dist/protocol/latest.tgz.crt ]]; then
  cp_file dist/protocol/latest.tgz.crt protocol/latest.tgz.crt "$revalidate_cache" "application/x-pem-file"
fi

if [[ "$latest_only" -eq 1 && -d dist/schemas/latest ]]; then
  prune_latest_schemas
fi

printf 'Planned source set: %s files (%s bytes) for r2://%s via %s\n' "$planned_count" "$planned_bytes" "$bucket" "$endpoint"
