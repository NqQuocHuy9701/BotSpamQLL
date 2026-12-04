import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createTelegramClient,
  deleteWithRetry,
  splitForTelegram,
  withTimeout,
  TimeoutError,
  type TelegramClient,
} from "../lib/telegram.js";

describe("splitForTelegram", () => {
  it("returns the text as a single chunk when under the limit", () => {
    expect(splitForTelegram("short", 100)).toEqual(["short"]);
  });

  it("splits on line boundaries without cutting a line in half", () => {
    const lines = Array.from({ length: 10 }, (_, i) => `line-${i}`);
    const text = lines.join("\n");
    const parts = splitForTelegram(text, 20);
    // Every chunk is within the limit, and no line is broken.
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(20);
    }
    // Rejoining all chunks line-wise recovers every original line in order.
    expect(parts.join("\n").split("\n")).toEqual(lines);
    expect(parts.length).toBeGreaterThan(1);
  });

  it("hard-splits a single over-long line as a last resort", () => {
    const parts = splitForTelegram("x".repeat(50), 20);
    expect(parts).toEqual(["x".repeat(20), "x".repeat(20), "x".repeat(10)]);
  });

  it("keeps a long real-world summary under 4096 per chunk", () => {
    const big = Array.from({ length: 90 }, (_, i) => `- HS ${i} -> @SA_User${i}`).join("\n");
    const parts = splitForTelegram(big);
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(4000);
    }
  });
});

function mockFetchOnce(payload: unknown): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      json: async () => payload,
    })) as unknown as typeof fetch
  );
}

describe("createTelegramClient.sendMessage", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("classifies a successful send", async () => {
    mockFetchOnce({ ok: true, result: { message_id: 42 } });
    const client = createTelegramClient("token");
    const result = await client.sendMessage(1, "hi");
    expect(result).toEqual({ ok: true, messageId: 42 });
  });

  it("sends an inline keyboard and acknowledges its callback", async () => {
    const spy = vi.fn(async (_url: string, _init?: RequestInit) => ({
      json: async () => ({ ok: true, result: { message_id: 1 } }),
    }));
    vi.stubGlobal("fetch", spy);
    const client = createTelegramClient("token");
    const keyboard = [[{ text: "Đúng người", callback_data: "qr:key:a" }]];
    await client.sendMessage(1, "Duyệt mapping", undefined, undefined, keyboard);
    await client.answerCallbackQuery?.("tap");

    expect(JSON.parse(String(spy.mock.calls[0][1]?.body))).toMatchObject({
      reply_markup: { inline_keyboard: keyboard },
    });
    expect(spy.mock.calls[1][0]).toMatch(/\/answerCallbackQuery$/);
    expect(JSON.parse(String(spy.mock.calls[1][1]?.body))).toEqual({ callback_query_id: "tap" });
  });

  it("classifies a 403 as forbidden", async () => {
    mockFetchOnce({ ok: false, error_code: 403, description: "Forbidden" });
    const client = createTelegramClient("token");
    const result = await client.sendMessage(1, "hi");
    expect(result).toEqual({
      ok: false,
      forbidden: true,
      description: "Forbidden",
    });
  });

  it("classifies a non-403 failure as not forbidden", async () => {
    mockFetchOnce({ ok: false, error_code: 400, description: "Bad Request" });
    const client = createTelegramClient("token");
    const result = await client.sendMessage(1, "hi");
    expect(result).toEqual({
      ok: false,
      forbidden: false,
      description: "Bad Request",
    });
  });

  it("sends the exact text byte-for-byte", async () => {
    const spy = vi.fn(async (_url: string, _init?: RequestInit) => ({
      json: async () => ({ ok: true, result: { message_id: 1 } }),
    }));
    vi.stubGlobal("fetch", spy as unknown as typeof fetch);
    const client = createTelegramClient("token");
    await client.sendMessage(99, "TK: user / MK: pass");
    const body = JSON.parse((spy.mock.calls[0][1] as RequestInit).body as string);
    expect(body).toEqual({ chat_id: 99, text: "TK: user / MK: pass" });
  });

  it("includes reply_to_message_id when a reply target is given", async () => {
    const spy = vi.fn(async (_url: string, _init?: RequestInit) => ({
      json: async () => ({ ok: true, result: { message_id: 1 } }),
    }));
    vi.stubGlobal("fetch", spy as unknown as typeof fetch);
    const client = createTelegramClient("token");
    await client.sendMessage(42, "xong rồi nhé", 400);
    const body = JSON.parse((spy.mock.calls[0][1] as RequestInit).body as string);
    expect(body).toEqual({
      chat_id: 42,
      text: "xong rồi nhé",
      reply_to_message_id: 400,
      allow_sending_without_reply: true,
    });
  });

  it("omits reply fields when no reply target is given", async () => {
    const spy = vi.fn(async (_url: string, _init?: RequestInit) => ({
      json: async () => ({ ok: true, result: { message_id: 1 } }),
    }));
    vi.stubGlobal("fetch", spy as unknown as typeof fetch);
    const client = createTelegramClient("token");
    await client.sendMessage(42, "no reply");
    const body = JSON.parse((spy.mock.calls[0][1] as RequestInit).body as string);
    expect(body.reply_to_message_id).toBeUndefined();
    expect(body.allow_sending_without_reply).toBeUndefined();
  });
});

