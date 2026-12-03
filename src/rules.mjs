import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DEFAULT_ALLOWLIST = fileURLToPath(new URL("../config/public-env-allowlist.json", import.meta.url));

export function loadRules(path = process.env.ALLOWLIST_PATH ?? DEFAULT_ALLOWLIST) {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  return {
    allowed: raw.allowed ?? {},
    deprecated: raw.deprecated ?? {},
    forbiddenNames: (raw.forbiddenNamePatterns ?? []).map((r) => ({ ...r, re: new RegExp(r.pattern, "i") })),
    forbiddenValues: (raw.forbiddenValuePatterns ?? []).map((r) => ({ ...r, re: new RegExp(r.pattern) })),
  };
}

/**
 * Classifies a NEXT_PUBLIC_ variable name.
 * Returns { status: "allowed" | "deprecated" | "forbidden" | "review", severity?, reason }.
 * The allowlist wins over the forbidden patterns, so a public-by-design name that happens to
 * contain TOKEN (e.g. a Mapbox public token) can be approved explicitly.
 */
export function classifyVar(name, rules) {
  if (name in rules.allowed) return { status: "allowed", reason: rules.allowed[name] };
  if (name in rules.deprecated) return { status: "deprecated", severity: "low", reason: rules.deprecated[name] };
  const rest = name.replace(/^NEXT_PUBLIC_/, "");
  const hit = rules.forbiddenNames.find((r) => r.re.test(rest));
  if (hit) return { status: "forbidden", severity: hit.severity, reason: hit.reason };
  return { status: "review", severity: "review", reason: "not on the approved list of public variables" };
}

/**
 * Says whether a value looks like a secret. The value is only inspected in memory and is never
 * returned, logged or stored: the result is a description such as "Anthropic API key".
 */
export function secretKindOfValue(value, rules) {
  const v = String(value).trim().replace(/^["']|["']$/g, "");
  if (!v) return null;
  const hit = rules.forbiddenValues.find((r) => r.re.test(v));
  if (hit) return hit.reason;
  if (/^eyJ[\w-]+\.[\w-]+\.[\w-]*$/.test(v)) {
    try {
      const payload = JSON.parse(Buffer.from(v.split(".")[1], "base64url").toString("utf8"));
      if (payload.role === "service_role") return "Supabase service_role key (bypasses all RLS)";
    } catch {
      // not a JWT after all
    }
  }
  return null;
}

// Values that are obviously not real: <your-key>, sk-..., xxxx, ${VAR}, changeme, your_api_key_here...
const PLACEHOLDER_RE =
  /\.\.\.|[<>{}]|\*{3,}|x{4,}|\$\(|\b(your|my)[_-]|your(key|token|secret|password)|change[_-]?me|placeholder|example|replace[_-]?(me|this|with)|dummy|fake|redacted|insert[_-]|_here\b|\bhere$|todo|tbd|\bnone\b|\bnull\b/i;
// Local development connection strings are not exposed secrets.
const LOCAL_HOST_RE = /@(localhost|127\.0\.0\.1|0\.0\.0\.0|host\.docker\.internal|db|postgres|mysql|redis|mongo)([:/]|$)/i;
// Names that say the value is a secret...
const SECRET_NAME_RE = /KEY|SECRET|TOKEN|PASSWORD|PASSWD|PWD|PASSPHRASE|CREDENTIAL|PRIVATE|CONN(ECTION)?_?STR|SAS|SIGNATURE|AUTH/i;
// ...unless they say it is public by design, or name a path or a setting rather than the secret itself.
const PUBLIC_NAME_RE = /PUBLISHABLE|PUBLIC|ANON|_(ID|NAME|PATH|FILE|URL|URI|ENDPOINT|HOST|REGION|ALG|ALGORITHM|TYPE|MODE|HEADER|ISSUER|AUDIENCE|EXPIRY|TTL)$/i;

const unquote = (raw) => {
  let v = String(raw).trim();
  if (/^["']/.test(v)) v = v.replace(/^(["'])(.*?)\1.*$/, "$2"); // quoted: drop the quotes and anything after
  else v = v.replace(/\s+#.*$/, ""); // unquoted: drop an inline comment
  return v.trim();
};

/** A value without spaces, long enough and mixed enough to be a generated password or key. */
function looksRandom(v) {
  if (v.length < 16 || /\s/.test(v) || v.includes("://")) return false;
  if (/^(\.{0,2}\/|~\/|[A-Za-z]:\\)/.test(v) || /\.(p8|pem|key|json|txt|crt|cer|pfx|p12)$/i.test(v)) return false; // a file path
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) return false; // a UUID is an identifier
  if (!/[A-Za-z]/.test(v) || !/\d/.test(v)) return false;
  return new Set(v).size >= 10;
}

/**
 * Says whether a value in an env template (.env.example...) looks like a real secret rather than a
 * placeholder. Returns { severity, reason } or null. As for secretKindOfValue, the value itself is
 * never returned.
 * - critical: a known key format (OpenAI, Anthropic, GitHub, private key, database URL with a password...)
 * - high: a random-looking value under a secret-sounding name (Snowflake password, Azure client secret...)
 */
export function templateSecretKind(name, raw, rules) {
  const v = unquote(raw);
  if (!v || PLACEHOLDER_RE.test(v)) return null;
  const known = secretKindOfValue(v, rules);
  if (known) {
    if (known === "database connection string") {
      // Only a connection string with a password to a non-local host is a leak.
      if (/:\/\/[^/@:]+:[^/@]+@/.test(v) && !LOCAL_HOST_RE.test(v)) return { severity: "critical", reason: "database connection string with a password" };
    } else if (v.length >= 20 || known === "private key") {
      return { severity: "critical", reason: known };
    }
  }
  if (SECRET_NAME_RE.test(name) && !PUBLIC_NAME_RE.test(name) && !/^(sb_publishable_|pk_(live|test)_)/.test(v) && looksRandom(v))
    return { severity: "high", reason: "random-looking value under a secret name, check whether it is real" };
  return null;
}
