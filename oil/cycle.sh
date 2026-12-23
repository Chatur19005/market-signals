#!/usr/bin/env bash
# One Bot 4 cycle: latest code from main, load saved state from the oil-state branch,
# run the Oil bot, save the results back to oil-state (kept off main so the website is not republished).
set -u
cd "$GITHUB_WORKSPACE"
mkdir -p oil/data

if git fetch -q --depth=1 origin main; then git checkout -q FETCH_HEAD -- oil/oil_bot.py oil/oil_core.py || true; fi

if git fetch -q --depth=1 origin oil-state 2>/dev/null; then
  git show FETCH_HEAD:oil.json > oil/data/oil.json 2>/dev/null || rm -f oil/data/oil.json
fi
# the signal bot's state holds the Telegram chat it found
if git fetch -q --depth=1 origin bot-state 2>/dev/null; then git show FETCH_HEAD:state.json > oil/data/bot-state.json 2>/dev/null || true; fi

python oil/oil_bot.py || echo "Oil bot failed this cycle; will try again next cycle"

[ -s oil/data/oil.json ] || exit 0
tmp="$RUNNER_TEMP/oils"
git worktree remove --force "$tmp" 2>/dev/null || true
rm -rf "$tmp"; git worktree prune
cp oil/data/oil.json "$RUNNER_TEMP/oil.json"
if git fetch -q --depth=1 origin oil-state 2>/dev/null; then
  git worktree add -q "$tmp" FETCH_HEAD && cd "$tmp" && git checkout -q -B oil-state
else
  git worktree add -q --detach "$tmp" && cd "$tmp" && git checkout -q --orphan oil-state && git rm -rf -q . 2>/dev/null || true
fi
cp "$RUNNER_TEMP/oil.json" oil.json
git add oil.json
if git diff --cached --quiet; then
  echo "Oil state unchanged"
else
  git commit -q -m "oil-bot: update state"
  for i in 1 2 3; do git push -q origin oil-state && break; sleep 5; done
fi
cd "$GITHUB_WORKSPACE"
git worktree remove --force "$tmp" 2>/dev/null || true
