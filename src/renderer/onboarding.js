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

  const optionalAgents = [
    { id: "antigravity", name: "Antigravity" },
    { id: "copilot", name: "GitHub Copilot" },
    { id: "cursor", name: "Cursor" },
    { id: "opencode", name: "OpenCode", how: "Plugin", hint: "Adds live cards and token XP from new requests." },
    { id: "kiro", name: "Kiro CLI v3", how: "Optional hooks", hint: "Hooks add standalone cards. Logs already provide estimated token XP." },
    { id: "junie", name: "Junie CLI", hint: "Hooks add live cards. Local session logs provide token XP." },
    { id: "devin", name: "Devin and Windsurf", hint: "Devin Desktop (formerly Windsurf) and the Devin CLI. Hooks add live cards. Local usage provides token XP." },
    { id: "cline", name: "Cline", hint: "The CLI and the VS Code extension. Hooks add live cards. Local sessions provide token XP." },
    { id: "pi", name: "Pi", how: "Extension", hint: "Adds live cards. Session logs provide token XP." },
  ];

  function optionalStatus(s, { id, name, hint }) {
    if (s.settings?.sources?.[id] === false) return status("off", "Off", "Turned off in Settings → Agents");
    const h = s.health?.hooks?.[id];
    if (!h || h.error || h.conflict) return status("warn", "Can't check", "Its hook settings can't be read. See Settings → Hooks.");
    if (h.disabled) return status("warn", "Turned off", `The hook is off in ${name}. Turn it on there.`);
    if (h.installed) return installedStatus(s, id);
    if (h.partial) return status("warn", "Incomplete", "Reinstall the hooks in Settings → Hooks.");
    const counted = (s.usage?.byProvider?.[id] ?? 0) > 0;
    if (id === "kiro" && counted) return { ...status("ok", "Estimated XP", hint), canInstall: true };
    if (["junie", "devin", "cline", "pi"].includes(id) && counted) return { ...status("ok", "Counting tokens", hint), canInstall: true };
    if (s.health?.agents?.[id] || counted) return { ...status("muted", "Optional", hint ?? "Found on this computer. Optional hooks add its conversation cards."), canInstall: true };
    return status("muted", "Not found", "Optional. Supported if you use it.");
  }

  /** One row per supported agent, in the order the guide lists them. */
  function agentStatuses(s) {
    return [
      { id: "t3", name: "T3 Code", how: "Any agent T3 runs", ...t3Status(s) },
      { id: "claude", name: "Claude Code", how: "Terminal hooks", ...terminalStatus(s, "claude", "Claude Code") },
      { id: "codex", name: "Codex", how: "Terminal and app hooks", ...terminalStatus(s, "codex", "Codex") },
      ...optionalAgents.map(agent => ({ how: "Optional hooks", ...agent, ...optionalStatus(s, agent) })),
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
    const optional = optionalAgents.filter(agent => optionalStatus(s, agent).canInstall);
    return {
      manage,
      terminal: manage && terminalMissing,
      optional: manage ? optional : [],
      // A dev or test copy would have something to offer if it were the installed app.
      blocked: !manage && (terminalMissing || optional.length > 0),
    };
  }

  return { agentStatuses, setupOffer, optionalAgents };
});
