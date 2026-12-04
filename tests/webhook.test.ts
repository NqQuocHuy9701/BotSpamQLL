import { afterEach, describe, expect, it, vi } from "vitest";
import type { VercelRequest, VercelResponse } from "@vercel/node";

const loadConfig = vi.fn();
const handleUpdate = vi.fn();
const createTelegramClient = vi.fn(() => ({}));
const getClient = vi.fn(() => ({}));
const loadAiConfig = vi.fn();

vi.mock("../lib/config.js", () => ({ loadConfig }));
vi.mock("../lib/handler.js", () => ({ handleUpdate }));
vi.mock("../lib/telegram.js", () => ({ createTelegramClient }));
vi.mock("../lib/supabase.js", () => ({ getClient }));
vi.mock("../lib/ai.js", () => ({ loadAiConfig }));

const { default: handler } = await import("../api/webhook.js");

const messageRequest = {
  method: "POST",
  body: { update_id: 1, message: { chat: { id: 1, type: "private" } } },
} as VercelRequest;

function mockRes(): VercelResponse & {
  statusCode: number;
  body: unknown;
} {
  const res = {
    setHeader: vi.fn(),
    statusCode: 0,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res as unknown as VercelResponse & { statusCode: number; body: unknown };
}

describe("api/webhook", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("returns 200 for a valid update", async () => {
    loadConfig.mockReturnValue({
      botToken: "t",
      supabaseUrl: "u",
      supabaseKey: "k",
    });
    handleUpdate.mockResolvedValue(undefined);
    const ai = { botUsername: "test_bot" };
    loadAiConfig.mockReturnValueOnce(ai);

    const req = messageRequest;
    const res = mockRes();

    await handler(req, res);

    expect(res.statusCode).toBe(200);
    expect(handleUpdate).toHaveBeenCalledTimes(1);
    expect(handleUpdate).toHaveBeenCalledWith(
      messageRequest.body,
      expect.objectContaining({ ai })
    );
  });

  it("returns 500 when config is missing", async () => {
    loadConfig.mockImplementation(() => {
      throw new Error("Missing required environment variable: BOT_TOKEN");
    });

    const req = messageRequest;
    const res = mockRes();

    await handler(req, res);

    expect(res.statusCode).toBe(500);
    expect(handleUpdate).not.toHaveBeenCalled();
  });

  it("still returns 200 when the handler throws (handled outcome)", async () => {
    loadConfig.mockReturnValue({
      botToken: "t",
      supabaseUrl: "u",
      supabaseKey: "k",
    });
    handleUpdate.mockRejectedValue(new Error("boom"));

    const req = messageRequest;
    const res = mockRes();

    await handler(req, res);

    expect(res.statusCode).toBe(200);
  });

  it("acknowledges unsupported updates without initializing runtime dependencies", async () => {
    const req = { method: "POST", body: { update_id: 2 } } as VercelRequest;
    const res = mockRes();

    await handler(req, res);

    expect(res.statusCode).toBe(200);
    expect(loadConfig).not.toHaveBeenCalled();
    expect(getClient).not.toHaveBeenCalled();
    expect(handleUpdate).not.toHaveBeenCalled();
  });

  it("rejects GET without initializing runtime dependencies", async () => {
    const res = mockRes();
    await handler({ method: "GET" } as VercelRequest, res);

    expect(res.statusCode).toBe(405);
    expect(res.setHeader).toHaveBeenCalledWith("Allow", "POST");
    expect(getClient).not.toHaveBeenCalled();
  });

  it("passes a reaction through with the check-in client and skips AI configuration", async () => {
    loadConfig.mockReturnValue({
      botToken: "t",
      supabaseUrl: "u",
      supabaseKey: "k",
      checkinSupabaseUrl: "checkin-url",
      checkinSupabaseKey: "checkin-key",
    });
    handleUpdate.mockResolvedValue(undefined);
    const update = {
      update_id: 3,
      message_reaction: { chat: { id: -1002458492731 }, message_id: 9 },
    };
    const res = mockRes();
    await handler({ method: "POST", body: JSON.stringify(update) } as VercelRequest, res);

    expect(res.statusCode).toBe(200);
    expect(getClient).toHaveBeenCalledWith("checkin-url", "checkin-key");
    expect(loadAiConfig).not.toHaveBeenCalled();
    expect(handleUpdate).toHaveBeenCalledWith(
      update,
      expect.objectContaining({ checkinSupabase: expect.any(Object), ai: undefined })
    );
  });

  it("dispatches a Telegram review callback without loading AI configuration", async () => {
    loadConfig.mockReturnValue({ botToken: "t", supabaseUrl: "u", supabaseKey: "k" });
    handleUpdate.mockResolvedValue(undefined);
    const update = { update_id: 4, callback_query: { id: "tap", data: "qr:key:a" } };
    const res = mockRes();
    await handler({ method: "POST", body: update } as VercelRequest, res);

    expect(res.statusCode).toBe(200);
    expect(handleUpdate).toHaveBeenCalledWith(update, expect.objectContaining({ ai: undefined }));
    expect(loadAiConfig).not.toHaveBeenCalled();
  });
});
