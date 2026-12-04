#!/bin/sh
# Agent PokePets hook. Forwards the hook event (stdin JSON) to the running app.
# It never blocks or fails the agent: short timeouts, no output, always exit 0.
agent="${1:-claude}"
dir="$HOME/.agent-pokepets"
if [ ! -r "$dir/token" ]; then cat >/dev/null 2>&1; exit 0; fi
port=$(cat "$dir/port" 2>/dev/null || echo 47621)
/usr/bin/curl -s -o /dev/null -m 1 --connect-timeout 0.3 -X POST \
  -H "Content-Type: application/json" \
  -H "X-PokePets-Token: $(cat "$dir/token")" \
  -H "X-T3-Thread: ${T3CODE_THREAD_ID-}" \
  -H "X-Bundle-Id: ${__CFBundleIdentifier-}" \
  -H "X-Term-Program: ${TERM_PROGRAM-}" \
  -H "X-Codex-Home: ${CODEX_HOME-}" \
  --data-binary @- "http://127.0.0.1:$port/hook?agent=$agent" >/dev/null 2>&1
exit 0
