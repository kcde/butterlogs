import { timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

// The keep-alive (PRD §5): once a day Vercel Cron and a GitHub Action call
// /api/keep-alive, which writes to Supabase and makes one PowerSync sync
// request, so neither free project pauses. Server only.

export type KeepAliveStep = "config" | "supabase" | "powersync";

export class KeepAliveError extends Error {
  constructor(
    readonly step: KeepAliveStep,
    cause: unknown,
  ) {
    super(`keep-alive ${step} failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = "KeepAliveError";
  }
}

export interface KeepAliveDeps {
  /** Upserts the heartbeat row. */
  beat: (at: Date) => Promise<void>;
  /** Signs in the keep-alive user and makes one sync request. */
  syncOnce: () => Promise<void>;
}

export type KeepAliveResult = { supabase: "ok"; powersync: "ok"; at: string };

/** Supabase first, then PowerSync; a failing step throws with its name. */
export async function runKeepAlive(deps: KeepAliveDeps, now = new Date()): Promise<KeepAliveResult> {
  try {
    await deps.beat(now);
  } catch (error) {
    throw new KeepAliveError("supabase", error);
  }
  try {
    await deps.syncOnce();
  } catch (error) {
    throw new KeepAliveError("powersync", error);
  }
  return { supabase: "ok", powersync: "ok", at: now.toISOString() };
}

/** `Authorization: Bearer <CRON_SECRET>`, compared in constant time. No secret set means nobody gets in. */
export function isAuthorized(header: string | null, secret: string | undefined) {
  if (!secret || !header) return false;
  const given = Buffer.from(header);
  const expected = Buffer.from(`Bearer ${secret}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** The whole route: 401 without the secret, 200 with the result, 500 naming the step that failed. */
export async function handleKeepAlive(
  request: Request,
  {
    secret,
    deps,
    report,
    now,
  }: {
    secret: string | undefined;
    /** Built only once the caller is let in, so a missing env var can't leak through a 401. */
    deps: () => KeepAliveDeps;
    report: (error: KeepAliveError) => void | Promise<void>;
    now?: Date;
  },
) {
  if (!isAuthorized(request.headers.get("authorization"), secret)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  const fail = async (failure: KeepAliveError) => {
    await report(failure);
    return Response.json({ error: `${failure.step} failed` }, { status: 500 });
  };
  let built: KeepAliveDeps;
  try {
    built = deps();
  } catch (error) {
    return fail(new KeepAliveError("config", error));
  }
  try {
    return Response.json(await runKeepAlive(built, now));
  } catch (error) {
    // runKeepAlive only throws KeepAliveErrors.
    return fail(error as KeepAliveError);
  }
}

const NO_SESSION = { auth: { persistSession: false, autoRefreshToken: false } };

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** The real Supabase and PowerSync calls, from the server's environment. */
export function keepAliveDepsFromEnv(): KeepAliveDeps {
  const supabaseUrl = required("NEXT_PUBLIC_SUPABASE_URL");
  const secretKey = required("SUPABASE_SECRET_KEY");
  const publishableKey = required("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY");
  const powersyncUrl = required("NEXT_PUBLIC_POWERSYNC_URL");
  const email = required("KEEPALIVE_EMAIL");
  const password = required("KEEPALIVE_PASSWORD");

  return {
    async beat(at) {
      const admin = createClient(supabaseUrl, secretKey, NO_SESSION);
      const { error } = await admin.from("heartbeat").upsert({ id: "daily", beat_at: at.toISOString() });
      if (error) throw new Error(error.message);
    },

    async syncOnce() {
      const client = createClient(supabaseUrl, publishableKey, NO_SESSION);
      const { data, error } = await client.auth.signInWithPassword({ email, password });
      if (error || !data.session) throw new Error(error?.message ?? "no session");
      try {
        await firstSyncLine(powersyncUrl, data.session.access_token);
      } finally {
        await client.auth.signOut();
      }
    },
  };
}

/**
 * One real sync request (the one PowerSync's client opens: POST /sync/stream
 * with `Authorization: Token …`), read up to its first line, then closed. The
 * keep-alive user belongs to no business, so that line is an empty checkpoint.
 */
async function firstSyncLine(powersyncUrl: string, token: string) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error("no answer in 20 s")), 20_000);
  try {
    const response = await fetch(new URL("/sync/stream", powersyncUrl), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/x-ndjson",
        authorization: `Token ${token}`,
      },
      body: JSON.stringify({ raw_data: true, include_checksum: true, client_id: "keep-alive" }),
      signal: controller.signal,
    });
    if (!response.ok || !response.body) throw new Error(`sync request answered ${response.status}`);

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    const line = text.split("\n")[0].trim();
    if (!line) throw new Error("the sync stream ended without a line");
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== "object" || parsed === null) throw new Error("unexpected sync line");
    if ("error" in parsed) throw new Error(`sync error: ${JSON.stringify(parsed)}`);
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}
