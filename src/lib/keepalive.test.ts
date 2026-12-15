import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const supabase = vi.hoisted(() => ({
  upsert: vi.fn(),
  signInWithPassword: vi.fn(),
  signOut: vi.fn(),
  createClient: vi.fn(),
}));
vi.mock("@supabase/supabase-js", () => ({ createClient: supabase.createClient }));

import { handleKeepAlive, isAuthorized, KeepAliveError, keepAliveDepsFromEnv, runKeepAlive } from "./keepalive";

const NOW = new Date("2026-12-15T06:00:00.000Z");
const ok = () => ({ beat: vi.fn(async () => {}), syncOnce: vi.fn(async () => {}) });
const request = (authorization?: string) =>
  new Request("https://butterlogs.test/api/keep-alive", authorization ? { headers: { authorization } } : undefined);

describe("isAuthorized", () => {
  it("lets in only the exact bearer secret", () => {
    expect(isAuthorized("Bearer s3cret", "s3cret")).toBe(true);
    expect(isAuthorized("Bearer wrong!", "s3cret")).toBe(false);
    expect(isAuthorized("Bearer s3cret-and-more", "s3cret")).toBe(false);
    expect(isAuthorized("s3cret", "s3cret")).toBe(false);
    expect(isAuthorized(null, "s3cret")).toBe(false);
  });

  it("lets nobody in when no secret is set", () => {
    expect(isAuthorized("Bearer ", "")).toBe(false);
    expect(isAuthorized("Bearer undefined", undefined)).toBe(false);
  });
});

describe("runKeepAlive", () => {
  it("writes the heartbeat, then syncs once", async () => {
    const deps = ok();
    await expect(runKeepAlive(deps, NOW)).resolves.toEqual({ supabase: "ok", powersync: "ok", at: NOW.toISOString() });
    expect(deps.beat).toHaveBeenCalledWith(NOW);
    expect(deps.syncOnce).toHaveBeenCalledOnce();
  });

  it("names Supabase when the write fails, and doesn't go on to PowerSync", async () => {
    const deps = { ...ok(), beat: vi.fn(async () => Promise.reject(new Error("paused"))) };
    const error = await runKeepAlive(deps, NOW).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(KeepAliveError);
    expect(error).toMatchObject({ step: "supabase", message: "keep-alive supabase failed: paused" });
    expect(deps.syncOnce).not.toHaveBeenCalled();
  });

  it("names PowerSync when the sync request fails", async () => {
    const deps = { ...ok(), syncOnce: vi.fn(async () => Promise.reject("deactivated")) };
    await expect(runKeepAlive(deps, NOW)).rejects.toMatchObject({
      step: "powersync",
      message: "keep-alive powersync failed: deactivated",
    });
  });

  it("uses the current time by default", async () => {
    const { at } = await runKeepAlive(ok());
    expect(Number.isNaN(Date.parse(at))).toBe(false);
  });
});

describe("handleKeepAlive", () => {
  const report = vi.fn();
  beforeEach(() => report.mockReset());

  it("answers 401 without the secret, or with a wrong one, and does nothing", async () => {
    const deps = vi.fn(ok);
    for (const header of [undefined, "Bearer nope"]) {
      const response = await handleKeepAlive(request(header), { secret: "s3cret", deps, report });
      expect(response.status).toBe(401);
    }
    expect(deps).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  it("answers ok for both with the secret", async () => {
    const response = await handleKeepAlive(request("Bearer s3cret"), { secret: "s3cret", deps: ok, report, now: NOW });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ supabase: "ok", powersync: "ok", at: NOW.toISOString() });
  });

  it("answers 500 naming the step, and reports it", async () => {
    const deps = () => ({ ...ok(), syncOnce: async () => Promise.reject(new Error("down")) });
    const response = await handleKeepAlive(request("Bearer s3cret"), { secret: "s3cret", deps, report });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "powersync failed" });
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ step: "powersync" }));
  });

  it("calls a missing setting a config failure", async () => {
    const deps = () => {
      throw new Error("KEEPALIVE_EMAIL is not set");
    };
    const response = await handleKeepAlive(request("Bearer s3cret"), { secret: "s3cret", deps, report });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "config failed" });
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ step: "config" }));
  });
});

