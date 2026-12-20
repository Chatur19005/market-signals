#!/usr/bin/env bash
# One Bot 2 cycle: latest code from main, load saved state + candle cache from the ml-state branch,
# run the ML bot, save the results back to ml-state (kept off main so the website is not republished).
set -u
cd "$GITHUB_WORKSPACE"
mkdir -p ml/data

if git fetch -q --depth=1 origin main; then git checkout -q FETCH_HEAD -- ml/ml_bot.py || true; fi

if git fetch -q --depth=1 origin ml-state 2>/dev/null; then
  git show FETCH_HEAD:ml.json > ml/data/ml.json 2>/dev/null || rm -f ml/data/ml.json
fi
# the BTC candle cache stays on this runner's disk between cycles (downloaded once per 5.5-hour run, not committed)
# the signal bot's state holds the Telegram chat it found
if git fetch -q --depth=1 origin bot-state 2>/dev/null; then git show FETCH_HEAD:state.json > ml/data/bot-state.json 2>/dev/null || true; fi

python ml/ml_bot.py || echo "ML bot failed this cycle; will try again next cycle"

[ -s ml/data/ml.json ] || exit 0
tmp="$RUNNER_TEMP/mls"
git worktree remove --force "$tmp" 2>/dev/null || true
rm -rf "$tmp"; git worktree prune
cp ml/data/ml.json "$RUNNER_TEMP/ml.json"
if git fetch -q --depth=1 origin ml-state 2>/dev/null; then
  git worktree add -q "$tmp" FETCH_HEAD && cd "$tmp" && git checkout -q -B ml-state
else
  git worktree add -q --detach "$tmp" && cd "$tmp" && git checkout -q --orphan ml-state && git rm -rf -q . 2>/dev/null || true
fi
cp "$RUNNER_TEMP/ml.json" ml.json
git add ml.json
if git diff --cached --quiet; then
  echo "ML state unchanged"
else
  git commit -q -m "ml-bot: update state"
  for i in 1 2 3; do git push -q origin ml-state && break; sleep 5; done
fi
cd "$GITHUB_WORKSPACE"
git worktree remove --force "$tmp" 2>/dev/null || true
