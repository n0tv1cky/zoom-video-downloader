#!/bin/bash
# Runs the Zoom recordings sync unattended (launchd), then emails a report.
#
# Run by the automation hub (projects/automation-hub), which owns the
# schedule, pausing, locking and keep-awake, straight from this repo.
# THIS USED TO SHELL OUT TO `claude -p` TO SUMMARIZE THE LOG AND SEND AN
# iMESSAGE. Both are gone. Two independent reasons:
#
# 1. iMessage-to-self silently doesn't alert (Apple suppresses notifications
#    for messages sent to yourself from one of your own signed-in devices),
#    and PushNotification/Remote Control wasn't reliably reachable from an
#    unattended `-p` run either (its pairing needs an interactive session).
#    Email has none of these delivery quirks.
# 2. The Claude call's only real job -- read the finished log, summarize it,
#    and decide if a same-day retry is worth queuing -- turned out to be
#    plain pattern-matching against a small, closed set of error strings
#    download-recordings.mjs itself throws, not something that ever actually
#    needed LLM judgment. send-report.mjs does that matching directly now
#    (see its NON_TRANSIENT_PATTERNS list), at zero cost/latency and with no
#    dependency on a `claude` install or API key on this machine.
#
# THE SYNC STILL RUNS DIRECTLY IN BASH, NOT VIA ANY AI TOOL CALL. An earlier
# design had Claude run download-recordings.mjs itself via its Bash tool, and
# broke twice the same way: the sync can legitimately outrun any Bash-tool
# timeout (tried 60s, then the 600s max), the tool call gets backgrounded,
# and the model declared "waiting for completion" as its FINAL reply instead
# of blocking on the result -- which ended the session and killed the
# still-running sync mid-upload (confirmed via the state file: downloads left
# half-finished, one file orphaned on disk with no state entry at all, on
# 2026-08-25). Running the sync as a plain synchronous bash command has no
# such timeout and no such failure mode.

set -euo pipefail

RETRY_FLAG=~/.zoom-recordings-sync/retry-pending
SYNC_LOG=~/.zoom-recordings-sync/last-sync-output.log
is_retry=false
[ "${1:-}" = "--retry" ] && is_retry=true

retry_tag=""
if $is_retry; then retry_tag=" (retry)"; fi
echo "===== $(date "+%Y-%m-%d %H:%M:%S %Z") — run start${retry_tag} ====="


# (The hub now holds caffeinate -i for the whole run.) Why it matters: on 2026-08-20 the laptop was awake
# when launchd fired at 9am but went to idle sleep partway through, killing
# an in-flight request. -i (not -s) only blocks *idle* sleep for the wrapped
# process's lifetime and releases automatically when it exits -- it won't
# stop a manual lid-close/power-button sleep, and it doesn't hold the
# machine awake outside of this one call. No artificial timeout here (unlike
# the Bash tool's), so a long download/upload just runs to completion.
#
# download-recordings.mjs runs headless by default now (real Google Chrome
# via channel: "chrome", no visible window) -- so this no longer needs the
# lid open at 9am, only awake (which caffeinate -i above still can't
# guarantee against a manual lid-close, only idle sleep).
# Right after a scheduled wake the network often isn't up yet -- confirmed
# live 2026-10-10: the 09:00 run and its 09:31 retry both crashed on
# "getaddrinfo ENOTFOUND", and neither could even email its crash report.
# Wait up to 5 minutes for DNS before starting instead of failing outright;
# if it never comes up, run anyway so the normal crash/retry path applies.
for _ in $(seq 1 30); do
  if node -e "require('dns').lookup('oauth2.googleapis.com', (e) => process.exit(e ? 1 : 0))" 2>/dev/null; then break; fi
  sleep 10
done

set +e
# ZOOM_SYNC_SKIP_AUTO_REPORT tells download-recordings.mjs not to email its
# own report -- this script already captures the same output to $SYNC_LOG
# and calls send-report.mjs itself below, with its own retry-tracking logic.
# Without this, a scheduled run would get double-emailed (once by
# download-recordings.mjs's own auto-report, once by this script).
ZOOM_SYNC_SKIP_AUTO_REPORT=1 node /Users/n0tv1cky/Documents/Personal/masters/projects/zoom-recordings/download-recordings.mjs > "$SYNC_LOG" 2>&1
sync_exit=$?
set -e

echo "----- sync finished (exit $sync_exit); generating report -----"

# send-report.mjs reads $SYNC_LOG, emails a report, and prints exactly one
# line -- RETRY or NO-RETRY -- which is all we consume from stdout here.
# Its own diagnostic/warning output goes to stderr so it shows up in this
# log without contaminating that one line.
set +e
retry_verdict=$(node /Users/n0tv1cky/Documents/Personal/masters/projects/zoom-recordings/send-report.mjs "$sync_exit" "$SYNC_LOG" $($is_retry && echo --retry))
report_exit=$?
set -e
echo "Report verdict: ${retry_verdict:-<none, report script failed with exit $report_exit>}"

# SAME-DAY RETRY: gated on send-report.mjs's own RETRY/NO-RETRY verdict
# alone, NOT on $sync_exit -- download-recordings.mjs only exits non-zero on
# a fatal crash, but a per-recording failure (one bad Zoom link) is
# non-fatal by design and leaves $sync_exit at 0 even though the SUMMARY
# line's fail count is > 0 (confirmed live 2026-08-30: a Navigation timeout
# on one link, 2 other recordings uploaded fine in the same exit-0 run).
# Gating on $sync_exit alone silently skipped same-day retry for exactly
# that case. send-report.mjs already accounts for both $sync_exit and the
# SUMMARY fail count when it prints RETRY/NO-RETRY, so trust that verdict
# directly here.
#
# retry-if-needed.sh (its own launchd job, see
# com.n0tv1cky.zoom-recordings-retry.plist) checks $RETRY_FLAG on a timer
# that also catches up right after the Mac wakes from sleep, and if it's set
# for today, calls this script again with --retry. A --retry run does NOT
# re-arm the flag on failure, so this is at most one extra attempt per day
# -- a second same-day failure is left for tomorrow's normal scheduled run
# (state file already makes that safe/idempotent; see README).
if ! $is_retry; then
  if [ "$retry_verdict" = "RETRY" ]; then
    date +%F > "$RETRY_FLAG"
    echo "Same-day retry queued (fires next wake/check via retry-if-needed.sh)."
  else
    echo "No same-day retry needed."
  fi
fi

# The hub's standard result, from the sync's SUMMARY line.
if [ -n "${HUB_RESULT_FILE:-}" ]; then
  SYNC_EXIT=$sync_exit node -e '
const fs = require("fs");
const m = /^SUMMARY: downloaded=(\d+) uploaded=(\d+) fail=(\d+)/m.exec(fs.readFileSync(process.argv[1], "utf8"));
const [d, u, f] = m ? m.slice(1).map(Number) : [0, 0, 0];
const failed = process.env.SYNC_EXIT !== "0" || f > 0;
const parts = [d && `${d} downloaded`, u && `${u} uploaded`, f && `${f} failed`].filter(Boolean);
fs.writeFileSync(process.env.HUB_RESULT_FILE, JSON.stringify({
  result: failed ? "failed" : d || u ? "ok" : "nothing",
  summary: parts.join(", ") || (m ? "nothing new" : "no summary from the sync") }));
' "$SYNC_LOG" || true
fi

echo "===== $(date "+%Y-%m-%d %H:%M:%S %Z") — run end${retry_tag} (exit $sync_exit) ====="
exit $sync_exit
