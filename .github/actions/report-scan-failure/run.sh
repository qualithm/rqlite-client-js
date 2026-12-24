#!/usr/bin/env bash
# Vendored by dx audit sync from dx/.github/actions/report-scan-failure/run.sh. Do not edit; change the source and run dx audit sync.
# Implementation for the report-scan-failure composite action. See action.yaml for inputs.
set -euo pipefail

: "${MODE:?}" "${TITLE:?}"

# Issues file on the org's private tracker; SOURCE_REPO records where
# the failing scan ran. Titles carry the repo name, so dedup is unaffected by the move.
REPO="qualithm/pm"
SOURCE_REPO="${SOURCE_REPO:?}"

# Labels to apply and dedup under; accept space- or comma-separated input.
LABELS="${LABELS:-security-audit}"
LABELS="${LABELS//,/ }"
read -ra dedup_labels <<<"$LABELS"
dedup_query="$(IFS=,; printf '%s' "${dedup_labels[*]}")"

# The Engineering board, and the Status values that mean a session holds the issue.
# Claims are made through Status and leave issues unassigned.
BOARD=3
CLAIMED_STATUSES='["In progress","In review","Blocked"]'

# Remediation deadlines by severity, in days from filing (README.md states them).
SEVERITY="${SEVERITY:-high}"
case "$SEVERITY" in
critical) due_days=7 ;;
high) due_days=30 ;;
medium) due_days=90 ;;
low) due_days=180 ;;
*)
  echo "report-scan-failure: unknown severity: ${SEVERITY} (critical, high, medium or low)" >&2
  exit 1
  ;;
esac
# GNU date on the runners; BSD date where the tests run on a Mac.
due="$(date -u -d "+${due_days} days" +%F 2>/dev/null || date -u -v+"${due_days}"d +%F)"
today="$(date -u +%F)"

# Every issue under the dedup labels, open or closed, matched on the exact title. The REST
# list, not search: the search index is eventually consistent. The title reaches jq through
# --arg, never spliced into the program.
issues="$(gh api -X GET "repos/${REPO}/issues" -f state=all -f "labels=${dedup_query}" \
  -f per_page=100 --paginate |
  jq -s --arg title "$TITLE" \
    '[add // [] | .[] | select(.pull_request == null and .title == $title)
      | {number, state, closed_at, body: (.body // "")}]')"
existing="$(jq -r '[.[] | select(.state == "open")][0].number // empty' <<<"$issues")"

header="**Severity:** ${SEVERITY} · **Due:** ${due}"

# A severity's rank, higher for sooner deadlines.
severity_rank() {
  case "$1" in
  critical) echo 4 ;;
  high) echo 3 ;;
  medium) echo 2 ;;
  low) echo 1 ;;
  *) echo 0 ;;
  esac
}

# Image digests a finding was flagged in, kept under this heading at the end of the body so a later
# resolve can tell whether cloud still deploys one of them.
DIGEST_HEADING="### Flagged digests"
MAX_DIGESTS=20

# The flagged digests listed in an issue body, one per line, newest first.
flagged_digests() {
  printf '%s\n' "$1" | tr -d '\r' | awk -v heading="$DIGEST_HEADING" '
    $0 == heading { inside = 1; next }
    inside && /^#/ { inside = 0 }
    inside' | grep -oE 'sha256:[0-9a-f]{64}' || true
}

# A body with its flagged-digest section replaced by the given digests (none drops the section).
with_digests() {
  local body="$1" digests="$2"
  body="$(printf '%s\n' "$body" | tr -d '\r' | awk -v heading="$DIGEST_HEADING" '
    $0 == heading { inside = 1; next }
    inside && /^#/ { inside = 0 }
    !inside')"
  if [[ -n "$digests" ]]; then
    # shellcheck disable=SC2016 # literal backticks around each digest.
    body="${body}

${DIGEST_HEADING}
$(printf '%s\n' "$digests" | sed 's/.*/- `&`/')"
  fi
  printf '%s' "$body"
}

