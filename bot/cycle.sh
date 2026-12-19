#!/usr/bin/env bash
# One bot cycle: pick up the latest bot code, load the saved trades, run the bot, save the trades.
# Called every 15 minutes by .github/workflows/signals.yml.
set -u
cd "$GITHUB_WORKSPACE"

# Latest bot code from main (so edits on GitHub apply without waiting for the next round)
if git fetch -q --depth=1 origin main; then git checkout -q FETCH_HEAD -- bot/signal-bot.mjs || true; fi

# Load open trades and history from the bot-state branch
if git fetch -q --depth=1 origin bot-state 2>/dev/null; then
  git show FETCH_HEAD:state.json > bot/state.json || true
fi

node bot/signal-bot.mjs || echo "Bot run failed this cycle; will try again next cycle"

# Save trades to the bot-state branch (kept off main so the website is not republished)
tmp="$RUNNER_TEMP/st"
git worktree remove --force "$tmp" 2>/dev/null || true
rm -rf "$tmp"; git worktree prune
cp bot/state.json "$RUNNER_TEMP/state.json"
if git fetch -q --depth=1 origin bot-state 2>/dev/null; then
  git worktree add -q "$tmp" FETCH_HEAD && cd "$tmp" && git checkout -q -B bot-state
else
  git worktree add -q --detach "$tmp" && cd "$tmp" && git checkout -q --orphan bot-state && git rm -rf -q .
fi
cp "$RUNNER_TEMP/state.json" state.json
git add state.json
if [ -s "${FLOW_FILE:-/nonexistent}" ]; then cp "$FLOW_FILE" flow-btc.json && git add flow-btc.json; fi
if git diff --cached --quiet; then
  echo "State unchanged"
else
  git commit -q -m "bot: update state"
  for i in 1 2 3; do git push -q origin bot-state && break; sleep 5; done
fi
cd "$GITHUB_WORKSPACE"
git worktree remove --force "$tmp" 2>/dev/null || true
