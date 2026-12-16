#!/bin/sh
# Agent PokePets hook. Forwards the hook event (stdin JSON) to the running app.
# Uses short timeouts and always exits 0. Some clients require JSON even when offline.
# If the app isn't running and "Wake with agents" is on, a new prompt or session opens it.
agent="${1:-claude}"
event="${2:-}"
finish() {
  if [ "$agent" = cursor ] && [ "$event" = beforeSubmitPrompt ]; then
    printf '%s\n' '{"continue":true}'
  elif [ "$agent" = cursor ] || [ "$agent" = copilot ] || [ "$agent" = cline ]; then
    printf '%s\n' '{}'
  elif [ "$agent" = antigravity ]; then
    case "$event" in
      PreToolUse) printf '%s\n' '{"decision":"allow"}' ;;
      Stop) printf '%s\n' '{"decision":"stop"}' ;;
      *) printf '%s\n' '{}' ;;
    esac
  fi
  exit 0
}

dir="$HOME/.agent-pokepets"
agent_session=
agent_cwd=
case "$agent" in
  junie) agent_session="${MATTERHORN_SESSION_ID-}"; agent_cwd="${EJ_PROJECT:-$PWD}" ;;
  devin) agent_cwd="${DEVIN_PROJECT_DIR:-$PWD}" ;;
  # Devin loads Claude's hook config as well as its own.
  claude) [ -z "${DEVIN_PROJECT_DIR-}" ] || { cat >/dev/null 2>&1; finish; } ;;
esac
if [ ! -r "$dir/token" ]; then cat >/dev/null 2>&1; finish; fi
port=$(cat "$dir/port" 2>/dev/null)
case "$port" in ''|*[!0-9]*) port=47621 ;; esac
payload=$(cat)
# Some hooks run before every tool, so an unresponsive app costs at most half a second.
timeout=0.5
[ "$agent" != antigravity ] || timeout=0.3
printf '%s' "$payload" | /usr/bin/curl -q -s --noproxy '*' -o /dev/null -m "$timeout" --connect-timeout 0.3 -X POST \
  -H "Content-Type: application/json" \
  -H "X-PokePets-Token: $(cat "$dir/token")" \
  -H "X-T3-Thread: ${T3CODE_THREAD_ID-}" \
  -H "X-Bundle-Id: ${__CFBundleIdentifier-}" \
  -H "X-Term-Program: ${TERM_PROGRAM-}" \
  -H "X-Codex-Home: ${CODEX_HOME-}" \
  -H "X-Codex-Originator: ${CODEX_INTERNAL_ORIGINATOR_OVERRIDE-}" \
  -H "X-Agent-Session: $agent_session" \
  -H "X-Agent-Cwd: $agent_cwd" \
  --data-binary @- "http://127.0.0.1:$port/hook?agent=$agent" >/dev/null 2>&1
status=$?
if [ "$status" -eq 7 ] && [ -e "$dir/wake" ]; then
  case "$agent:$event:$payload" in
    cursor:beforeSubmitPrompt:*|antigravity:PreInvocation:*|cline:TaskStart:*|cline:TaskResume:*|cline:UserPromptSubmit:*|*'"UserPromptSubmit"'*|*'"SessionStart"'*)
      /usr/bin/open -g -b com.osirispatience.agent-pokepets >/dev/null 2>&1 &
      ;;
  esac
fi
finish