case "$MODE" in
report)
  if [[ -z "$existing" ]]; then
    # A same-title issue closed while its deadline still runs (a run elsewhere resolved it
    # early) hands its severity line on, so re-filing never resets the clock. A fresh line
    # wins only when it falls due sooner.
    carried="$(jq -r --arg today "$today" --arg due "$due" '
      [.[] | select(.state == "closed")] | sort_by(.closed_at) | last // {}
      | (.body // "") | split("\n")[0] | rtrimstr("\r") as $line
      | ($line | capture("^\\*\\*Severity:\\*\\* (?<severity>[a-z]+) · \\*\\*Due:\\*\\* (?<due>[0-9]{4}-[0-9]{2}-[0-9]{2})$")?)
      | select(.due >= $today and .due <= $due)
      | "\(.severity)\t\($line)"' <<<"$issues")"
    if [[ -n "$carried" ]]; then
      SEVERITY="${carried%%$'\t'*}"
      header="${carried#*$'\t'}"
    fi
  fi
  LABELS="$LABELS severity:${SEVERITY}"

  # Ensure every requested label exists before `gh issue create --label` can
  # attach it. `security-audit` and `off-board` are the off-the-Engineering-board
  # markers (issue-templates/add-to-project.yaml excludes both) and keep their
  # canonical styling. Any other label is created if missing with a neutral
  # colour. --force makes the marker creates idempotent.
  for l in $LABELS; do
    case "$l" in
    security-audit)
      gh label create security-audit --repo "$REPO" --color "b60205" --force \
        --description "Automated scan failure filed by report-scan-failure; kept off the Engineering board" \
        >/dev/null
      ;;
    off-board)
      gh label create off-board --repo "$REPO" --color "5319e7" --force \
        --description "Automation-filed issue kept off the Engineering board" \
        >/dev/null
      ;;
    *)
      gh label create "$l" --repo "$REPO" --color "ededed" >/dev/null 2>&1 || true
      ;;
    esac
  done

  label_args=()
  for l in $LABELS; do label_args+=(-f "labels[]=$l"); done

  if [[ -n "$existing" ]]; then
    current="$(jq -r --argjson n "$existing" '.[] | select(.number == $n) | .body' <<<"$issues")"
    first="$(printf '%s\n' "$current" | head -n 1 | tr -d '\r')"
    filed="$(sed -nE 's/^\*\*Severity:\*\* ([a-z]+) · .*/\1/p' <<<"$first")"
    # A finding that has risen since filing takes the new severity's label and a due date from
    # today; one that has fallen keeps the filed line, so a deadline never slips.
    raised=false
    if [[ -n "$filed" ]] && (($(severity_rank "$SEVERITY") > $(severity_rank "$filed"))); then
      raised=true
      gh issue edit "$existing" --repo "$REPO" --add-label "severity:${SEVERITY}" \
        --remove-label "severity:${filed}" >/dev/null
      echo "report-scan-failure: raised issue #${existing} from ${filed} to ${SEVERITY}"
    fi
    if [[ -n "${BODY:-}" ]]; then
      # A caller that supplies a body owns the issue's contents: refresh them in place so a
      # report whose value lives in the body (a table of findings) can't go stale, and stay
      # silent when nothing changed so a recurring finding doesn't accrue a comment per run.
      # Keep the severity line the issue was filed with, so its due date never moves, unless the
      # finding has risen.
      if [[ "$raised" == false && "$first" == "**Severity:**"* ]]; then
        header="$first"
      fi
      BODY="${header}

${BODY}"
      # The digests already listed stay, even on a report that names none, so a later resolve can
      # still see them.
      merged="$( (tr -c '0-9a-z:' '\n' <<<"${DIGESTS:-}"; flagged_digests "$current") |
        grep -oE '^sha256:[0-9a-f]{64}$' | awk '!seen[$0]++' | head -n "$MAX_DIGESTS" || true)"
      BODY="$(with_digests "$BODY" "$merged")"
      if [[ "$(printf '%s' "$current" | tr -d '\r')" == "$(printf '%s' "$BODY" | tr -d '\r')" ]]; then
        echo "report-scan-failure: issue #${existing} already up to date"
      else
        gh issue edit "$existing" --repo "$REPO" --body "$BODY" >/dev/null
        echo "report-scan-failure: refreshed body of issue #${existing}"
      fi
    else
      if [[ "$raised" == true ]]; then
        rest="$(printf '%s\n' "$current" | tr -d '\r' | tail -n +2)"
        gh issue edit "$existing" --repo "$REPO" --body "${header}
${rest}" >/dev/null
      fi
      gh issue comment "$existing" --repo "$REPO" --body "Still failing as of ${RUN_URL}."
      echo "report-scan-failure: bumped existing issue #${existing}"
    fi
  else
    body="${BODY:-}"
    if [[ -z "$body" ]]; then
      body="### Why
The scheduled scan is failing, which means it found something real rather than a one-off flake
— someone needs to look at the failing run and fix the underlying problem.

### Scope / contract
Investigate the failing run linked below, determine the root cause, and resolve it (dependency
bump, code fix, or a documented, justified suppression). Do not silence the check without
addressing the finding.

### Acceptance
- [ ] Root cause identified
- [ ] Fix applied
- [ ] The workflow passes again on ${SOURCE_REPO}

### Links
- Source repo: https://github.com/${SOURCE_REPO}
- Failing run: ${RUN_URL}"
    fi
    body="${header}

${body}"
    if [[ -n "${DIGESTS:-}" ]]; then
      body="$(with_digests "$body" "$(tr -c '0-9a-z:' '\n' <<<"$DIGESTS" |
        grep -oE '^sha256:[0-9a-f]{64}$' | awk '!seen[$0]++' | head -n "$MAX_DIGESTS")")"
    fi
    # REST rather than `gh issue create`: newer gh resolves repository.defaultBranchRef over
    # GraphQL first, which needs contents:read — a permission the issue-filing app token
    # doesn't hold — so every new issue failed with "Resource not accessible by integration".
    # POST /repos/{owner}/{repo}/issues needs issues:write alone.
    url="$(gh api "repos/${REPO}/issues" -f "title=$TITLE" -f "body=$body" "${label_args[@]}" --jq .html_url)"
    echo "report-scan-failure: filed ${url}"
  fi
  ;;
