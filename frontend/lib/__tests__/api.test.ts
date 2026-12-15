import test from "node:test";
import assert from "node:assert/strict";
import {
  apiFetch,
  realtimeApi,
  setUnauthorizedHandler,
  subscribeRealtimeStream,
} from "../api";

test("realtimeApi constructs encoded conversation and ticket stream URLs", () => {
  assert.match(
    realtimeApi.conversationStreamUrl("conv/123?a=1"),
    /\/realtime\/conversations\/conv%2F123%3Fa%3D1\/stream$/,
  );
  assert.match(realtimeApi.ticketsStreamUrl(), /\/realtime\/tickets\/stream$/);
});

test("apiFetch injects X-CSRF-Token on mutations and retries once after 401 refresh", async () => {
  const originalFetch = globalThis.fetch;
  const originalDocument = (globalThis as Record<string, unknown>).document;

  const calls: Array<{ url: string; method?: string; headers?: Record<string, string> }> = [];
  let attempts = 0;

  (globalThis as Record<string, unknown>).document = {
    cookie: "csrf_token=csrf-secret-value",
  };

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, method: init?.method, headers });

    if (url.endsWith("/tickets")) {
      attempts += 1;
      if (attempts === 1) {
        return new Response(JSON.stringify({ message: "Unauthorized" }), { status: 401 });
      }
      return new Response(JSON.stringify({ id: "ticket-99" }), { status: 201 });
    }

    if (url.endsWith("/auth/refresh")) {
      return new Response(JSON.stringify({ message: "Refreshed" }), { status: 200 });
    }

    return new Response(null, { status: 404 });
  }) as typeof fetch;

  try {
    const res = await apiFetch<{ id: string }>("/tickets", {
      method: "POST",
      body: JSON.stringify({ subject: "Broken item", description: "Help" }),
    });

    assert.equal(res.id, "ticket-99");
    assert.equal(calls.length, 3);
    assert.equal(calls[0].headers?.["X-CSRF-Token"], "csrf-secret-value");
    assert.ok(calls[1].url.endsWith("/auth/refresh"));
    assert.equal(calls[1].headers?.["X-CSRF-Token"], "csrf-secret-value");
    assert.ok(calls[2].url.endsWith("/tickets"));
  } finally {
    globalThis.fetch = originalFetch;
    if (originalDocument === undefined) {
      delete (globalThis as Record<string, unknown>).document;
    } else {
      (globalThis as Record<string, unknown>).document = originalDocument;
    }
  }
});

test("apiFetch invokes unauthorized handler when /auth/refresh fails on 401", async () => {
  const originalFetch = globalThis.fetch;
  let unauthorizedCalled = 0;
  setUnauthorizedHandler(() => {
    unauthorizedCalled += 1;
  });

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/auth/refresh")) {
      return new Response(JSON.stringify({ message: "Expired refresh" }), { status: 401 });
    }
    return new Response(JSON.stringify({ message: "Expired access" }), { status: 401 });
  }) as typeof fetch;

  try {
    await assert.rejects(
      () => apiFetch("/conversations"),
      /Expired access/,
    );
    assert.equal(unauthorizedCalled, 1);
  } finally {
    setUnauthorizedHandler(null);
    globalThis.fetch = originalFetch;
  }
});

test("subscribeRealtimeStream refreshes auth session on SSE error and triggers onReconnected", async () => {
  const originalFetch = globalThis.fetch;
  const originalEventSource = (globalThis as Record<string, unknown>).EventSource;
  const originalSetTimeout = globalThis.setTimeout;

  class MockEventSource {
    static instances: MockEventSource[] = [];
    listeners = new Map<string, Array<(ev: MessageEvent<string>) => void>>();
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    closed = false;

    constructor(public readonly url: string) {
      MockEventSource.instances.push(this);
    }

    addEventListener(type: string, fn: (ev: MessageEvent<string>) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }

    removeEventListener(type: string, fn: (ev: MessageEvent<string>) => void) {
      const list = this.listeners.get(type) ?? [];
      this.listeners.set(
        type,
        list.filter((entry) => entry !== fn),
      );
    }

    close() {
      this.closed = true;
    }
  }

  let refreshCalls = 0;
  let reconnectedCount = 0;
  let updatedEvents = 0;

  globalThis.fetch = (async () => {
    refreshCalls += 1;
    return new Response(JSON.stringify({ message: "OK" }), { status: 200 });
  }) as typeof fetch;

  (globalThis as Record<string, unknown>).EventSource = MockEventSource;
  globalThis.setTimeout = ((fn: () => void) => originalSetTimeout(fn, 1)) as typeof setTimeout;

  let unsubscribe: (() => void) | undefined;
  try {
    unsubscribe = subscribeRealtimeStream({
      url: realtimeApi.ticketsStreamUrl(),
      events: {
        "ticket.updated": () => {
          updatedEvents += 1;
        },
      },
      onReconnected: () => {
        reconnectedCount += 1;
      },
    });

    assert.equal(MockEventSource.instances.length, 1);
    const first = MockEventSource.instances[0];
    first.onopen?.();
    assert.equal(reconnectedCount, 0);

    // Simulate 401 SSE disconnect
    first.onerror?.();
    assert.equal(first.closed, true);

    await new Promise((resolve) => originalSetTimeout(resolve, 25));

    assert.equal(refreshCalls, 1);
    assert.equal(MockEventSource.instances.length, 2);

    const second = MockEventSource.instances[1];
    second.onopen?.();
    assert.equal(reconnectedCount, 1);

    const listeners = second.listeners.get("ticket.updated") ?? [];
    for (const listener of listeners) {
      listener(new MessageEvent("ticket.updated", { data: "{}" }));
    }
    assert.equal(updatedEvents, 1);
  } finally {
    unsubscribe?.();
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
    if (originalEventSource === undefined) {
      delete (globalThis as Record<string, unknown>).EventSource;
    } else {
      (globalThis as Record<string, unknown>).EventSource = originalEventSource;
    }
  }
});
