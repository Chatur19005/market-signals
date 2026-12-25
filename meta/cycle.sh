#!/usr/bin/env bash
# One Bot 5 cycle: latest code from main, load saved state from the meta-state branch,
# run Bot 5, save the results back to meta-state (kept off main so the website is not republished).
set -u
cd "$GITHUB_WORKSPACE"
mkdir -p meta/data

if git fetch -q --depth=1 origin main; then git checkout -q FETCH_HEAD -- meta/meta_bot.py meta/meta_core.py oil/oil_bot.py oil/oil_core.py || true; fi

if git fetch -q --depth=1 origin meta-state 2>/dev/null; then
  git show FETCH_HEAD:meta.json > meta/data/meta.json 2>/dev/null || rm -f meta/data/meta.json
fi
# the signal bot's state holds the Telegram chat it found
if git fetch -q --depth=1 origin bot-state 2>/dev/null; then git show FETCH_HEAD:state.json > meta/data/bot-state.json 2>/dev/null || true; fi

python meta/meta_bot.py || echo "Bot 5 failed this cycle; will try again next cycle"

[ -s meta/data/meta.json ] || exit 0
tmp="$RUNNER_TEMP/metas"
git worktree remove --force "$tmp" 2>/dev/null || true
rm -rf "$tmp"; git worktree prune
cp meta/data/meta.json "$RUNNER_TEMP/meta.json"
if git fetch -q --depth=1 origin meta-state 2>/dev/null; then
  git worktree add -q "$tmp" FETCH_HEAD && cd "$tmp" && git checkout -q -B meta-state
else
  git worktree add -q --detach "$tmp" && cd "$tmp" && git checkout -q --orphan meta-state && git rm -rf -q . 2>/dev/null || true
fi
cp "$RUNNER_TEMP/meta.json" meta.json
git add meta.json
if git diff --cached --quiet; then
  echo "Bot 5 state unchanged"
else
  git commit -q -m "meta-bot: update state"
  for i in 1 2 3; do git push -q origin meta-state && break; sleep 5; done
fi
cd "$GITHUB_WORKSPACE"
git worktree remove --force "$tmp" 2>/dev/null || true
