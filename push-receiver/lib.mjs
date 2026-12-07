// Push receiver: turns a GitHub "push" webhook into a scan run of the security agent.
// It never reads the pushed code: it only checks the signature, filters the event and asks GitHub
// to start the agent's workflow (repository_dispatch). The agent then scans every changed branch.
import { createHmac, createSign, timingSafeEqual } from "node:crypto";

export const EVENT_TYPE = "scan-on-push";
const API = "https://api.github.com";
const MAX_BODY = 25 * 1024 * 1024; // GitHub caps webhook payloads at 25 MB

/** Checks GitHub's X-Hub-Signature-256 header (HMAC-SHA256 of the raw body) in constant time. */
export function verifySignature(secret, rawBody, header) {
  if (!secret || typeof header !== "string" || !header.startsWith("sha256=")) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`);
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Same rule as the agent: comma-separated prefixes, any capitalisation, "*" or empty = every branch. */
export function branchInScope(branch, prefixes) {
  const list = String(prefixes ?? "")
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  if (!list.length || list.includes("*")) return true;
  return list.some((p) => branch.toLowerCase().startsWith(p));
}

/**
 * Decides whether a webhook should start a scan. Returns { dispatch: boolean, reason }.
 * Branch deletions are kept: they are how the agent closes the alerts of a merged branch.
 */
export function decide(event, payload, { agentRepo, prefixes }) {
  if (event === "ping") return { dispatch: false, reason: "ping" };
  if (event !== "push") return { dispatch: false, reason: `ignored event ${event}` };
  const repo = payload?.repository?.full_name;
  if (!repo) return { dispatch: false, reason: "no repository in payload" };
  if (agentRepo && repo.toLowerCase() === agentRepo.toLowerCase()) return { dispatch: false, reason: "the agent's own repository" };
  const ref = String(payload.ref ?? "");
  if (!ref.startsWith("refs/heads/")) return { dispatch: false, reason: "not a branch (tag?)" };
  const branch = ref.slice("refs/heads/".length);
  if (!branchInScope(branch, prefixes)) return { dispatch: false, reason: `branch out of scope` };
  return { dispatch: true, reason: `${repo} ${branch}${payload.deleted ? " (deleted)" : ""}` };
}

const b64url = (v) => Buffer.from(v).toString("base64url");

/** JWT signed with the dispatch App's private key, valid 9 minutes (GitHub allows 10). */
export function appJwt(clientId, privateKey, now = Math.floor(Date.now() / 1000)) {
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: clientId }));
  const sig = createSign("RSA-SHA256").update(`${head}.${body}`).sign(privateKey, "base64url");
  return `${head}.${body}.${sig}`;
}

async function gh(fetchImpl, method, path, token, body) {
  const res = await fetchImpl(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "security-agent-push-receiver",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`GitHub ${method} ${path}: ${res.status}`);
  return res.status === 204 ? null : res.json();
}

/**
 * A token that can start the agent's workflow, and nothing else:
 * - DISPATCH_APP_CLIENT_ID + DISPATCH_APP_PRIVATE_KEY (preferred): a small App installed only on the
 *   agent's repo with Contents: read & write; the token is limited to that repo and lasts one hour.
 * - DISPATCH_TOKEN: a fine-grained personal token on the agent's repo only (quick personal test).
 */
export async function dispatchToken(env, agentRepo, fetchImpl = fetch) {
  if (env.DISPATCH_APP_CLIENT_ID && env.DISPATCH_APP_PRIVATE_KEY) {
    const key = env.DISPATCH_APP_PRIVATE_KEY.replace(/\\n/g, "\n");
    const jwt = appJwt(env.DISPATCH_APP_CLIENT_ID, key);
    const inst = await gh(fetchImpl, "GET", `/repos/${agentRepo}/installation`, jwt);
    const name = agentRepo.split("/")[1];
    const tok = await gh(fetchImpl, "POST", `/app/installations/${inst.id}/access_tokens`, jwt, {
      repositories: [name],
      permissions: { contents: "write" },
    });
    return tok.token;
  }
  if (env.DISPATCH_TOKEN) return env.DISPATCH_TOKEN;
  throw new Error("no dispatch credentials (DISPATCH_APP_CLIENT_ID + DISPATCH_APP_PRIVATE_KEY, or DISPATCH_TOKEN)");
}

/** Starts the agent's workflow. The payload names no repo on purpose: a scan run covers every changed branch. */
export async function dispatchScan(agentRepo, token, fetchImpl = fetch) {
  await gh(fetchImpl, "POST", `/repos/${agentRepo}/dispatches`, token, { event_type: EVENT_TYPE });
}

/** Web-standard handler: Request in, Response out. Logs never contain the payload. */
export async function handleWebhook(request, env = process.env, fetchImpl = fetch) {
  if (request.method !== "POST") return new Response("method not allowed\n", { status: 405 });
  const agentRepo = env.AGENT_REPO;
  if (!env.WEBHOOK_SECRET || !agentRepo) {
    console.error("receiver not configured: WEBHOOK_SECRET and AGENT_REPO are required");
    return new Response("not configured\n", { status: 500 });
  }
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY) return new Response("too large\n", { status: 413 });
  const raw = await request.text();
  if (!verifySignature(env.WEBHOOK_SECRET, raw, request.headers.get("x-hub-signature-256"))) {
    return new Response("bad signature\n", { status: 401 });
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return new Response("bad payload\n", { status: 400 });
  }
  const event = request.headers.get("x-github-event") ?? "";
  const delivery = request.headers.get("x-github-delivery") ?? "?";
  const d = decide(event, payload, { agentRepo, prefixes: env.SCAN_BRANCH_PREFIXES });
  if (!d.dispatch) {
    console.log(`delivery ${delivery}: skipped (${d.reason})`);
    return new Response(`skipped: ${d.reason}\n`, { status: 200 });
  }
  try {
    const token = await dispatchToken(env, agentRepo, fetchImpl);
    await dispatchScan(agentRepo, token, fetchImpl);
  } catch (e) {
    console.error(`delivery ${delivery}: dispatch failed: ${e.message}`);
    return new Response("dispatch failed\n", { status: 502 });
  }
  console.log(`delivery ${delivery}: scan started for ${d.reason}`);
  return new Response("scan started\n", { status: 202 });
}
