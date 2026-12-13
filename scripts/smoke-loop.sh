#!/usr/bin/env bash
# Runs `npm run test:browser` up to N times (default 20), keeping each run's full output in DIR
# (default /tmp/shisuko-smoke-loop), and stops at the first failure: the way to catch a flake
# with its evidence. CHROMIUM_PATH as for the smoke itself.
# usage: scripts/smoke-loop.sh [N] [DIR]
set -u
n=${1:-20}
dir=${2:-/tmp/shisuko-smoke-loop}
mkdir -p "$dir"
cd "$(dirname "$0")/.."
for i in $(seq 1 "$n"); do
  timeout 300 npm run test:browser > "$dir/run-$i.log" 2>&1
  status=$?
  echo "run $i exit $status" | tee -a "$dir/summary.txt"
  if [ "$status" -ne 0 ]; then
    echo "failed at run $i: $dir/run-$i.log" | tee -a "$dir/summary.txt"
    exit 1
  fi
done
echo "$n passes" | tee -a "$dir/summary.txt"
