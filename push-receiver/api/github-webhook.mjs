// Vercel function: POST /api/github-webhook. Deploy the push-receiver folder as its own Vercel project.
import { handleWebhook } from "../lib.mjs";

export function POST(request) {
  return handleWebhook(request);
}

export function GET() {
  return new Response("method not allowed\n", { status: 405 });
}
