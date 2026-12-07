import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, createVerify, generateKeyPairSync } from "node:crypto";
import { appJwt, branchInScope, decide, handleWebhook, verifySignature } from "../push-receiver/lib.mjs";

const SECRET = "test-webhook-secret";
const sign = (body, secret = SECRET) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
const push = (over = {}) => ({ ref: "refs/heads/dev/ai-chat", deleted: false, repository: { full_name: "me/sample-app" }, ...over });

function request(body, { event = "push", signature = sign(body), method = "POST" } = {}) {
  return new Request("https://receiver.test/api/github-webhook", {
    method,
    headers: { "x-github-event": event, "x-github-delivery": "d-1", ...(signature ? { "x-hub-signature-256": signature } : {}) },
    body: method === "POST" ? body : undefined,
  });
}

/** Records GitHub API calls and answers like GitHub would. */
function fakeGitHub() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, auth: init.headers.authorization, body: init.body ? JSON.parse(init.body) : null });
    if (url.endsWith("/installation")) return new Response(JSON.stringify({ id: 42 }), { status: 200 });
    if (url.includes("/access_tokens")) return new Response(JSON.stringify({ token: "ghs_installation" }), { status: 201 });
    if (url.endsWith("/dispatches")) return new Response(null, { status: 204 });
    return new Response("not found", { status: 404 });
  };
  return { calls, fetchImpl };
}

const ENV = { WEBHOOK_SECRET: SECRET, AGENT_REPO: "me/security-agent", DISPATCH_TOKEN: "github_pat_test", SCAN_BRANCH_PREFIXES: "dev/" };

test("signature: only GitHub's HMAC of the exact raw body is accepted", () => {
  const body = JSON.stringify(push());
  assert.ok(verifySignature(SECRET, body, sign(body)));
  assert.ok(!verifySignature(SECRET, body, sign(body, "other-secret")));
  assert.ok(!verifySignature(SECRET, `${body} `, sign(body)), "a modified body fails");
  assert.ok(!verifySignature(SECRET, body, undefined) && !verifySignature(SECRET, body, "sha1=abc") && !verifySignature("", body, sign(body, "")));
});

test("filter: push events on branches in scope, deletions kept, the agent's own repo ignored", () => {
  const opts = { agentRepo: "me/security-agent", prefixes: "dev/" };
  assert.equal(decide("push", push(), opts).dispatch, true);
  assert.equal(decide("push", push({ ref: "refs/heads/Dev/Login" }), opts).dispatch, true, "any capitalisation");
  assert.equal(decide("push", push({ deleted: true }), opts).dispatch, true, "a deleted branch closes its alerts");
  assert.equal(decide("push", push({ ref: "refs/heads/main" }), opts).dispatch, false);
  assert.equal(decide("push", push({ ref: "refs/tags/v1" }), opts).dispatch, false);
  assert.equal(decide("push", push({ repository: { full_name: "Me/Security-Agent" } }), opts).dispatch, false);
  assert.equal(decide("ping", {}, opts).dispatch, false);
  assert.equal(decide("issues", push(), opts).dispatch, false);
  assert.ok(branchInScope("main", "*") && branchInScope("main", "") && branchInScope("hotfix/x", "dev/, hotfix/"));
});

test("handler: a signed push starts a scan, with no repo name in the dispatch", async () => {
  const gh = fakeGitHub();
  const res = await handleWebhook(request(JSON.stringify(push())), ENV, gh.fetchImpl);
  assert.equal(res.status, 202);
  assert.equal(gh.calls.length, 1);
  assert.equal(gh.calls[0].url, "https://api.github.com/repos/me/security-agent/dispatches");
  assert.equal(gh.calls[0].auth, "Bearer github_pat_test");
  assert.deepEqual(gh.calls[0].body, { event_type: "scan-on-push" });
});

test("handler: refuses unsigned, wrongly signed, non-POST and unconfigured requests without calling GitHub", async () => {
  const gh = fakeGitHub();
  const body = JSON.stringify(push());
  assert.equal((await handleWebhook(request(body, { signature: null }), ENV, gh.fetchImpl)).status, 401);
  assert.equal((await handleWebhook(request(body, { signature: sign(body, "wrong") }), ENV, gh.fetchImpl)).status, 401);
  assert.equal((await handleWebhook(request(body, { method: "GET" }), ENV, gh.fetchImpl)).status, 405);
  assert.equal((await handleWebhook(request(body), { ...ENV, WEBHOOK_SECRET: "" }, gh.fetchImpl)).status, 500);
  assert.equal((await handleWebhook(request(JSON.stringify(push({ ref: "refs/heads/main" }))), ENV, gh.fetchImpl)).status, 200);
  assert.equal((await handleWebhook(request("{}", { event: "ping" }), ENV, gh.fetchImpl)).status, 200);
  assert.equal(gh.calls.length, 0);
});

test("handler: with a dispatch App, the token is limited to the agent's repo", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  const gh = fakeGitHub();
  const env = { ...ENV, DISPATCH_TOKEN: "", DISPATCH_APP_CLIENT_ID: "Iv23test", DISPATCH_APP_PRIVATE_KEY: pem.replace(/\n/g, "\\n") };
  const res = await handleWebhook(request(JSON.stringify(push())), env, gh.fetchImpl);
  assert.equal(res.status, 202);
  assert.deepEqual(gh.calls.map((c) => c.url.replace("https://api.github.com", "")), [
    "/repos/me/security-agent/installation",
    "/app/installations/42/access_tokens",
    "/repos/me/security-agent/dispatches",
  ]);
  assert.deepEqual(gh.calls[1].body, { repositories: ["security-agent"], permissions: { contents: "write" } });
  assert.equal(gh.calls[2].auth, "Bearer ghs_installation");

  const jwt = appJwt("Iv23test", pem, 1_000_000);
  const [h, p, s] = jwt.split(".");
  assert.ok(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, Buffer.from(s, "base64url")));
  assert.deepEqual(JSON.parse(Buffer.from(p, "base64url")), { iat: 999_940, exp: 1_000_540, iss: "Iv23test" });
});

test("handler: a GitHub API failure is reported as 502 so GitHub shows the delivery as failed", async () => {
  const failing = async () => new Response("bad credentials", { status: 401 });
  const res = await handleWebhook(request(JSON.stringify(push())), ENV, failing);
  assert.equal(res.status, 502);
});
