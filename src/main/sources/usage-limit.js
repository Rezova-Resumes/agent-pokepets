"use strict";
// Classifies terminal usage-limit / quota / billing errors separately from recoverable retries,
// and turns provider failure payloads into short, safe card reasons.

const TERMINAL_USAGE_CODES = new Set([
  "usage_limit",
  "usage_limit_reached",
  "usage_limit_exceeded",
  "usagelimitexceeded",
  "usagelimitreached",
  "subscription_sharing_usage_limit_exceeded",
  "insufficient_quota",
  "quota_exceeded",
  "billing_error",
  "billing_hard_limit_reached",
  "out_of_credits",
  "session_budget_exceeded",
  "sessionbudgetexceeded",
  "max_token_budget_exceeded",
]);

const CLAUDE_FAILURE_LABELS = {
  authentication_failed: "Authentication failed",
  cloud_credential_error: "Authentication failed",
  account_on_hold: "Account on hold",
  oauth_org_not_allowed: "Organization not allowed",
  model_not_found: "Model unavailable",
  invalid_request: "Invalid request",
};

const clip = (text, max = 70) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const SPEND_LIMIT = /\bspend[\s_-]+(?:cap|limit)\b/i;

function cleanString(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function normalizeCode(value) {
  return cleanString(value).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
}

function isSpendLimit(codes, text) {
  return codes.some((code) => /spend_?limit_?exceeded$/.test(code)) || SPEND_LIMIT.test(text);
}

function extractResetHint(text, resetAt) {
  const s = cleanString(text);
  if (s) {
    const atMatch = /\b(?:resets?|try again)\s+(?:at\s+)?((?:[A-Za-z]{3,9}\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?(?:,?\s+\d{1,2}(?::\d{2})?\s*(?:am|pm))?)|(?:\d{1,2}(?::\d{2})?\s*(?:am|pm)))\b/i.exec(s);
    if (atMatch) return `resets ${atMatch[1].trim()}`;
    const inMatch = /\btry again in\s+(\d+\s+(?:days?|hours?|hrs?|minutes?|mins?)(?:\s+\d+\s+(?:hours?|hrs?|minutes?|mins?))?)/i.exec(s);
    if (inMatch) return `try again in ${inMatch[1].trim()}`;
  }
  const ts = typeof resetAt === "string" ? Date.parse(resetAt) : Number.NaN;
  if (Number.isFinite(ts)) {
    const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(new Date(ts));
    return `resets ${time}`;
  }
  return null;
}

/** True only for terminal usage/quota/credit/spend-cap exhaustion, not transient retries. */
function isTerminalUsageLimit({ error, code, errorClass, message } = {}) {
  const codes = [code, errorClass, error].map(normalizeCode);
  const text = [error, message].map(cleanString).filter(Boolean).join(" ");
  if (codes.some((code) => TERMINAL_USAGE_CODES.has(code)) || isSpendLimit(codes, text)) return true;
  // RESOURCE_EXHAUSTED alone can also describe a retryable rate limit.
  return /\byou(?:'ve| have)?\s+(?:hit|reached|exceeded)\s+(?:your|the)\s+(?:(?:weekly|daily|monthly|session|plan|account|current)\s+)?(?:usage\s+limit|limit|spend\s+cap|quota)\b/i.test(text) ||
    /\busage[\s_-]*limit(?:[\s_-]*(?:reached|exceeded))?\b/i.test(text) ||
    /\b(?:out of|insufficient)\s+(?:credits|usage|extra usage)\b/i.test(text) ||
    /\bcredit balance is too low\b/i.test(text) ||
    /\b(?:insufficient[\s_-]*quota|quota[\s_-]*exceeded|billing[\s_-]*hard[\s_-]*limit|subscription_sharing_usage_limit_exceeded|session[\s_-]*budget[\s_-]*exceeded|token[\s_-]*budget[\s_-]*exceeded)\b/i.test(text);
}

/** Concise, sanitized label for usage/quota/billing/rate/token limits, or null if unrelated. */
function usageLimitReason({ error, code, errorClass, message, resetAt } = {}) {
  const codes = [code, errorClass, error].map(normalizeCode).filter(Boolean);
  const text = [error, message].map(cleanString).filter(Boolean).join(" ");

  let label = null;
  if (isSpendLimit(codes, text)) label = "Spend cap reached";
  else if (codes.includes("out_of_credits") || /\b(?:out of|insufficient)\s+credits\b|credit balance is too low/i.test(text)) label = "Out of credits";
  else if (codes.some((c) => c === "billing_error" || c === "billing_hard_limit_reached") || /\bbilling[\s_-]*(?:hard[\s_-]*)?(?:limit|error)\b/i.test(text)) label = "Billing limit reached";
  else if (codes.some((c) => c === "max_token_budget_exceeded" || c === "session_budget_exceeded" || c === "sessionbudgetexceeded") || /\btoken[\s_-]*budget\b/i.test(text)) label = "Token budget reached";
  else if (codes.includes("max_output_tokens")) label = "Output token limit reached";
  else if (
    codes.some((c) => ["usage_limit", "usage_limit_reached", "usage_limit_exceeded", "usagelimitexceeded", "usagelimitreached", "subscription_sharing_usage_limit_exceeded"].includes(c)) ||
    /\busage[\s_-]*limit|\byou(?:'ve| have)?\s+(?:hit|reached|exceeded)\s+(?:your|the)\s+(?:(?:weekly|daily|monthly|session|plan|account|current)\s+)?(?:usage\s+limit|limit)\b|\bout of (?:extra )?usage\b/i.test(text)
  ) label = "Usage limit reached";
  else if (codes.some((c) => ["insufficient_quota", "quota_exceeded", "resource_exhausted"].includes(c)) || /\b(?:insufficient[\s_-]*quota|quota[\s_-]*exceeded|exceeded (?:your|the) (?:current )?quota|resource_exhausted)\b/i.test(text)) label = "Quota exceeded";
  else if (codes.some((c) => ["rate_limit", "rate_limit_exceeded", "api_error_429"].includes(c)) || /\brate[\s_-]*limit\b/i.test(text)) label = "Rate limit reached";

  if (!label) return null;
  const reset = extractResetHint(text, resetAt);
  return clip(reset ? `${label} · ${reset}` : label);
}

/** Short progress detail when a provider attempt fails transiently and will retry. */
function retryDetail(error) {
  const text = cleanString(error);
  if (!text) return null;
  if (/\b429\b|rate[\s_-]*limit/i.test(text)) return "Rate limited · retrying…";
  if (/\b529\b|overloaded/i.test(text)) return "Provider overloaded · retrying…";
  if (/disconnect|reconnect|retry|timeout|timed out|econnreset|network|transport/i.test(text)) return "Connection interrupted · retrying…";
  return null;
}

/** Formats a terminal failure payload for card display without leaking internal errors. */
function failureDetail(agent, payload = {}) {
  const code = payload.code ?? payload.error_code ?? payload.codex_error_info ?? payload.termination_reason;
  const errorClass = payload.class ?? payload.error_class;
  const message = [payload.error_details, payload.message, payload.last_assistant_message].map(cleanString).filter(Boolean).join(" ");
  const limit = usageLimitReason({
    error: payload.error,
    code,
    errorClass,
    message,
    resetAt: payload.resetAt,
  });
  if (limit) return limit;

  if (agent === "claude") {
    const errCode = normalizeCode(payload.error);
    if (errCode === "server_error") {
      return /\b529\b|overloaded/i.test(message) ? "Service overloaded" : "Provider error";
    }
    if (errCode && Object.hasOwn(CLAUDE_FAILURE_LABELS, errCode)) return CLAUDE_FAILURE_LABELS[errCode];
    const last = cleanString(payload.last_assistant_message);
    if (last && !last.startsWith("{")) return clip(last);
  }
  return null;
}

module.exports = { isTerminalUsageLimit, usageLimitReason, retryDetail, failureDetail, extractResetHint };