describe("keepAliveDepsFromEnv", () => {
  const ENV = {
    NEXT_PUBLIC_SUPABASE_URL: "https://project.supabase.test",
    SUPABASE_SECRET_KEY: "sb_secret",
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable",
    NEXT_PUBLIC_POWERSYNC_URL: "https://instance.powersync.test",
    KEEPALIVE_EMAIL: "keepalive@butterlogs.test",
    KEEPALIVE_PASSWORD: "pw",
  };
  const fetchMock = vi.fn();

  /** A sync stream that sends these chunks, then stays open (like the real one). */
  function stream(...chunks: string[]) {
    const encoder = new TextEncoder();
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      },
    });
  }

  beforeEach(() => {
    for (const [key, value] of Object.entries(ENV)) vi.stubEnv(key, value);
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
    supabase.upsert.mockReset().mockResolvedValue({ error: null });
    supabase.signInWithPassword.mockReset().mockResolvedValue({ data: { session: { access_token: "jwt" } }, error: null });
    supabase.signOut.mockReset().mockResolvedValue({ error: null });
    supabase.createClient.mockReset().mockImplementation(() => ({
      from: () => ({ upsert: supabase.upsert }),
      auth: { signInWithPassword: supabase.signInWithPassword, signOut: supabase.signOut },
    }));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("needs every setting", () => {
    vi.stubEnv("KEEPALIVE_PASSWORD", "");
    expect(() => keepAliveDepsFromEnv()).toThrow("KEEPALIVE_PASSWORD is not set");
  });

  it("beat upserts the daily row with the secret key", async () => {
    await keepAliveDepsFromEnv().beat(NOW);
    expect(supabase.createClient).toHaveBeenCalledWith(ENV.NEXT_PUBLIC_SUPABASE_URL, "sb_secret", expect.anything());
    expect(supabase.upsert).toHaveBeenCalledWith({ id: "daily", beat_at: NOW.toISOString() });
  });

  it("beat fails when Supabase says no", async () => {
    supabase.upsert.mockResolvedValue({ error: { message: "project paused" } });
    await expect(keepAliveDepsFromEnv().beat(NOW)).rejects.toThrow("project paused");
  });

  it("syncOnce signs in, sends one sync request with the token, reads its first line and signs out", async () => {
    fetchMock.mockResolvedValue(new Response(stream('{"checkpoint":', '{"last_op_id":"0","buckets":[]}}\n{"more"')));
    await keepAliveDepsFromEnv().syncOnce();
    expect(supabase.signInWithPassword).toHaveBeenCalledWith({ email: ENV.KEEPALIVE_EMAIL, password: "pw" });
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(url.toString()).toBe("https://instance.powersync.test/sync/stream");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ authorization: "Token jwt", accept: "application/x-ndjson" });
    expect(supabase.signOut).toHaveBeenCalledOnce();
  });

  it("syncOnce fails without a session", async () => {
    supabase.signInWithPassword.mockResolvedValue({ data: { session: null }, error: { message: "Invalid login" } });
    await expect(keepAliveDepsFromEnv().syncOnce()).rejects.toThrow("Invalid login");
    supabase.signInWithPassword.mockResolvedValue({ data: { session: null }, error: null });
    await expect(keepAliveDepsFromEnv().syncOnce()).rejects.toThrow("no session");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("syncOnce fails, and still signs out, when PowerSync refuses or sends nothing useful", async () => {
    const cases: [Response, string][] = [
      [new Response("no", { status: 401 }), "sync request answered 401"],
      [new Response(null, { status: 200 }), "sync request answered 200"],
      [new Response(""), "the sync stream ended without a line"],
      [new Response(stream("42\n")), "unexpected sync line"],
      [new Response(stream('{"error":{"code":"PSYNC_S2101"}}\n')), "sync error"],
    ];
    for (const [response, message] of cases) {
      fetchMock.mockResolvedValueOnce(response);
      await expect(keepAliveDepsFromEnv().syncOnce()).rejects.toThrow(message);
    }
    expect(supabase.signOut).toHaveBeenCalledTimes(cases.length);
  });

  it("syncOnce gives up after 20 seconds without an answer", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(
      (_url: URL, init: RequestInit) =>
        new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason))),
    );
    const pending = keepAliveDepsFromEnv().syncOnce();
    const outcome = expect(pending).rejects.toThrow("no answer in 20 s");
    await vi.advanceTimersByTimeAsync(20_000);
    await outcome;
  });
});