describe("createTelegramClient.deleteMessage", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("classifies a successful delete", async () => {
    mockFetchOnce({ ok: true });
    const client = createTelegramClient("token");
    expect(await client.deleteMessage(1, 2)).toEqual({ ok: true });
  });

  it("classifies a failed delete", async () => {
    mockFetchOnce({ ok: false, description: "message not found" });
    const client = createTelegramClient("token");
    expect(await client.deleteMessage(1, 2)).toEqual({
      ok: false,
      description: "message not found",
    });
  });

  it("normalizes a rejected fetch into a structured failure (no throw)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNRESET");
      }) as unknown as typeof fetch
    );
    const client = createTelegramClient("token");
    const result = await client.deleteMessage(1, 2);
    expect(result.ok).toBe(false);
    expect((result as { description: string }).description).toBe("ECONNRESET");
  });
});

describe("createTelegramClient.sendMessage transport failures", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("normalizes a rejected fetch into a non-forbidden failure (no throw)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("getaddrinfo ENOTFOUND");
      }) as unknown as typeof fetch
    );
    const client = createTelegramClient("token");
    const result = await client.sendMessage(1, "hi");
    expect(result).toEqual({
      ok: false,
      forbidden: false,
      description: "getaddrinfo ENOTFOUND",
    });
  });
});

describe("createTelegramClient.downloadFile", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("resolves getFile then downloads the bytes from the file host", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]).buffer;
    const spy = vi
      .fn()
      .mockResolvedValueOnce({
        json: async () => ({
          ok: true,
          result: { file_path: "documents/x.xlsx" },
        }),
      })
      .mockResolvedValueOnce({
        arrayBuffer: async () => bytes,
      });
    vi.stubGlobal("fetch", spy as unknown as typeof fetch);

    const client = createTelegramClient("token");
    const result = await client.downloadFile("file-123");

    expect(result.ok).toBe(true);
    expect((result as { buffer: Buffer }).buffer).toEqual(
      Buffer.from([1, 2, 3, 4])
    );
    // First call hits getFile with the file_id; second hits the /file/bot host.
    expect(spy.mock.calls[0][0]).toBe(
      "https://api.telegram.org/bottoken/getFile?file_id=file-123"
    );
    expect(spy.mock.calls[1][0]).toBe(
      "https://api.telegram.org/file/bottoken/documents/x.xlsx"
    );
  });

  it("returns a structured failure when getFile reports not-ok", async () => {
    mockFetchOnce({ ok: false, description: "file not found" });
    const client = createTelegramClient("token");
    const result = await client.downloadFile("missing");
    expect(result).toEqual({ ok: false, description: "file not found" });
  });

  it("returns a structured failure when fetch rejects (no throw)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNRESET");
      }) as unknown as typeof fetch
    );
    const client = createTelegramClient("token");
    const result = await client.downloadFile("file-123");
    expect(result.ok).toBe(false);
    expect((result as { description: string }).description).toBe("ECONNRESET");
  });
});

describe("withTimeout", () => {
  it("resolves when the promise settles in time", async () => {
    await expect(withTimeout(Promise.resolve("ok"), 1000)).resolves.toBe("ok");
  });

  it("rejects with TimeoutError when the promise is too slow", async () => {
    vi.useFakeTimers();
    const slow = new Promise((resolve) => setTimeout(resolve, 5000));
    const guarded = withTimeout(slow, 10);
    const assertion = expect(guarded).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(20);
    await assertion;
    vi.useRealTimers();
  });
});

describe("deleteWithRetry", () => {
  it("returns on the first successful attempt", async () => {
    const client: TelegramClient = {
      sendMessage: vi.fn(),
      deleteMessage: vi.fn(async () => ({ ok: true as const })),
      downloadFile: vi.fn(),
    };
    const result = await deleteWithRetry(client, 1, 2);
    expect(result).toEqual({ ok: true });
    expect(client.deleteMessage).toHaveBeenCalledTimes(1);
  });

  it("stops after 3 attempts when deletes keep failing", async () => {
    const client: TelegramClient = {
      sendMessage: vi.fn(),
      deleteMessage: vi.fn(async () => ({
        ok: false as const,
        description: "fail",
      })),
      downloadFile: vi.fn(),
    };
    const result = await deleteWithRetry(client, 1, 2);
    expect(result).toEqual({ ok: false, description: "fail" });
    expect(client.deleteMessage).toHaveBeenCalledTimes(3);
  });

  it("retries until success within the attempt budget", async () => {
    const deleteMessage = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, description: "fail" })
      .mockResolvedValueOnce({ ok: true });
    const client: TelegramClient = {
      sendMessage: vi.fn(),
      deleteMessage,
      downloadFile: vi.fn(),
    };
    const result = await deleteWithRetry(client, 1, 2);
    expect(result).toEqual({ ok: true });
    expect(deleteMessage).toHaveBeenCalledTimes(2);
  });

  it("recovers after a rejected attempt and still succeeds", async () => {
    const deleteMessage = vi
      .fn()
      .mockRejectedValueOnce(new Error("socket hang up"))
      .mockResolvedValueOnce({ ok: true });
    const client: TelegramClient = {
      sendMessage: vi.fn(),
      deleteMessage,
      downloadFile: vi.fn(),
    };
    const result = await deleteWithRetry(client, 1, 2);
    expect(result).toEqual({ ok: true });
    expect(deleteMessage).toHaveBeenCalledTimes(2);
  });

  it("stops after 3 rejected attempts and returns a structured failure", async () => {
    const deleteMessage = vi
      .fn()
      .mockRejectedValue(new Error("socket hang up"));
    const client: TelegramClient = {
      sendMessage: vi.fn(),
      deleteMessage,
      downloadFile: vi.fn(),
    };
    const result = await deleteWithRetry(client, 1, 2);
    expect(result.ok).toBe(false);
    expect((result as { description: string }).description).toBe("socket hang up");
    expect(deleteMessage).toHaveBeenCalledTimes(3);
  });
});
