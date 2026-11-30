import { expect, spyOn, test } from "bun:test";
import { createClientV2 } from "../src/app/lib/opencode-v2-adapter";

// OpenCode 2.x has no /provider/auth, /auth/{id} or /provider/{id}/oauth routes;
// provider sign-in lives under /api/integration. The adapter must keep the v1
// dialog surface working by translating to that contract.

const OPENAI = {
  id: "openai",
  name: "OpenAI",
  methods: [
    { type: "key" },
    { type: "env", names: ["OPENAI_API_KEY"] },
    { id: "chatgpt-token-sharing", type: "oauth", label: "Sign in with ChatGPT" },
    { id: "chatgpt-browser", type: "oauth", label: "Codex browser (legacy)" },
  ],
  connections: [],
};

function mockEngine(input: { pasteAttempt?: boolean } = {}) {
  const requests: { method: string; url: string; body: unknown }[] = [];
  let status: "pending" | "complete" = "pending";
  const fetch = spyOn(globalThis, "fetch").mockImplementation(async (requestInput, init) => {
    const request = requestInput instanceof Request ? requestInput : new Request(requestInput, init);
    const url = new URL(request.url);
    const body = request.method === "GET" ? undefined : await request.clone().json().catch(() => undefined);
    requests.push({ method: request.method, url: request.url, body });
    const path = url.pathname;
    if (path.endsWith("/api/integration")) {
      return Response.json({ data: [
        OPENAI,
        { id: "hosted", name: "Hosted", methods: [{ type: "env", names: ["HOSTED_API_KEY"] }], connections: [] },
        { id: "broken", methods: "not-a-list" },
      ] });
    }
    if (path.endsWith("/api/integration/openai")) return Response.json({ data: OPENAI });
    if (path.endsWith("/connect/oauth/attempt-1/complete")) {
      status = "complete";
      return new Response(null, { status: 204 });
    }
    if (path.endsWith("/connect/oauth/attempt-1")) return Response.json({ data: { status } });
    if (path.endsWith("/connect/oauth")) {
      return Response.json({ data: {
        attemptID: "attempt-1",
        url: "https://example.test/authorize",
        instructions: "Finish in the browser.",
        mode: "auto",
        ...(input.pasteAttempt ? { paste: true } : {}),
      } });
    }
    if (path.endsWith("/connect/key")) return new Response(null, { status: 204 });
    return new Response(null, { status: 404 });
  });
  return {
    requests,
    restore: () => fetch.mockRestore(),
    complete: () => { status = "complete"; },
  };
}

const client = () => createClientV2("http://localhost:8787/opencode2", "/workspace", {});

test("lists key and OAuth methods from v2 integrations and skips env-only providers", async () => {
  const engine = mockEngine();
  try {
    const result = await client().provider.auth();
    expect(result.error).toBeUndefined();
    expect(result.data).toEqual({ openai: [
      { type: "api", label: "API key" },
      { type: "oauth", label: "Sign in with ChatGPT" },
      { type: "oauth", label: "Codex browser (legacy)" },
    ] });
    expect(engine.requests.map((request) => request.url)).toEqual(["http://localhost:8787/opencode2/api/integration"]);
  } finally { engine.restore(); }
});

test("starts OAuth with the engine method id and polls an automatic attempt", async () => {
  const engine = mockEngine();
  try {
    const c = client();
    const started = await c.provider.oauth.authorize({ providerID: "openai", method: 1 });
    expect(started.data).toEqual({
      url: "https://example.test/authorize",
      method: "auto",
      instructions: "Finish in the browser.",
    });
    expect(engine.requests.at(-1)).toMatchObject({
      method: "POST",
      body: { methodID: "chatgpt-token-sharing" },
    });

    const pending = await c.provider.oauth.callback({ providerID: "openai", method: 1 });
    expect(pending.data).toBe(false);

    engine.complete();
    const complete = await c.provider.oauth.callback({ providerID: "openai", method: 1 });
    expect(complete.data).toBe(true);
  } finally { engine.restore(); }
});

test("a paste attempt asks the dialog for the redirect URL", async () => {
  const engine = mockEngine({ pasteAttempt: true });
  try {
    const started = await client().provider.oauth.authorize({ providerID: "openai", method: 2 });
    expect(started.data?.method).toBe("code");
  } finally { engine.restore(); }
});

test("saves an API key through the engine's key connection route", async () => {
  const engine = mockEngine();
  try {
    const result = await client().auth.set({ providerID: "openai", auth: { type: "api", key: "  sk-test  " } });
    expect(result.error).toBeUndefined();
    expect(result.data).toBe(true);
    expect(engine.requests.at(-1)).toMatchObject({
      method: "POST",
      url: "http://localhost:8787/opencode2/api/integration/openai/connect/key",
      body: { key: "sk-test" },
    });
  } finally { engine.restore(); }
});
