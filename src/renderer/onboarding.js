"use strict";
// What the setup guide says about each supported agent, worked out from the panel's state.
// Plain functions, shared with the tests (loaded with require there, as a script in the panel).
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.Onboarding = api;
})(typeof self !== "undefined" ? self : globalThis, () => {
  // tone: "ok" connected and working, "warn" found but needs a step, "muted" not on this
  // computer (or nothing to do), "off" turned off in Settings.
  const status = (tone, label, hint) => ({ tone, label, hint });

  function t3Status(s) {
    if (s.settings?.sources?.t3 === false) return status("off", "Off", "Turned off in Settings → Agents");
    if (s.health?.t3) {
      const quickChat = s.t3Connection?.status === "connected" ? " Quick Chat is signed in." : "";
      return status("ok", "Connected", `Reading its thread list. Nothing to install.${quickChat}`);
    }
    if (s.health?.agents?.t3) return status("muted", "Not open", "Open T3 Code and its threads show up here.");
    return status("muted", "Not found", "Its threads show up on their own once it's installed.");
  }

  function installedStatus(s, key) {
    if (s.health.verifiedHooks?.includes(key)) return status("ok", "Verified", "Received activity since you opened PokePets.");
    const approve = key === "codex" ? " Codex may ask you to approve the hooks." : "";
    return status("muted", "Hooks installed", `Start a task outside T3 to verify.${approve}`);
  }

  /** Claude Code or Codex outside T3: hooks report its sessions. */
  function terminalStatus(s, key, name) {
    if (s.settings?.sources?.[key] === false) return status("off", "Off", "Turned off in Settings → Agents");
    const hooks = s.health?.hooks ?? {};
    const h = hooks[key];
    if (hooks.error || !h || h.error) return status("warn", "Can't check", "Its hook settings can't be read. See Settings → Hooks.");
    if (h.installed) return installedStatus(s, key);
    const seen = s.health?.agents?.[key] || (s.usage?.byProvider?.[key] ?? 0) > 0;
    if (seen) return status("warn", "Not connected", `Found on this computer. Its sessions need the hooks.${s.health?.t3 ? ` ${name} threads in T3 Code already show up.` : ""}`);
    return status("muted", "Not found", `Install the hooks after you install ${name}.`);
  }

  function antigravityStatus(s) {
    if (s.settings?.sources?.antigravity === false) return status("off", "Off", "Turned off in Settings → Agents");
    const h = s.health?.hooks?.antigravity;
    if (!h || h.error || h.conflict) return status("warn", "Can't check", "Its hook settings can't be read. See Settings → Hooks.");
    if (h.disabled) return status("warn", "Turned off", "The hook is off in Antigravity. Turn it on there.");
    if (h.installed) return installedStatus(s, "antigravity");
    if (s.health?.agents?.antigravity || (s.usage?.byProvider?.antigravity ?? 0) > 0) return status("muted", "Optional", "Found on this computer. Optional hooks add its conversation cards.");
    return status("muted", "Not found", "Optional. Supported if you use it.");
  }

  function kiroStatus(s) {
    const hint = "Kiro threads in T3 Code get cards. Standalone sessions earn XP only.";
    if ((s.usage?.byProvider?.kiro ?? 0) > 0) return status("ok", "Counting tokens", hint);
    if (s.health?.agents?.kiro) return status("ok", "Found", hint);
    return status("muted", "Not found", hint);
  }

  /** One row per supported agent, in the order the guide lists them. */
  function agentStatuses(s) {
    return [
      { id: "t3", name: "T3 Code", how: "Any agent T3 runs", ...t3Status(s) },
      { id: "claude", name: "Claude Code", how: "Terminal hooks", ...terminalStatus(s, "claude", "Claude Code") },
      { id: "codex", name: "Codex", how: "Terminal and app hooks", ...terminalStatus(s, "codex", "Codex") },
      { id: "antigravity", name: "Antigravity", how: "Optional hooks", ...antigravityStatus(s) },
      { id: "kiro", name: "Kiro", how: "T3 cards and XP", ...kiroStatus(s) },
    ];
  }

  /**
   * What the guide offers to set up. Only the installed app changes hook files, and only when
   * you press the button; other copies explain that instead.
   */
  function setupOffer(s) {
    const hooks = s.health?.hooks ?? {};
    const manage = Boolean(s.profile?.manageHooks);
    const readable = !hooks.error && hooks.claude && !hooks.claude.error && hooks.codex && !hooks.codex.error;
    const terminalMissing = readable && (!hooks.claude.installed || !hooks.codex.installed);
    const ag = hooks.antigravity;
    const agUseful = Boolean(ag && !ag.error && !ag.conflict && !ag.installed && (s.health?.agents?.antigravity || (s.usage?.byProvider?.antigravity ?? 0) > 0));
    return {
      manage,
      terminal: manage && terminalMissing,
      antigravity: manage && agUseful,
      // A dev or test copy would have something to offer if it were the installed app.
      blocked: !manage && (terminalMissing || agUseful),
    };
  }

  return { agentStatuses, setupOffer };
});
