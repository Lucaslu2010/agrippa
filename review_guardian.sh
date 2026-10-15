#!/bin/zsh
set -euo pipefail

project_dir="/Users/lucaslu/Documents/harnessdev"
deadline="2026-09-15 06:30:00"
now_epoch=$(date +%s)
deadline_epoch=$(date -j -f "%Y-%m-%d %H:%M:%S" "$deadline" +%s)
if (( now_epoch >= deadline_epoch )); then
  exit 0
fi

lock_dir="$project_dir/.review-lock"
if ! mkdir "$lock_dir" 2>/dev/null; then
  exit 0
fi
trap 'rmdir "$lock_dir"' EXIT

report_tmp="/tmp/guardian-code-review-$$.md"
trap 'rmdir "$lock_dir" 2>/dev/null || true; rm -f "$report_tmp"' EXIT

/Users/lucaslu/.local/bin/codex exec \
  --skip-git-repo-check \
  --ephemeral \
  --sandbox read-only \
  -C "$project_dir" \
  -o "$report_tmp" \
  "Review the guardian project under guardian/ from the code side. Look for correctness mistakes, broken or misleading buttons and flows, accessibility and UX problems visible from code, security issues, and missing test coverage. Run relevant safe tests. Do not edit any files. Return only a concise Markdown review section with a timestamp, verified findings (severity and exact file/line references), and verification results. Do not claim a finding is resolved unless the current source directly proves the fix." > /tmp/guardian-code-review-codex-output.log 2>&1

if [[ -s "$report_tmp" ]]; then
  {
    print "\n\n## Automated review $(date '+%Y-%m-%d %H:%M:%S %Z')\n"
    cat "$report_tmp"
  } >> "$project_dir/problems.md"
fi
