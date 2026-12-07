#!/bin/sh
# Agent PokePets hook. Forwards the hook event (stdin JSON) to the running app.
# Uses short timeouts and always exits 0. Antigravity requires a JSON response.
# If the app isn't running and "Wake with agents" is on, a new prompt or session opens it.
agent="${1:-claude}"
event="${2:-}"
finish() {
  if [ "$agent" = antigravity ]; then
    case "$event" in
      PreToolUse) printf '%s\n' '{"decision":"allow"}' ;;
      Stop) printf '%s\n' '{"decision":"stop"}' ;;
      *) printf '%s\n' '{}' ;;
    esac
  fi
  exit 0
}

dir="$HOME/.agent-pokepets"
if [ ! -r "$dir/token" ]; then cat >/dev/null 2>&1; finish; fi
port=$(cat "$dir/port" 2>/dev/null || echo 47621)
payload=$(cat)
timeout=1
[ "$agent" != antigravity ] || timeout=0.3
printf '%s' "$payload" | /usr/bin/curl -s -o /dev/null -m "$timeout" --connect-timeout 0.3 -X POST \
  -H "Content-Type: application/json" \
  -H "X-PokePets-Token: $(cat "$dir/token")" \
  -H "X-T3-Thread: ${T3CODE_THREAD_ID-}" \
  -H "X-Bundle-Id: ${__CFBundleIdentifier-}" \
  -H "X-Term-Program: ${TERM_PROGRAM-}" \
  -H "X-Codex-Home: ${CODEX_HOME-}" \
  -H "X-Codex-Originator: ${CODEX_INTERNAL_ORIGINATOR_OVERRIDE-}" \
  --data-binary @- "http://127.0.0.1:$port/hook?agent=$agent" >/dev/null 2>&1
status=$?
if [ "$status" -eq 7 ] && [ -e "$dir/wake" ]; then
  case "$agent:$event:$payload" in
    antigravity:PreInvocation:*|*'"UserPromptSubmit"'*|*'"SessionStart"'*)
      /usr/bin/open -g -b com.osirispatience.agent-pokepets >/dev/null 2>&1 &
      ;;
  esac
fi
finish