resolve)
  # Only the branch the check runs on for real may close what its red run filed: the default
  # branch, which ships, unless the caller names the branch it scans.
  resolve_branch="${RESOLVE_BRANCH:-${DEFAULT_BRANCH:-}}"
  if [[ -z "$resolve_branch" || "${REF:-}" != "refs/heads/${resolve_branch}" ]]; then
    echo "report-scan-failure: ${REF:-an unknown ref} is not ${resolve_branch:-the default branch}; leaving any open issue"
    exit 0
  fi
  if [[ -z "$existing" ]]; then
    echo "report-scan-failure: no open issue to resolve"
    exit 0
  fi
  # A clean release only fixes what runs once cloud deploys it: while any cloud branch still pins a
  # digest the issue flagged, the finding is live there, so the issue stays open.
  flagged="$(flagged_digests "$(jq -r --argjson n "$existing" '.[] | select(.number == $n) | .body' <<<"$issues")")"
  if [[ -n "$flagged" ]]; then
    if [[ -z "${CLOUD_TOKEN:-}" ]]; then
      echo "report-scan-failure: issue #${existing} flags image digests and no cloud-token was given to check them; leaving it open"
      exit 0
    fi
    # An auth header passed through git's environment config, not the URL or the command line, so
    # neither a git message nor the process list shows it; the runner masks only the raw token.
    encoded="$(printf 'x-access-token:%s' "$CLOUD_TOKEN" | base64 | tr -d '\n')"
    echo "::add-mask::${encoded}"
    export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.https://github.com/.extraheader"
    export GIT_CONFIG_VALUE_0="AUTHORIZATION: basic ${encoded}"
    pinned_on=()
    for branch in development test main; do
      dir="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/cloud.XXXXXX")"
      if ! git clone --quiet --depth 1 --branch "$branch" --filter=blob:none --sparse \
        https://github.com/qualithm/cloud.git "$dir/cloud" ||
        ! git -C "$dir/cloud" sparse-checkout set helm || [[ ! -d "$dir/cloud/helm" ]]; then
        echo "::warning::report-scan-failure: could not read cloud ${branch}; leaving issue #${existing} open"
        exit 0
      fi
      while read -r digest; do
        if grep -rqF "$digest" "$dir/cloud/helm"; then
          pinned_on+=("${branch}")
          break
        fi
      done <<<"$flagged"
      rm -rf "$dir"
    done
    if ((${#pinned_on[@]} > 0)); then
      note="The scan is clean again, but cloud ${pinned_on[*]} still pins a flagged digest; leaving this open until the fix is promoted."
      last="$(gh api --paginate "repos/${REPO}/issues/${existing}/comments" |
        jq -rs 'add // [] | .[-1].body // ""')"
      if [[ "$last" != "$note" ]]; then
        gh issue comment "$existing" --repo "$REPO" --body "$note"
      fi
      echo "report-scan-failure: issue #${existing} flags a digest cloud ${pinned_on[*]} still pins; leaving it open"
      exit 0
    fi
  fi
  assignees="$(gh issue view "$existing" --repo "$REPO" --json assignees --jq '.assignees | length')"
  if [[ "$assignees" -ne 0 ]]; then
    echo "report-scan-failure: issue #${existing} is assigned; leaving it for whoever is fixing it"
    exit 0
  fi
  # shellcheck disable=SC2016 # GraphQL variables, not shell expansions.
  query='query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) { issue(number: $number) {
      projectItems(first: 20) { nodes {
        project { number }
        fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
      } }
    } }
  }'
  if ! items="$(gh api graphql -f "query=${query}" -f "owner=${REPO%%/*}" -f "name=${REPO#*/}" \
    -F "number=${existing}")"; then
    echo "::warning::report-scan-failure: could not read the board Status of issue #${existing}; leaving it open"
    exit 0
  fi
  status="$(jq -r --argjson board "$BOARD" \
    '[.data.repository.issue.projectItems.nodes[]? | select(.project.number == $board)
      | .fieldValueByName.name // empty][0] // empty' <<<"$items")"
  if jq -e --arg status "$status" 'index($status) != null' <<<"$CLAIMED_STATUSES" >/dev/null; then
    echo "report-scan-failure: issue #${existing} is ${status} on the board; leaving it for whoever holds it"
    exit 0
  fi
  gh issue comment "$existing" --repo "$REPO" \
    --body "Resolved automatically — the workflow passed again on ${resolve_branch} with nobody holding the issue."
  gh issue close "$existing" --repo "$REPO"
  echo "report-scan-failure: auto-closed issue #${existing}"
  ;;
*)
  echo "report-scan-failure: unknown mode: ${MODE}" >&2
  exit 1
  ;;
esac
