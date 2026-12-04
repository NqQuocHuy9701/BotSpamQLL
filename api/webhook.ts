// Vercel Serverless Function entry point. HTTP boundary only: parse the
// Telegram update, validate config, delegate to the handler, and reply to
// Telegram quickly.

import type { VercelRequest, VercelResponse } from "@vercel/node";
import { loadConfig } from "../lib/config.js";
import type { Deps } from "../lib/handler.js";
import type { TelegramUpdate } from "../lib/types.js";

export default async function handler(
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    res.status(405).json({ error: "method not allowed" });
    return;
  }

  const update = parseUpdate(req.body);
  if (!update?.message?.chat && !update?.message_reaction?.chat && !update?.callback_query?.id) {
    res.status(200).json({ ok: true });
    return;
  }

  // Validate runtime config only for supported updates.
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : "configuration error",
    });
    return;
  }

  const [{ handleUpdate }, { getClient }, { createTelegramClient }, aiModule] =
    await Promise.all([
      import("../lib/handler.js"),
      import("../lib/supabase.js"),
      import("../lib/telegram.js"),
      update.message ? import("../lib/ai.js") : undefined,
    ]);

  // Client thứ 2 trỏ sang project Supabase chứa checkin_logs (nếu đã cấu hình).
  const checkinSupabase =
    config.checkinSupabaseUrl && config.checkinSupabaseKey
      ? getClient(config.checkinSupabaseUrl, config.checkinSupabaseKey)
      : undefined;

  const deps: Deps = {
    telegram: createTelegramClient(config.botToken),
    supabase: getClient(config.supabaseUrl, config.supabaseKey),
    relayEnabled: config.relayEnabled,
    checkinSupabase,
    ai: aiModule?.loadAiConfig(),
  };

  // Always return HTTP 200 for handled message-processing outcomes so Telegram
  // does not re-deliver the same update and cause a retry storm.
  try {
    await handleUpdate(update, deps);
  } catch {
    // Swallow handled-flow errors; still acknowledge to Telegram with 200.
  }

  res.status(200).json({ ok: true });
}

function parseUpdate(body: unknown): TelegramUpdate | undefined {
  if (typeof body === "string") {
    try {
      return JSON.parse(body) as TelegramUpdate;
    } catch {
      return undefined;
    }
  }
  if (body && typeof body === "object") {
    return body as TelegramUpdate;
  }
  return undefined;
}
