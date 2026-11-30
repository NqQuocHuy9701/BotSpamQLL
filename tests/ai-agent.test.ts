// Kiểm thử lớp hội thoại Bee bằng MOCK (không gọi Groq thật, không chạm DB thật).
import { describe, it, expect, vi } from "vitest";
import {
  maybeHandleAi,
  loadAiConfig,
  setTpmStateForTest,
  loadNotes,
  adminNotesRowId,
  LEGACY_NOTES_ROW_ID,
  handlePendingPost,
  foldVi,
  buildDayCaseStats,
} from "../lib/ai.js";

const ADMIN = 6532155675;
const NOW = new Date("2026-11-06T03:00:00Z"); // 10:00 giờ VN
const HISTORY_ROW = -9102;

async function withDataEvidence<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.AI_DATA_EVIDENCE_ENABLED;
  vi.stubEnv("AI_DATA_EVIDENCE_ENABLED", "true");
  try {
    return await run();
  } finally {
    vi.stubEnv("AI_DATA_EVIDENCE_ENABLED", previous);
  }
}

// Supabase giả: lưu pending_batches theo admin_id, mọi truy vấn khác trả rỗng.
function fakeDb(seed: Record<number, unknown> = {}, tableRows: Record<string, unknown[]> = {}) {
  const store = new Map<number, unknown>(Object.entries(seed).map(([k, v]) => [Number(k), v]));
  const from = (table: string) => {
    const filters: Record<string, unknown> = {};
    let updateValue: any;
    const chain: any = {
      select: () => chain,
      gte: () => chain,
      lt: () => chain,
      gt: () => chain,
      order: () => chain,
      limit: () => chain,
      in: () => chain,
      ilike: () => chain,
      update: (value: unknown) => ((updateValue = value), chain),
      delete: () => chain,
      eq: (k: string, v: unknown) => ((filters[k] = v), chain),
      maybeSingle: async () => {
        const id = filters.admin_id as number | undefined;
        return table === "pending_batches" && id !== undefined && store.has(id)
          ? { data: { items: store.get(id) }, error: null }
          : { data: null, error: null };
      },
      upsert: async (row: { admin_id: number; items: unknown }) => {
        if (table === "pending_batches") store.set(row.admin_id, row.items);
        return { error: null };
      },
      insert: async (row?: { admin_id: number; items: unknown }) => {
        if (table === "pending_batches" && row) {
          if (store.has(row.admin_id)) return { error: { code: "23505" } };
          store.set(row.admin_id, row.items);
        }
        return { error: null };
      },
      then: (res: (v: unknown) => unknown) => {
        if (table === "pending_batches" && updateValue) {
          const id = filters.admin_id as number;
          const item = store.get(id) as any;
          if (item && item.status === filters["items->>status"] &&
              (filters["items->>updatedAt"] === undefined || item.updatedAt === filters["items->>updatedAt"])) {
            store.set(id, updateValue.items);
            return res({ data: [{ items: updateValue.items }], error: null, count: 1 });
          }
          return res({ data: [], error: null, count: 0 });
        }
        return res({ data: tableRows[table] ?? [], error: null, count: 0 });
      },
    };
    return chain;
  };
  return { db: { from } as any, store };
}

type FakeRes = { status: number; body?: unknown; headers?: Record<string, string> } | Error;
function fakeFetch(queue: FakeRes[]) {
  const bodies: any[] = [];
  const f = vi.fn(async (_url: string, init: { body: string }) => {
    bodies.push(JSON.parse(init.body));
    const r = queue.shift();
    if (!r) throw new Error("hết response giả");
    if (r instanceof Error) throw r;
    return {
      ok: r.status < 300,
      status: r.status,
      headers: { get: (k: string) => r.headers?.[k.toLowerCase()] ?? null },
      json: async () => r.body,
      text: async () => JSON.stringify(r.body ?? ""),
    };
  });
  return { f, bodies };
}
const say = (content: string, tool_calls?: unknown[]) => ({
  status: 200,
  body: { choices: [{ message: { content, tool_calls } }], usage: { prompt_tokens: 100, completion_tokens: 20 } },
});

function setup(
  queue: FakeRes[],
  seed: Record<number, unknown> = {},
  tableRows: Record<string, unknown[]> = {}
) {
  setTpmStateForTest(null);
  const { db, store } = fakeDb(seed, tableRows);
  const { f, bodies } = fakeFetch(queue);
  const sent: { chat: number; text: string; replyTo?: number }[] = [];
  const telegram: any = {
    sendMessage: vi.fn(
      async (chat: number, text: string, replyTo?: number) => (sent.push({ chat, text, replyTo }), { ok: true })
    ),
  };
  const ai = { ...loadAiConfig({ AI_ENABLED: "true", GROQ_API_KEY: "k" })!, fetchImpl: f as any };
  const deps: any = { telegram, supabase: db, ai };
  const run = (text: string, chatId = ADMIN, type = "private", fromId = ADMIN) =>
    maybeHandleAi(
      { message_id: 1, chat: { id: chatId, type }, from: { id: fromId }, text } as any,
      deps,
      [ADMIN],
      { now: NOW, rng: () => 0 }
    );
  return { run, f, bodies, sent, store, db, deps };
}

const turns = (key: string, n: number, t = NOW.getTime() - 60_000) => ({
  kind: "history",
  byUser: {
    [key]: Array.from({ length: n }, (_, i) => ({
      t,
      role: i % 2 ? "assistant" : "user",
      content: `lượt ${i}`,
    })),
  },
});

describe("Nhóm A: TypeScript xử lý, KHÔNG gọi Groq", () => {
  it("trả IN/OUT VHHS từ Supabase khi admin hỏi ai đã check-out", async () => {
    const t = setup([]);
    const query = {
      select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(),
      in: vi.fn().mockReturnThis(), gte: vi.fn().mockReturnThis(),
      lte: vi.fn().mockReturnThis(), order: vi.fn().mockReturnThis(),
      then: (resolve: (value: unknown) => unknown) => resolve({ data: [
        { username: "ctv", loai: "Check in", created_at: "2026-11-06T08:00:00+00:00" },
        { username: "ctv", loai: "Check out", created_at: "2026-11-06T09:30:00+00:00" },
      ], error: null }),
    };
    t.deps.checkinSupabase = { from: vi.fn(() => query) };

    expect(await t.run("Có bao nhiêu CTV đã check-out?")).toBe(true);
    expect(t.sent[0].text).toContain("@ctv · IN 08:00 → OUT 09:30");
    expect(t.f).not.toHaveBeenCalled();
  });
  it("yêu cầu nghiệp vụ khớp luật (ai đang trực)", async () => {
    const t = setup([]);
    expect(await t.run("ai đang trực")).toBe(true);
    expect(t.f).not.toHaveBeenCalled();
    expect(t.sent.length).toBe(1);
  });
  it("xã giao ngắn khi chưa có mạch hội thoại", async () => {
    const t = setup([]);
    await t.run("ok");
    expect(t.f).not.toHaveBeenCalled();
    expect(t.sent[0].text).not.toMatch(/^Dạ .* ạ$/);
  });
  it("hỏi Bee nhớ gì", async () => {
    const t = setup([]);
    await t.run("em nhớ được những gì rồi");
    expect(t.f).not.toHaveBeenCalled();
  });
  it("người không phải admin nhắn riêng: không xử lý", async () => {
    const t = setup([]);
    expect(await t.run("chào bee", 111, "private", 111)).toBe(false);
    expect(t.f).not.toHaveBeenCalled();
  });
});

describe("Nhóm B: cần AI, đúng 1 lượt hội thoại", () => {
  it("câu tự do: 1 lần gọi, trả lời tự nhiên, lưu ngữ cảnh", async () => {
    const t = setup([say("Hôm nay ổn anh ơi, chưa có gì gấp 😊")]);
    await t.run("hôm nay thế nào em");
    expect(t.f).toHaveBeenCalledTimes(1);
    expect(t.sent.map((s) => s.text)).toEqual(["Hôm nay ổn anh ơi, chưa có gì gấp 😊"]);
    expect(t.bodies[0].max_completion_tokens).toBe(300);
    const h = t.store.get(HISTORY_ROW) as any;
    expect(h.byUser[`${ADMIN}:${ADMIN}`].length).toBe(2);
  });
  it("'ok' giữa cuộc trò chuyện -> để AI hiểu theo mạch", async () => {
    const t = setup([say("Em gửi nhé")], { [HISTORY_ROW]: turns(`${ADMIN}:${ADMIN}`, 2) });
    await t.run("ok");
    expect(t.f).toHaveBeenCalledTimes(1);
  });
  it("chỉ gửi tối đa 6 lượt lịch sử", async () => {
    const t = setup([say("Dạ")], { [HISTORY_ROW]: turns(`${ADMIN}:${ADMIN}`, 10) });
    await t.run("còn nhóm kia thì sao");
    const roles = t.bodies[0].messages.map((m: any) => m.role);
    expect(roles.filter((r: string) => r !== "system").length).toBe(7); // 6 lịch sử + câu hiện tại
  });
  it("ngữ cảnh tách theo chat: lịch sử trong nhóm không lọt sang chat riêng", async () => {
    const t = setup([say("Dạ")], { [HISTORY_ROW]: turns(`-1002458492731:${ADMIN}`, 4) });
    await t.run("còn nhóm kia thì sao");
    expect(t.bodies[0].messages.length).toBe(2); // system + câu hiện tại
  });
  it("gọi công cụ rồi trả lời: 2 lần gọi, số liệu từ công cụ", async () => {
    await withDataEvidence(async () => {
    const tool = { id: "c1", type: "function", function: { name: "xem_so_lieu", arguments: "{}" } };
    const t = setup(
      [say("", [tool]), say("QLL với HTKT đều sạch case rồi ạ")],
      {},
      { qll_tracking: [{ message_id: 12345, handled: false, content: "case lớp TOAN.2026.1234" }] }
    );
    await t.run("tình hình 2 nhóm sao em");
    expect(t.f).toHaveBeenCalledTimes(2);
    expect(t.bodies[1].messages.some((m: any) => m.role === "tool")).toBe(true);
    expect(t.sent.at(-1)!.text).toContain("QLL: tổng 1, đã xử lý 0, còn tồn 1");
    expect(t.sent.at(-1)!.text).toContain("https://t.me/c/2273179613/12345");
    expect(t.sent.at(-1)!.text).toContain("Nguồn: sổ case QLL/HTKT (qll_tracking)");
    expect(t.sent.at(-1)!.text).toContain("Truy vấn lúc 10:00 ngày 06/11 (giờ Việt Nam)");
    expect(t.sent.at(-1)!.text).not.toContain("đều sạch case");
    });
  });

  it("thêm link tin gốc cho từng case tồn trong số liệu đọc từ backend", async () => {
    await withDataEvidence(async () => {
    const { db } = fakeDb({}, {
      qll_tracking: [{ message_id: 321, handled: false, content: "case QLL" },
        { message_id: -(456 * 10 + 1), handled: false, content: "case TOAN.2026.1234" }],
    });
    const result = await buildDayCaseStats(db, NOW, { evidence: true });
    expect(result).toContain("https://t.me/c/2273179613/321");
    expect(result).toContain("https://t.me/c/2458492731/456");
    });
  });

  it("fails closed when a read-only backend query fails instead of sending a model guess", async () => {
    await withDataEvidence(async () => {
    const tool = { id: "read-fail", type: "function", function: { name: "xem_so_lieu", arguments: "{}" } };
    const t = setup([say("", [tool]), say("Có 99 case tồn ạ")]);
    const originalFrom = t.deps.supabase.from;
    t.deps.supabase.from = (table: string) => {
      if (table === "qll_tracking") return { select: () => { throw new Error("database unavailable"); } };
      return originalFrom(table);
    };

    await t.run("tình hình case hôm nay thế nào");

    expect(t.f).toHaveBeenCalledTimes(1);
    expect(t.sent.at(-1)!.text).toContain("chưa truy cập được sổ case QLL/HTKT");
    expect(t.sent.at(-1)!.text).toContain("10:00 ngày 06/11");
    expect(t.sent.at(-1)!.text).not.toContain("99 case");
    });
  });

  it("keeps the current AI reply behavior when evidence mode is disabled", async () => {
    const tool = { id: "legacy-read", type: "function", function: { name: "xem_so_lieu", arguments: "{}" } };
    const t = setup([say("", [tool]), say("Theo em hôm nay ổn ạ")], {}, {
      qll_tracking: [{ message_id: 12345, handled: false, content: "case lớp TOAN.2026.1234" }],
    });
    await t.run("tình hình 2 nhóm sao em");
    const toolResult = t.bodies[1].messages.find((m: any) => m.role === "tool")?.content;
    expect(toolResult).not.toContain("https://t.me/c/");
    expect(t.sent.at(-1)!.text).toBe("Theo em hôm nay ổn ạ");
    expect(t.sent.at(-1)!.text).not.toContain("Nguồn:");
  });
  it("carries a clarification and the user's short answer into the next turn", async () => {
    vi.stubEnv("AI_DIALOGUE_MODE_ENABLED", "true");
    try {
      const t = setup([say("Anh muốn xem nhóm nào ạ?"), say("Dạ, em đang kiểm tra HTKT cho anh đây ạ.")]);
      await t.run("phân tích giúp anh tình hình công việc hôm nay");
      await t.run("HTKT");
      expect(t.bodies[1].messages[0].content).toContain("Hội thoại nối tiếp");
      expect(t.bodies[1].messages.some((m: any) => m.role === "user" && m.content.includes("phân tích giúp anh tình hình công việc hôm nay"))).toBe(true);
      expect(t.bodies[1].messages.at(-1).content).toContain("HTKT");
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("turns a tool call with missing required data into a clarification", async () => {
    const missingCaseKey = {
      id: "missing-case-key", type: "function", function: { name: "tra_cuu_case", arguments: "{}" },
    };
    const t = setup([say("", [missingCaseKey])]);
    await t.run("tra case này giúp anh");
    expect(t.f).toHaveBeenCalledTimes(1);
    expect(t.sent.at(-1)?.text).toContain("mã lớp");
  });
  it("resumes the same owned task after the admin supplies the missing lookup key", async () => {
    vi.stubEnv("AI_DIALOGUE_MODE_ENABLED", "true");
    vi.stubEnv("AI_TASK_STATE_ENABLED", "true");
    vi.stubEnv("AI_DATA_EVIDENCE_ENABLED", "true");
    try {
      const missing = { id: "lookup-missing", type: "function", function: { name: "tra_cuu_case", arguments: "{}" } };
      const completed = { id: "lookup-complete", type: "function", function: { name: "tra_cuu_case", arguments: JSON.stringify({ tu_khoa: "HS203745" }) } };
      const t = setup([say("", [missing]), say("", [completed]), say("Em chưa thấy case này trong dữ liệu hiện có ạ.")]);
      await t.run("tra case này giúp anh");
      const waiting = [...t.store.values()].find((value: any) => value?.kind === "agent_task" && value.intent === "assistant_tool_workflow") as any;
      expect(waiting.status).toBe("AWAITING_INPUT");
      expect(waiting.stepStatuses).toEqual(["AWAITING_INPUT"]);

      await t.run("HS203745");

      const finished = [...t.store.values()].find((value: any) => value?.taskId === waiting.taskId) as any;
      expect(finished.status).toBe("COMPLETED");
      expect(finished.stepStatuses).toEqual(["COMPLETED"]);
      expect(t.sent.at(-1)?.text).toContain("Không tìm thấy case nào chứa \"HS203745\"");
      expect([...t.store.values()].some((value: any) => value?.kind === "agent_task_link" && value.taskId === "")).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("persists a private multi-tool workflow and suppresses a duplicate Telegram update", async () => {
    vi.stubEnv("AI_TASK_STATE_ENABLED", "true");
    vi.stubEnv("AI_APPROVAL_GATE_ENABLED", "false");
    try {
      const call = (id: string) => ({ id, type: "function", function: { name: "xem_so_lieu", arguments: "{}" } });
      const t = setup([say("", [call("step-1"), call("step-2")]), say("Đã kiểm tra xong."), say("", [call("retry")])]);
      await t.run("kiểm tra tình hình hai nhóm");
      const task = [...t.store.values()].find((value: any) => value?.kind === "agent_task" && value.intent === "assistant_tool_workflow") as any;
      expect(task.status).toBe("COMPLETED");
      expect(task.plan).toEqual(["tool:xem_so_lieu", "tool:xem_so_lieu"]);
      expect(task.stepStatuses).toEqual(["COMPLETED", "COMPLETED"]);

      const messagesBeforeRetry = t.sent.length;
      await t.run("kiểm tra tình hình hai nhóm");
      expect(t.sent.length).toBe(messagesBeforeRetry + 1);
      expect(t.sent.at(-1)?.text).toContain("không chạy lặp lại");
      expect(task.status).toBe("COMPLETED");
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("bỏ markdown trong câu trả lời", async () => {
    const t = setup([say("Còn **1 case** HTKT ạ")]);
    await t.run("htkt sao rồi em");
    expect(t.sent[0].text).toBe("Còn 1 case HTKT ạ");
  });
});

describe("planner shadow mode", () => {
  it("runs without tools and cannot change or execute the primary reply", async () => {
    vi.stubEnv("AI_PLANNER_SHADOW", "true");
    vi.stubEnv("AI_TASK_STATE_ENABLED", "false");
    try {
      const planner = JSON.stringify({
        intent: "send a group message",
        missing_data: [],
        steps: [{ tool: "gui_tin_nhom", purpose: "send requested message" }],
        risk: "high",
      });
      const t = setup([say("Anh có thể nhắn: Xin lỗi phụ huynh vì phản hồi chậm ạ."), say(planner)]);

      await t.run("soạn giúp anh tin xin lỗi phụ huynh vì phản hồi chậm");

      expect(t.f).toHaveBeenCalledTimes(2);
      expect(t.sent.map((item) => item.text)).toEqual(["Anh có thể nhắn: Xin lỗi phụ huynh vì phản hồi chậm ạ."]);
      expect(t.bodies[1].tools).toBeUndefined();
      expect(t.bodies[1].tool_choice).toBeUndefined();
      expect(t.sent).toHaveLength(1);
      expect((t.store.get(-202611064) as any)?.count).toBe(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("skips the shadow planner when the primary request consumes the remaining daily budget", async () => {
    vi.stubEnv("AI_PLANNER_SHADOW", "true");
    try {
      const t = setup(
        [say("Dạ, em xem giúp anh nhé.")],
        { [-202611064]: { day: "2026-11-06", count: 299, last: {} } }
      );
      await t.run("phân tích giúp anh tình hình công việc hôm nay");
      expect(t.f).toHaveBeenCalledTimes(1);
      expect((t.store.get(-202611064) as any)?.count).toBe(300);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("stores an owner-scoped, expiring draft only when task state is enabled", async () => {
    vi.stubEnv("AI_PLANNER_SHADOW", "true");
    vi.stubEnv("AI_TASK_STATE_ENABLED", "true");
    try {
      const planner = JSON.stringify({
        intent: "send a group message",
        missing_data: [],
        steps: [{ tool: "gui_tin_nhom", purpose: "includes user text and must not be stored" }],
        risk: "high",
      });
      const toolCall = {
        id: "post-1", type: "function",
        function: { name: "gui_tin_nhom", arguments: JSON.stringify({ ten_nhom: "Ops team", noi_dung: "Bản nháp riêng" }) },
      };
      const t = setup(
        [say("", [toolCall]), say(planner)],
        {
          [-9104]: {
            kind: "groups",
            groups: { "-1001234": { title: "Ops team", type: "supergroup", lastSeen: NOW.toISOString() } },
          },
        }
      );

      await t.run("soạn giúp anh tin gửi vào Ops team");

      const tasks = [...t.store.values()].filter((value: any) => value?.kind === "agent_task") as any[];
      expect(tasks).toHaveLength(1);
      expect(tasks[0].ownerUserId).toBe(ADMIN);
      expect(tasks[0].ownerAdminId).toBe(ADMIN);
      expect(tasks[0].chatId).toBe(ADMIN);
      expect(tasks[0].plan).toEqual(["tool:gui_tin_nhom"]);
      expect(tasks[0].status).toBe("AWAITING_APPROVAL");
      expect(tasks[0].expiresAt).toBe(new Date(NOW.getTime() + 10 * 60_000).toISOString());
      expect(JSON.stringify(tasks[0])).not.toContain("includes user text");
      expect(JSON.stringify(tasks[0])).not.toContain("soạn giúp anh tin gửi vào Ops team");
      expect(t.sent).toHaveLength(1);
      expect(t.sent[0].text).toContain("Em định gửi vào nhóm");
      expect(t.sent[0].chat).toBe(ADMIN);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("Lỗi & hạn mức: không gọi AI lặp lại, báo bận thân thiện", () => {
  const busy = /bận/;
  it("429 có Retry-After dài: không thử lại, báo rõ phải đợi", async () => {
    const t = setup([{ status: 429, headers: { "retry-after": "30" } }]);
    await t.run("hôm nay thế nào em");
    expect(t.f).toHaveBeenCalledTimes(1);
    expect(t.sent[0].text).toMatch(/đợi khoảng 30 giây/);
  });
  it("429 không có Retry-After: không thử lại", async () => {
    const t = setup([{ status: 429 }]);
    await t.run("hôm nay thế nào em");
    expect(t.f).toHaveBeenCalledTimes(1);
  });
  it("5xx: thử lại đúng 1 lần", async () => {
    const t = setup([{ status: 503 }, { status: 503 }]);
    await t.run("hôm nay thế nào em");
    expect(t.f).toHaveBeenCalledTimes(2);
    expect(t.sent[0].text).toMatch(busy);
  });
  it("5xx rồi thành công", async () => {
    const t = setup([{ status: 500 }, say("Ổn rồi anh")]);
    await t.run("hôm nay thế nào em");
    expect(t.sent[0].text).toBe("Ổn rồi anh");
  });
  it("401 / 400: không thử lại", async () => {
    for (const status of [401, 400]) {
      const t = setup([{ status, body: { error: "x" } }]);
      await t.run("hôm nay thế nào em");
      expect(t.f).toHaveBeenCalledTimes(1);
      expect(t.sent[0].text).toMatch(busy);
    }
  });
  it("timeout / mất kết nối: không thử lại, không lỗi ra ngoài", async () => {
    const t = setup([new Error("The operation was aborted")]);
    expect(await t.run("hôm nay thế nào em")).toBe(true);
    expect(t.f).toHaveBeenCalledTimes(1);
    expect(t.sent[0].text).toMatch(busy);
  });
});

describe("Hiệu ứng 'đang nhập...' khi chờ AI", () => {
  function setupTyping(queue: FakeRes[], botToken?: string) {
    const typing = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal("fetch", typing);
    const t = setup(queue);
    const { db } = fakeDb();
    const { f } = fakeFetch(queue);
    const sent: string[] = [];
    const deps: any = {
      telegram: { sendMessage: async (_c: number, text: string) => (sent.push(text), { ok: true }) },
      supabase: db,
      ai: { ...loadAiConfig({ AI_ENABLED: "true", GROQ_API_KEY: "k" })!, fetchImpl: f as any, botToken },
    };
    const run = (text: string) =>
      maybeHandleAi(
        { message_id: 1, chat: { id: ADMIN, type: "private" }, from: { id: ADMIN }, text } as any,
        deps,
        [ADMIN],
        { now: NOW, rng: () => 0 }
      );
    void t;
    return { run, typing, f, sent };
  }

  it("có token: gửi sendChatAction typing đúng chat trước khi gọi AI", async () => {
    const t = setupTyping([say("Ổn anh ơi")], "TOKEN");
    await t.run("hôm nay thế nào em");
    expect(t.typing).toHaveBeenCalled();
    const [url, init] = t.typing.mock.calls[0] as unknown as [string, { body: string }];
    expect(url).toContain("/botTOKEN/sendChatAction");
    expect(JSON.parse(init.body)).toEqual({ chat_id: ADMIN, action: "typing" });
    expect(t.f).toHaveBeenCalledTimes(1); // không ảnh hưởng số lần gọi Groq
    vi.unstubAllGlobals();
  });
  it("câu xử lý bằng TypeScript (không gọi AI): không typing", async () => {
    const t = setupTyping([], "TOKEN");
    await t.run("ai đang trực");
    expect(t.typing).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
  it("không có token: không typing, vẫn trả lời bình thường", async () => {
    const t = setupTyping([say("Ổn anh ơi")]);
    await t.run("hôm nay thế nào em");
    expect(t.typing).not.toHaveBeenCalled();
    expect(t.sent).toEqual(["Ổn anh ơi"]);
    vi.unstubAllGlobals();
  });
});

describe("memory isolation hardening", () => {
  it("does not expose legacy shared notes or one admin's notes to another", async () => {
    const legacy = { kind: "notes", notes: ["legacy private note"] };
    const adminANotes = { kind: "admin_notes", ownerAdminId: ADMIN, notes: ["admin A private note"] };
    const { db, store } = fakeDb({
      [LEGACY_NOTES_ROW_ID]: legacy,
      [adminNotesRowId(ADMIN)!]: adminANotes,
    });

    expect(await loadNotes(db, ADMIN)).toEqual(["admin A private note"]);
    expect(await loadNotes(db, ADMIN + 1)).toEqual([]);
    expect(await loadNotes(db)).toEqual([]);
    expect(store.get(LEGACY_NOTES_ROW_ID)).toEqual(legacy); // preserved, not migrated/deleted
  });

  it("does not put legacy notes into a non-admin group prompt", async () => {
    const secret = "legacy private instruction 8f9d";
    const t = setup([say("Dạ em chưa có thông tin đó ạ")], {
      [LEGACY_NOTES_ROW_ID]: { kind: "notes", notes: [secret] },
    });

    await t.run("@vh_messenger_bot giải thích giúp mình chuyện này", -1001234, "supergroup", 123456);

    expect(t.f).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(t.bodies[0].messages)).not.toContain(secret);
  });

  it("keeps private admin notes out of group chat and rejects group memory writes", async () => {
    const t = setup([say("Dạ em sẽ ghi nhớ riêng trong chat riêng ạ")]);

    await t.run("@vh_messenger_bot Bee nhớ: quy tắc riêng của admin", -1001234, "supergroup", ADMIN);

    expect(t.sent.at(-1)?.text).toContain("chỉ dùng trong chat riêng");
    expect(await loadNotes(t.db, ADMIN)).toEqual([]);
  });

  it("writes new notes only to the private admin owner's row", async () => {
    const t = setup([]);

    await t.run("Bee nhớ: chỉ admin A được dùng quy tắc này");

    expect(await loadNotes(t.db, ADMIN)).toEqual(["chỉ admin A được dùng quy tắc này"]);
    expect(await loadNotes(t.db, ADMIN + 1)).toEqual([]);
  });

  it("audits memory reads without logging note content", async () => {
    const secret = "do not log this private note";
    const { db } = fakeDb({
      [adminNotesRowId(ADMIN)!]: { kind: "admin_notes", ownerAdminId: ADMIN, notes: [secret] },
    });
    const audit = vi.spyOn(console, "info").mockImplementation(() => {});

    await loadNotes(db, ADMIN);

    const logged = audit.mock.calls.map(([line]) => String(line)).join("\n");
    expect(logged).toContain('"actorId":6532155675');
    expect(logged).toContain('"scope":"admin_memory"');
    expect(logged).not.toContain(secret);
    audit.mockRestore();
  });

  it("in a group, xem_nhom reads only the backend-resolved current chat", async () => {
    const current = -1001111;
    const other = -1002222;
    const groups = {
      kind: "groups",
      groups: {
        [current]: { title: "Current Group", type: "supergroup", lastSeen: NOW.toISOString() },
        [other]: { title: "Other Group", type: "supergroup", lastSeen: NOW.toISOString() },
      },
    };
    const groupLog = (chatId: number, title: string, text: string) => ({
      kind: "grouplog",
      chatId,
      title,
      items: [{ t: NOW.getTime(), from: "member", text, mid: 9 }],
    });
    const call = {
      id: "c1",
      type: "function",
      function: { name: "xem_nhom", arguments: JSON.stringify({ ten_nhom: "Other Group" }) },
    };
    const t = setup(
      [say("", [call]), say("Đây là nội dung nhóm hiện tại ạ")],
      {
        [-9104]: groups,
        [current - 3_000_000_000_000]: groupLog(current, "Current Group", "current group context"),
        [other - 3_000_000_000_000]: groupLog(other, "Other Group", "other group secret"),
      }
    );

    await t.run("@vh_messenger_bot đọc nhóm kia", current, "supergroup", ADMIN);

    const toolResult = t.bodies[1].messages.find((m: any) => m.role === "tool")?.content;
    expect(toolResult).toContain("current group context");
    expect(toolResult).not.toContain("other group secret");
  });
});

describe("Nhiều vấn đề hơn: công cụ chỉ đọc mới", () => {
  const call = (name: string, args: object) => ({
    id: "c1",
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  });

  it("AI được cấp đủ công cụ mới", async () => {
    const t = setup([say("Dạ")]);
    await t.run("hôm nay thế nào em");
    const names = t.bodies[0].tools.map((x: any) => x.function.name);
    expect(names).toEqual(expect.arrayContaining(["tra_cuu_case", "xem_ctv", "xem_cau_hinh"]));
  });

  for (const [name, args, expectText] of [
    ["tra_cuu_case", { tu_khoa: "TOAN.2026.1517" }, "Không tìm thấy case"],
    ["xem_ctv", { username: "@vh_minhlt" }, "vh_minhlt chưa có lượt"],
    ["xem_cau_hinh", {}, "Điều phối:"],
  ] as const) {
    it(`${name}: gửi kết quả backend trực tiếp kèm nguồn và thời điểm`, async () => {
      await withDataEvidence(async () => {
      const t = setup([say("", [call(name, args)]), say("Xong ạ")]);
      await t.run("cho anh hỏi chút");
      expect(t.f).toHaveBeenCalledTimes(2);
      const toolMsg = t.bodies[1].messages.find((m: any) => m.role === "tool");
      expect(toolMsg.content).toContain(expectText);
      expect(t.sent.at(-1)!.text).toContain(expectText);
      expect(t.sent.at(-1)!.text).toContain("Nguồn:");
      expect(t.sent.at(-1)!.text).toContain("Truy vấn lúc 10:00 ngày 06/11");
      expect(t.sent.at(-1)!.text).not.toBe("Xong ạ");
      });
    });
  }

  it("prompt cho phép việc chung (soạn tin, trả lời phụ huynh) thay vì từ chối", async () => {
    const t = setup([say("Anh có thể nhắn: ...")]);
    await t.run("soạn giúp anh tin xin lỗi phụ huynh vì trả lời chậm");
    expect(t.bodies[0].messages[0].content).toMatch(/phụ huynh/);
    expect(t.f).toHaveBeenCalledTimes(1);
  });
});

describe("Tin có số điện thoại / mật khẩu: không gửi lên AI", () => {
  it("admin tra SĐT: TypeScript tự tra DB, KHÔNG gọi Groq", async () => {
    const t = setup([]);
    await t.run("tra giúp anh case 0964517258");
    expect(t.f).not.toHaveBeenCalled();
    expect(t.sent[0].text).toContain("0964517258");
    expect(t.sent[0].text).toContain("Không tìm thấy case");
  });
  it("admin gửi TK/MK: không gọi Groq, nhắc nhẹ", async () => {
    const t = setup([]);
    await t.run("mk: abc123 tk: xyz");
    expect(t.f).not.toHaveBeenCalled();
    expect(t.sent.length).toBe(1);
  });
  it("người không phải admin trong nhóm: im lặng như cũ", async () => {
    const t = setup([]);
    const r = await t.run("@vh_messenger_bot số em 0964517258", -1002458492731, "supergroup", 222);
    expect(r).toBe(true);
    expect(t.f).not.toHaveBeenCalled();
    expect(t.sent.length).toBe(0);
  });
});

describe("Hiểu đúng ý: 'tag anh ý trong nhóm HTKT case 215785' (lỗi thực tế)", () => {
  const HTKT = -1002458492731;
  const KEY = `${ADMIN}:${ADMIN}`;
  // Mạch trước đó: admin vừa nhắc @vh_anhpd1.
  const ctx = {
    [HISTORY_ROW]: {
      kind: "history",
      byUser: {
        [KEY]: [
          { t: NOW.getTime() - 60_000, role: "user", content: "Anh này cơ mà @vh_anhpd1" },
          { t: NOW.getTime() - 60_000, role: "assistant", content: "Hôm nay vh_anhpd1 xử lý 15 case ạ" },
        ],
      },
    },
  };
  const caseRow = { message_id: -(149662 * 10 + 1), content: "215785 oa ạ" };
  const tagCall = {
    id: "c1",
    type: "function",
    function: {
      name: "tag_ctv",
      arguments: JSON.stringify({
        nhom: "htkt",
        usernames: ["vh_anhpd1"],
        ma_case: "215785",
        loi_nhan: "anh hỗ trợ giúp em case này nhé 😊",
      }),
    },
  };

  it("không đi luật 'nhắn nhóm' cứng; AI đọc được mạch có @vh_anhpd1", async () => {
    const t = setup([say("Anh ý là ai ạ?")], ctx, { qll_tracking: [caseRow] });
    await t.run("Em thử tag anh ý trong nhóm HTKT case 215785 đi");
    expect(t.f).toHaveBeenCalledTimes(1);
    const msgs = t.bodies[0].messages.map((m: any) => m.content).join("\n");
    expect(msgs).toContain("@vh_anhpd1");
    expect(t.sent.some((s) => s.chat === HTKT)).toBe(false); // không tự đăng tag cả ca
  });

  it("tag_ctv: chỉ tag đúng người, reply ngay dưới tin case 215785", async () => {
    const t = setup([say("", [tagCall]), say("Em tag anh vh_anhpd1 vào case đó rồi ạ")], ctx, {
      qll_tracking: [caseRow],
    });
    await t.run("Em thử tag anh ý trong nhóm HTKT case 215785 đi");
    const post = t.sent.find((s) => s.chat === HTKT)!;
    // lời nhắn do code chọn từ mẫu: câu nhờ hỗ trợ case, 1 icon mặt
    expect(post.text).toMatch(/^@vh_anhpd1 [^@?]*case này[^?]*(😊|🥺)$/);
    expect(post.replyTo).toBe(149662);
    const tool = t.bodies[1].messages.find((m: any) => m.role === "tool");
    expect(tool.content).toContain("ngay dưới tin case 215785");
    // câu báo lại admin không tag ai
    expect(t.sent.at(-1)!.text).not.toContain("@");
  });

  it("không tìm thấy case: vẫn tag đúng người, báo rõ là đăng tin riêng", async () => {
    const t = setup([say("", [tagCall]), say("Không thấy tin case nên em tag riêng ạ")], ctx);
    await t.run("tag anh ý case 215785 bên HTKT");
    const post = t.sent.find((s) => s.chat === HTKT)!;
    expect(post.replyTo).toBeUndefined();
    const tool = t.bodies[1].messages.find((m: any) => m.role === "tool");
    expect(tool.content).toContain("không tìm thấy tin case");
  });

  it("username không hợp lệ: không đăng gì, bảo AI hỏi lại", async () => {
    const bad = { ...tagCall, function: { name: "tag_ctv", arguments: JSON.stringify({ nhom: "htkt", usernames: ["anh ý"], loi_nhan: "x" }) } };
    const t = setup([say("", [bad]), say("Anh ý là ai ạ?")], ctx);
    await t.run("tag anh ý giúp em");
    expect(t.sent.some((s) => s.chat === HTKT)).toBe(false);
  });

  it("lời Bee trả lời admin không tag ai (bỏ @)", async () => {
    const t = setup([say("Dạ, anh @vh_anhpd1 hôm nay xử lý 15 case ạ")]);
    await t.run("anh này cơ mà");
    expect(t.sent[0].text).toBe("Dạ, anh vh_anhpd1 hôm nay xử lý 15 case ạ");
  });

  it("câu xem đơn giản vẫn đi TypeScript (không tốn AI)", async () => {
    const t = setup([]);
    await t.run("case tồn nhóm HTKT");
    expect(t.f).not.toHaveBeenCalled();
  });
});

import { needsAiUnderstanding } from "../lib/ai.js";

describe("needsAiUnderstanding: câu nào phải để AI hiểu theo mạch", () => {
  it.each([
    ["nhacnhom", "Em thử tag anh ý trong nhóm HTKT case 215785 đi", true],
    ["casetreo", "case đó xử lý chưa em", true],
    ["casetreo", "còn bên kia thì sao", true],
    ["checkin", "anh ấy check-in chưa", true],
    ["casetreo", "case tồn nhóm HTKT", false],
    ["checkin", "ai đang trực", false],
    ["baocao", "báo cáo ca", false],
  ] as const)("%s | %s -> %s", (intent, q, expected) => {
    expect(needsAiUnderstanding(intent as any, q)).toBe(expected);
  });
});

import { shiftMoment } from "../lib/ai.js";

describe("Hỏi ca đã qua ('ca sáng nay có những ai làm') — lỗi 'Bee đang hơi bận'", () => {
  it("shiftMoment: hỏi ca sáng lúc 15:07 -> 10:00 sáng cùng ngày (giờ VN)", () => {
    const at1507 = new Date("2026-11-06T08:07:00Z"); // 15:07 VN
    expect(shiftMoment(at1507, "sang").toISOString()).toBe("2026-11-06T03:00:00.000Z");
    expect(shiftMoment(at1507, "toi").toISOString()).toBe("2026-11-06T12:00:00.000Z");
    expect(shiftMoment(at1507, undefined)).toBe(at1507);
  });

  it("công cụ báo cáo nhận tham số ca", async () => {
    const t = setup([say("Dạ")]);
    await t.run("hôm nay thế nào em");
    const tool = t.bodies[0].tools.find((x: any) => x.function.name === "xem_bao_cao_ca");
    expect(tool.function.parameters.properties.ca.enum).toEqual(["sang", "chieu", "toi"]);
  });

  it("AI gọi công cụ liên tục: vòng cuối buộc trả lời (tool_choice none), không báo bận", async () => {
    await withDataEvidence(async () => {
    const c = (id: string, name: string, args: object = {}) => ({
      id,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    });
    const t = setup([
      say("", [c("1", "xem_bao_cao_ca", { ca: "sang" })]),
      say("", [c("2", "xem_so_lieu")]),
      say("Ca sáng có minhlt và anhpd1 làm, QLL 20, HTKT 20 ạ"),
    ]);
    const checkinQuery: any = {
      select: () => checkinQuery,
      eq: () => checkinQuery,
      gte: () => checkinQuery,
      lt: () => checkinQuery,
      order: () => checkinQuery,
      then: (resolve: (value: unknown) => unknown) => resolve({ data: [], error: null }),
    };
    t.deps.checkinSupabase = { from: () => checkinQuery };
    await t.run("Ca sáng nay có những ai làm thế em với số case 2 nhóm như thế nào");
    expect(t.f).toHaveBeenCalledTimes(3);
    expect(t.bodies[0].tool_choice).toBe("auto");
    expect(t.bodies[2].tool_choice).toBe("none");
    expect(t.sent.at(-1)!.text).toContain("BÁO CÁO CA");
    expect(t.sent.at(-1)!.text).toContain("SỐ LIỆU CASE HÔM NAY");
    expect(t.sent.at(-1)!.text).toContain("Nguồn:");
    expect(t.sent.some((s) => /bận/.test(s.text))).toBe(false);
    });
  });
});

import { classifyByRules, recordGroqCall, buildQuotaReport } from "../lib/ai.js";

describe("Hỏi Bee về credit/hạn mức", () => {
  const USAGE_ROW = -9103;

  it("nhận đúng câu hỏi hạn mức, không nhầm câu hỏi số lượt của CTV", () => {
    for (const q of ["bee còn bao nhiêu credit", "hạn mức groq sao rồi", "còn lượt ai không em", "check quota giúp anh"]) {
      expect(classifyByRules(foldVi(q))).toBe("hanmuc");
    }
    expect(classifyByRules(foldVi("minhlt bao nhiêu lượt reply"))).not.toBe("hanmuc");
  });

  it("admin hỏi credit: TypeScript trả lời, KHÔNG gọi Groq", async () => {
    const t = setup([]);
    await t.run("Bee còn bao nhiêu credit vậy em");
    expect(t.f).not.toHaveBeenCalled();
    expect(t.sent[0].text).toContain("Hạn mức hôm nay");
    expect(t.sent[0].text).toContain("Vercel, Supabase");
  });

  it("người không phải admin trong nhóm hỏi credit: vẫn trả lời bình thường", async () => {
    const t = setup([]);
    await t.run("@vh_messenger_bot còn bao nhiêu credit", -1002458492731, "supergroup", 222);
    expect(t.f).not.toHaveBeenCalled();
    expect(t.sent[0].text).toContain("Hạn mức hôm nay");
  });

  it("mỗi lần gọi Groq được ghi sổ: token + header còn lại", async () => {
    const t = setup([
      {
        status: 200,
        body: { choices: [{ message: { content: "Ổn ạ" } }], usage: { prompt_tokens: 800, completion_tokens: 40 } },
        headers: {
          "x-ratelimit-remaining-requests": "990",
          "x-ratelimit-limit-requests": "1000",
          "x-ratelimit-remaining-tokens": "7100",
          "x-ratelimit-limit-tokens": "8000",
        },
      },
    ]);
    await t.run("hôm nay thế nào em");
    const u = t.store.get(USAGE_ROW) as any;
    expect(u).toMatchObject({ calls: 1, ok: 1, errors: 0, tokIn: 800, tokOut: 40, remReq: "990", remTok: "7100" });
  });

  it("429 được đếm vào sổ", async () => {
    const t = setup([{ status: 429 }]);
    await t.run("hôm nay thế nào em");
    expect(t.store.get(USAGE_ROW)).toMatchObject({ calls: 1, ok: 0, errors: 1, rate429: 1 });
  });

  it("báo cáo hạn mức đọc đúng sổ, sang ngày mới thì reset bộ đếm", async () => {
    const { db } = fakeDb();
    await recordGroqCall(db, { status: 200, model: "m", tokIn: 1000, tokOut: 100 }, NOW);
    await recordGroqCall(db, { status: 429, model: "m" }, NOW);
    const ai = loadAiConfig({ AI_ENABLED: "true", GROQ_API_KEY: "k" })!;
    const today = await buildQuotaReport(db, ai, NOW);
    expect(today).toContain("gọi 2 lần (thành công 1, lỗi 1, bị giới hạn 429: 1)");
    expect(today).toContain("1.100/200.000");
    const tomorrow = await buildQuotaReport(db, ai, new Date(NOW.getTime() + 24 * 3600_000));
    expect(tomorrow).toContain("gọi 0 lần");
  });

  it("header 950/1000: báo ĐÃ DÙNG 50, còn 950 (không gây hiểu nhầm sắp hết)", async () => {
    const { db } = fakeDb();
    const h = (m: Record<string, string>) => ({ get: (k: string) => m[k] ?? null });
    await recordGroqCall(
      db,
      {
        status: 200,
        model: "m",
        headers: h({
          "x-ratelimit-remaining-requests": "950",
          "x-ratelimit-limit-requests": "1000",
          "x-ratelimit-remaining-tokens": "4350",
          "x-ratelimit-limit-tokens": "8000",
        }),
      },
      NOW
    );
    const r = await buildQuotaReport(db, loadAiConfig({ AI_ENABLED: "true", GROQ_API_KEY: "k" })!, NOW);
    expect(r).toContain("đã dùng 50/1.000 lượt hôm nay, còn 950 lượt");
    expect(r).toContain("tự hồi lại sau mỗi phút");
  });
});

import { observeGroup, listGroups, readGroup, resetGroupCacheForTest } from "../lib/ai.js";
import { beforeEach } from "vitest";

describe("Bee tự nhận diện các nhóm được add vào", () => {
  beforeEach(() => resetGroupCacheForTest());
  const XEPLOP = -1009999999999;
  const msg = (chatId: number, title: string, text: string, mid: number, extra: object = {}) =>
    ({ message_id: mid, chat: { id: chatId, type: "supergroup", title }, from: { id: 5, username: "gv_a" }, text, ...extra }) as any;

  it("ghi nhóm mới vào sổ + lưu tin gần đây; tin nhạy cảm bị ẩn", async () => {
    const { db, store } = fakeDb();
    await observeGroup(db, msg(XEPLOP, "VH - Xếp lớp", "Cần xếp lớp cho HS 203745", 10), NOW);
    await observeGroup(db, msg(XEPLOP, "VH - Xếp lớp", "TK: abc MK: 123", 11), NOW);
    const reg = store.get(-9104) as any;
    expect(reg.groups[String(XEPLOP)].title).toBe("VH - Xếp lớp");
    const log = store.get(XEPLOP - 3_000_000_000_000) as any;
    expect(log.items.map((x: any) => x.text)).toEqual([
      "Cần xếp lớp cho HS 203745",
      "[tin có tài khoản/mật khẩu/số dài, đã ẩn]",
    ]);
  });

  it("nhóm QLL/HTKT: chỉ ghi sổ, KHÔNG lưu nội dung tin", async () => {
    const { db, store } = fakeDb();
    await observeGroup(db, msg(-1002458492731, "HTKT", "215785 oa ạ", 1), NOW);
    expect((store.get(-9104) as any).groups["-1002458492731"]).toBeDefined();
    expect(store.has(-1002458492731 - 3_000_000_000_000)).toBe(false);
  });

  it("xem_nhom: tìm theo tên gần đúng không dấu, đánh dấu tin đã có người trả lời", async () => {
    const { db } = fakeDb();
    await observeGroup(db, msg(XEPLOP, "VH - Xếp lớp", "Ai xếp lớp giúp HS 203745 với", 10), NOW);
    await observeGroup(db, msg(XEPLOP, "VH - Xếp lớp", "Để mình xếp", 11, { reply_to_message: { message_id: 10 } }), NOW);
    const r = await readGroup(db, "xep lop", NOW.getTime());
    expect(r).toContain('Nhóm "VH - Xếp lớp" — 2 tin');
    expect(r).toContain("Ai xếp lớp giúp HS 203745 với (đã có người trả lời)");
    expect(await readGroup(db, "kế toán", NOW.getTime())).toContain("Không thấy nhóm nào");
  });

  it("tin quá 24h không còn hiện", async () => {
    const { db } = fakeDb();
    await observeGroup(db, msg(XEPLOP, "VH - Xếp lớp", "tin cũ", 1), new Date(NOW.getTime() - 25 * 3600_000));
    expect(await readGroup(db, "Xếp lớp", NOW.getTime())).toContain("chưa có tin nào trong 24 giờ");
  });

  it("xem_cac_nhom: liệt kê các nhóm, phân biệt nhóm theo dõi case", async () => {
    const { db } = fakeDb();
    await observeGroup(db, msg(XEPLOP, "VH - Xếp lớp", "hi", 1), NOW);
    await observeGroup(db, msg(-1002273179613, "QLL Support", "hi", 2), NOW);
    const r = await listGroups(db, undefined, NOW.getTime());
    expect(r).toContain("Bee đang biết 2 nhóm");
    expect(r).toContain("VH - Xếp lớp (chỉ đọc tin gần đây)");
    expect(r).toContain("QLL Support (theo dõi case)");
  });

  it("tag Bee trong nhóm lạ (admin): Bee nhận và trả lời ngay trong nhóm", async () => {
    const t = setup([say("Em đây anh ơi")]);
    const r = await t.run("@vh_messenger_bot em có thấy nhóm này không", XEPLOP, "supergroup", ADMIN);
    expect(r).toBe(true);
    expect(t.f).toHaveBeenCalledTimes(1);
    expect(t.sent[0].chat).toBe(XEPLOP);
  });

  it("tag Bee trong caption ảnh: vẫn nhận", async () => {
    const t = setup([say("Dạ em xem ảnh rồi")]);
    const { maybeHandleAi: run } = await import("../lib/ai.js");
    void run;
    await t.run("@vh_messenger_bot xem giúp", XEPLOP, "supergroup", ADMIN);
    expect(t.f).toHaveBeenCalledTimes(1);
  });

  it("hỏi riêng 'nhóm Xếp lớp' -> AI có công cụ xem_nhom, đọc đúng tin nhóm", async () => {
    const call = { id: "c1", type: "function", function: { name: "xem_nhom", arguments: '{"ten_nhom":"Xếp lớp"}' } };
    const t = setup([say("", [call]), say("Nhóm Xếp lớp có 1 tin hỏi xếp lớp HS 203745 ạ")], {
      [-9104]: { kind: "groups", groups: { [String(XEPLOP)]: { title: "VH - Xếp lớp", type: "supergroup", lastSeen: NOW.toISOString() } } },
      [XEPLOP - 3_000_000_000_000]: {
        kind: "grouplog",
        items: [{ t: NOW.getTime() - 60_000, from: "gv_a", text: "Cần xếp lớp HS 203745", mid: 1 }],
      },
    });
    await t.run("Em có check được nhóm Xếp lớp không?");
    const tool = t.bodies[1].messages.find((m: any) => m.role === "tool");
    expect(tool.content).toContain("Cần xếp lớp HS 203745");
    expect(t.sent.at(-1)!.text).toContain("Xếp lớp");
  });
});

import { claimsSent } from "../lib/ai.js";

describe("phase approval gate", () => {
  const reminderCall = {
    id: "reminder-draft-1",
    type: "function",
    function: { name: "nhan_nhom", arguments: JSON.stringify({ nhom: "htkt", cau_nhac: "Anh chị xử lý giúp em nhé" }) },
  };

  it("previews the exact group reminder and sends only that snapshot after approval", async () => {
    vi.stubEnv("AI_APPROVAL_GATE_ENABLED", "true");
    vi.stubEnv("AI_TASK_STATE_ENABLED", "true");
    vi.stubEnv("AI_PLANNER_SHADOW", "false");
    try {
      const rows = [{ message_id: -101, handled: false, content: "Case HS123 cần hỗ trợ ClassIn", created_at: NOW.toISOString() }];
      const t = setup([say("", [reminderCall])], {}, { qll_tracking: rows });
      await t.run("nhắn nhóm HTKT tag CTV trực và case tồn");

      expect(t.sent).toHaveLength(1);
      expect(t.sent[0].chat).toBe(ADMIN);
      expect(t.sent[0].text).toContain("Case HS123 cần hỗ trợ ClassIn");
      expect(t.sent.some((item) => item.chat === -1002458492731)).toBe(false);

      await t.run("gửi");

      const groupMessage = t.sent.find((item) => item.chat === -1002458492731);
      expect(groupMessage?.text).toContain("Case HS123 cần hỗ trợ ClassIn");
      expect(groupMessage?.text).toContain("Anh chị xử lý giúp em nhé");
      const task = [...t.store.values()].find((value: any) => value?.kind === "agent_task") as any;
      expect(task.status).toBe("COMPLETED");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses approval when reminder data changed after preview", async () => {
    vi.stubEnv("AI_APPROVAL_GATE_ENABLED", "true");
    vi.stubEnv("AI_TASK_STATE_ENABLED", "true");
    vi.stubEnv("AI_PLANNER_SHADOW", "false");
    try {
      const rows = [{ message_id: -101, handled: false, content: "Case HS123 cần hỗ trợ ClassIn", created_at: NOW.toISOString() }];
      const t = setup([say("", [reminderCall])], {}, { qll_tracking: rows });
      await t.run("nhắn nhóm HTKT tag CTV trực và case tồn");
      rows[0].content = "Case HS999 đã đổi sau khi preview";

      await t.run("gửi");

      expect(t.sent.some((item) => item.chat === -1002458492731)).toBe(false);
      expect(t.sent.at(-1)?.text).toContain("đã thay đổi từ lúc xem trước");
      const task = [...t.store.values()].find((value: any) => value?.kind === "agent_task") as any;
      expect(task.status).toBe("UNKNOWN_RESULT");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  const tagCall = {
    id: "tag-draft-1",
    type: "function",
    function: { name: "tag_ctv", arguments: JSON.stringify({ nhom: "htkt", usernames: ["vh_test"] }) },
  };

  it("previews group tags, rejects approval from another chat, then validates and verifies the owner's approval", async () => {
    vi.stubEnv("AI_APPROVAL_GATE_ENABLED", "true");
    vi.stubEnv("AI_TASK_STATE_ENABLED", "true");
    vi.stubEnv("AI_PLANNER_SHADOW", "false");
    try {
      const t = setup([say("", [tagCall])]);
      await t.run("tag CTV vh_test trong HTKT");

      expect(t.sent).toHaveLength(1);
      expect(t.sent[0].chat).toBe(ADMIN);
      expect(t.sent[0].text).toContain("Em định tag vh_test trong nhóm HTKT");
      expect(t.sent.some((item) => item.chat === -1002458492731)).toBe(false);
      const task = [...t.store.values()].find((value: any) => value?.kind === "agent_task") as any;
      expect(task.status).toBe("AWAITING_APPROVAL");
      expect(task.ownerAdminId).toBe(ADMIN);

      const otherChatApproval = await handlePendingPost(
        t.deps,
        { message_id: 2, chat: { id: ADMIN + 1, type: "private" }, from: { id: ADMIN }, text: "gửi" } as any,
        true,
        foldVi("gửi"),
        NOW,
        "anh",
        async () => "executed"
      );
      expect(otherChatApproval).toBe(false);
      expect(task.status).toBe("AWAITING_APPROVAL");

      await t.run("gửi");
      expect(t.sent.some((item) => item.chat === -1002458492731 && item.text.startsWith("@vh_test "))).toBe(true);
      const completedTask = [...t.store.values()].find((value: any) => value?.taskId === task.taskId) as any;
      expect(completedTask.status).toBe("COMPLETED");
      expect(t.sent.at(-1)?.text).toContain("Đã tag vh_test");
      const sentCount = t.sent.filter((item) => item.chat === -1002458492731).length;
      const duplicate = await handlePendingPost(
        t.deps,
        { message_id: 3, chat: { id: ADMIN, type: "private" }, from: { id: ADMIN }, text: "gửi" } as any,
        true,
        foldVi("gửi"),
        NOW,
        "anh",
        async () => "executed twice"
      );
      expect(duplicate).toBe(false);
      expect(t.sent.filter((item) => item.chat === -1002458492731)).toHaveLength(sentCount);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("blocks group-context tag requests when the approval gate is enabled", async () => {
    vi.stubEnv("AI_APPROVAL_GATE_ENABLED", "true");
    vi.stubEnv("AI_TASK_STATE_ENABLED", "true");
    vi.stubEnv("AI_PLANNER_SHADOW", "false");
    try {
      const currentGroup = -1002493556435;
      const t = setup([say("", [tagCall]), say("Em chưa thực hiện tag nào; nhắn riêng để xem trước và duyệt nhé.")]);
      await t.run("@vh_messenger_bot tag CTV vh_test trong HTKT", currentGroup, "supergroup", ADMIN);
      expect(t.sent.some((item) => item.chat === -1002458492731)).toBe(false);
      expect(t.sent.some((item) => item.chat === -1002273179613)).toBe(false);
      expect(t.sent.some((item) => item.chat === currentGroup)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects a draft whose payload changed after preview", async () => {
    vi.stubEnv("AI_APPROVAL_GATE_ENABLED", "true");
    vi.stubEnv("AI_TASK_STATE_ENABLED", "true");
    vi.stubEnv("AI_PLANNER_SHADOW", "false");
    try {
      const t = setup([say("", [tagCall])]);
      await t.run("tag CTV vh_test trong HTKT");
      const pending = (t.store.get(-9106) as any).byKey[`${ADMIN}:${ADMIN}`];
      pending.args.usernames = ["vh_other"];

      await t.run("gửi");

      expect(t.sent.some((item) => item.chat === -1002458492731)).toBe(false);
      const task = [...t.store.values()].find((value: any) => value?.kind === "agent_task") as any;
      expect(task.status).toBe("CANCELLED");
      expect(t.sent.at(-1)?.text).toContain("đã thay đổi sau khi xem trước");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("records an unknown result and never retries a group action after Telegram failure", async () => {
    vi.stubEnv("AI_APPROVAL_GATE_ENABLED", "true");
    vi.stubEnv("AI_TASK_STATE_ENABLED", "true");
    vi.stubEnv("AI_PLANNER_SHADOW", "false");
    try {
      const t = setup([say("", [tagCall])]);
      let groupAttempts = 0;
      t.deps.telegram.sendMessage = vi.fn(async (chat: number) => {
        if (chat === -1002458492731) {
          groupAttempts++;
          throw new Error("telegram unavailable");
        }
        return { ok: true };
      });
      await t.run("tag CTV vh_test trong HTKT");
      await t.run("gửi");

      const task = [...t.store.values()].find((value: any) => value?.kind === "agent_task") as any;
      expect(groupAttempts).toBe(1);
      expect(task.status).toBe("UNKNOWN_RESULT");
      expect(t.sent.some((item) => item.chat === -1002458492731)).toBe(false);
      const duplicate = await handlePendingPost(
        t.deps,
        { message_id: 3, chat: { id: ADMIN, type: "private" }, from: { id: ADMIN }, text: "gửi" } as any,
        true,
        foldVi("gửi"),
        NOW,
        "anh",
        async () => "must not execute"
      );
      expect(duplicate).toBe(false);
      expect(groupAttempts).toBe(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("routes the direct schedule intent through preview and approval before writing the handoff", async () => {
    vi.stubEnv("AI_APPROVAL_GATE_ENABLED", "true");
    vi.stubEnv("AI_TASK_STATE_ENABLED", "true");
    vi.stubEnv("AI_PLANNER_SHADOW", "false");
    try {
      const scheduleCall = {
        id: "handoff-1", type: "function",
        function: { name: "hen_tag_ca_chieu", arguments: JSON.stringify({ nhom: "htkt" }) },
      };
      const t = setup([say("", [scheduleCall])]);
      await t.run("chiều tag CTV ca chiều xử lý nhé");
      expect(t.f).toHaveBeenCalledTimes(1);
      expect(t.sent.at(-1)?.text).toContain("Em định đặt lịch sau 13h30");
      expect(t.store.has(-202611065)).toBe(false);
      expect([...t.store.values()].some((value: any) => value?.kind === "agent_task" && value.status === "AWAITING_APPROVAL")).toBe(true);

      await t.run("gửi");
      expect(t.store.has(-202611065)).toBe(true);
      expect([...t.store.values()].some((value: any) => value?.kind === "agent_task" && value.status === "COMPLETED")).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("Gửi tin vào nhóm theo tên + chặn báo 'đã gửi' sai (lỗi thực tế)", () => {
  beforeEach(() => resetGroupCacheForTest());
  const XEPLOP = -1002493556435;
  const seed = {
    [-9104]: {
      kind: "groups",
      groups: { [String(XEPLOP)]: { title: "[BU VUIHOC VH] Hỗ Trợ Xếp Lớp", type: "supergroup", lastSeen: NOW.toISOString() } },
    },
    [XEPLOP - 3_000_000_000_000]: {
      kind: "grouplog",
      items: [{ t: NOW.getTime() - 60_000, from: "Quốc Huy", uid: ADMIN, text: "@vh_messenger_bot test", mid: 77 }],
    },
  };
  const send = (args: object) => ({
    id: "c1",
    type: "function",
    function: { name: "gui_tin_nhom", arguments: JSON.stringify(args) },
  });

  it("AI nói 'đã gửi' mà KHÔNG gọi công cụ -> chặn, nói thật là chưa gửi", async () => {
    const t = setup([say('Dạ, đã gửi tin "test nhé" vào các nhóm rồi ạ.')], seed);
    await t.run("Ờ em rep lại là test nhé");
    expect(t.sent.some((s) => s.chat === XEPLOP)).toBe(false);
    expect(t.sent.at(-1)!.text).toContain("chưa gửi được tin nào thật");
  });

  it("gui_tin_nhom: chỉ tạo NHÁP cho admin; admin nhắn 'gửi' mới đăng, reply đúng tin", async () => {
    const t = setup([say("", [send({ ten_nhom: "Xếp lớp", noi_dung: "test nhé", tra_loi_cho: "admin" })])], seed);
    await t.run("Ờ em rep lại là test nhé");
    expect(t.f).toHaveBeenCalledTimes(1); // dừng ngay sau khi tạo nháp, không tốn thêm lượt
    expect(t.sent.some((s) => s.chat === XEPLOP)).toBe(false); // CHƯA đăng
    expect(t.sent.at(-1)!.text).toContain('Em định gửi vào nhóm "[BU VUIHOC VH] Hỗ Trợ Xếp Lớp"');
    expect(t.sent.at(-1)!.text).toContain("test nhé");
    await t.run("gửi");
    expect(t.f).toHaveBeenCalledTimes(1); // xác nhận bằng TypeScript, không gọi AI
    const post = t.sent.find((s) => s.chat === XEPLOP)!;
    expect(post.text).toBe("test nhé");
    expect(post.replyTo).toBe(77);
    expect(t.sent.at(-1)!.text).toContain("Đã gửi vào nhóm");
  });

  it("bản nháp: admin nhắn 'hủy' -> không đăng gì", async () => {
    const t = setup([say("", [send({ ten_nhom: "Xếp lớp", noi_dung: "test nhé" })])], seed);
    await t.run("gửi nhóm xếp lớp chữ test nhé");
    await t.run("hủy");
    expect(t.sent.some((s) => s.chat === XEPLOP)).toBe(false);
    expect(t.sent.at(-1)!.text).toContain("bỏ bản nháp");
    await t.run("gửi"); // nháp đã hủy -> 'gửi' không còn tác dụng đăng
    expect(t.sent.some((s) => s.chat === XEPLOP)).toBe(false);
  });

  it("lỗi thực tế: AI nhét câu hỏi cho admin vào tin gửi nhóm -> KHÔNG tạo nháp, không đăng", async () => {
    const bad = send({ ten_nhom: "Xếp lớp", noi_dung: "215965 mới vào HTKT, chưa xử lý. Bạn muốn em tag CTV nào?" });
    const t = setup([say("", [bad]), say("Anh muốn em tag ai ạ?")], seed);
    await t.run("tag bạn ấy đi");
    expect(t.sent.some((s) => s.chat === XEPLOP)).toBe(false);
    const tool = t.bodies[1].messages.find((m: any) => m.role === "tool");
    expect(tool.content).toContain("KHÔNG tạo nháp");
  });

  it("tên nhóm không có trong sổ: không gửi, báo các nhóm đã biết", async () => {
    const t = setup([say("", [send({ ten_nhom: "Kế toán", noi_dung: "hi" })]), say("Em không thấy nhóm Kế toán ạ")], seed);
    await t.run("gửi nhóm kế toán chữ hi");
    expect(t.sent.some((s) => s.chat < -1000000000000 && s.chat !== ADMIN)).toBe(false);
    const tool = t.bodies[1].messages.find((m: any) => m.role === "tool");
    expect(tool.content).toContain("Chưa gửi");
    expect(tool.content).toContain("Hỗ Trợ Xếp Lớp");
  });

  it("claimsSent nhận đúng câu khẳng định đã gửi", () => {
    expect(claimsSent('Dạ, đã gửi tin "test nhé" vào các nhóm rồi ạ.')).toBe(true);
    expect(claimsSent("tin test nhé mình đã gửi vào nhóm Xếp lớp ạ")).toBe(true);
    expect(claimsSent("Em chưa gửi được ạ")).toBe(false);
    expect(claimsSent("Hôm nay QLL còn 1 case ạ")).toBe(false);
  });
});

import { hasLeaveIntent, isLeaveFormMessage, applyLeaveForward, COMMUNITY_CHAT_ID, redactForAi } from "../lib/ai.js";
import { afterEach } from "vitest";

describe("Form xin nghỉ QLL -> tự chuyển nhóm Cộng đồng", () => {
  const QLL = -1002273179613;
  const FORM = [
    "Nguyễn Minh Tuấn",
    "Code: 4756684",
    "Mã học sinh: 210150 xin nghỉ TOAN.2026.1836 | TOÁN 8 | LỚP 1-1 | NỀN TẢNG 2 Đang học | Ngày vào lớp: 11/10/2026",
    "GV dạy: M562 - Mai Thị Ánh Ly",
    "20:30 - 21:30 (T3) 20:30 - 21:30 (CN)",
    "Đã học: 16/24 (buổi)",
  ].join("\n");
  const FORM_TAIL = FORM.replace(" xin nghỉ ", "  ") + "\n#VH hs xin nghỉ buổi hôm nay ạ";
  afterEach(() => vi.unstubAllGlobals());

  it("đủ mẫu + xin nghỉ (ở dòng Mã HS hoặc cuối tin) -> nhận", () => {
    expect(isLeaveFormMessage(FORM)).toMatchObject({ hs: "210150", cls: "TOAN.2026.1836", name: "Nguyễn Minh Tuấn" });
    expect(isLeaveFormMessage(FORM_TAIL)).not.toBeNull();
    expect(hasLeaveIntent("#vh hs xin nghri ạ")).toBe(true);
    expect(hasLeaveIntent("#vh hs xin nghit ạ")).toBe(true);
  });

  it("đủ K1-K6 là chuyển, MỌI loại yêu cầu: xin muộn / out sớm / phản ánh / làm bù", () => {
    for (const tail of ["#VH xin muộn", "#VH xin out lớp sớm", "#VH PH phản ánh gv nói nhỏ quá", "#VH xin phép làm bù BTVN"]) {
      const t = FORM.replace(" xin nghỉ ", "  ") + "\n" + tail;
      expect(isLeaveFormMessage(t)).not.toBeNull();
    }
  });

  it("tin test thực tế: Mã HS 1 dòng, mã lớp + Ngày vào lớp xuống dòng -> nhận", () => {
    const real = [
      "Dương Quỳnh Anh",
      "Code: 9820814",
      "Mã học sinh: 205783",
      "TOAN.2026.1135 | TOÁN 6 | LỚP 1:10 | NỀN TẢNG 2 Đang học",
      "| Ngày vào lớp: 30/07/2026",
      "GV dạy: T374 - Nguyễn Thị Trà Giang",
      "test",
    ].join("\n");
    expect(isLeaveFormMessage(real)).toMatchObject({ hs: "205783", cls: "TOAN.2026.1135" });
    expect(isLeaveFormMessage(real.replace("\n| Ngày vào lớp", " | Ngày vào lớp"))).not.toBeNull();
  });

  it("thiếu khung giờ học vẫn chuyển (không bắt buộc)", () => {
    expect(isLeaveFormMessage(FORM.replace("20:30 - 21:30 (T3) 20:30 - 21:30 (CN)\n", ""))).not.toBeNull();
  });

  it.each([
    ["thiếu tên dòng đầu", FORM.split("\n").slice(1).join("\n")],
    ["thiếu Code", FORM.replace("Code: 4756684\n", "")],
    ["thiếu mã lớp", FORM.replace("TOAN.2026.1836", "TOAN")],
    ["thiếu LỚP", FORM.replace("| LỚP 1-1 ", "")],
    ["thiếu Ngày vào lớp", FORM.replace("| Ngày vào lớp: 11/10/2026", "")],
    ["thiếu GV dạy", FORM.replace("GV dạy: M562 - Mai Thị Ánh Ly\n", "")],
    ["chỉ là câu nói", "Đào Nguyễn Linh Đan\nCode: 11702182\nMã học sinh: 210612\nlớp 1:1 qll có lên phiếu nghỉ tối nay"],
  ])("%s -> KHÔNG nhận", (_n, t) => {
    expect(isLeaveFormMessage(t)).toBeNull();
  });

  function run(text: string, chatId = QLL, store?: Map<number, unknown>, fwOk = true) {
    const db = fakeDb(store ? Object.fromEntries(store) : {});
    const fwCalls: any[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: any) => {
      fwCalls.push({ url, body: JSON.parse(init.body) });
      return { json: async () => (fwOk ? { ok: true } : { ok: false, description: "forbidden" }), status: 200 };
    }));
    const sent: any[] = [];
    const deps: any = { telegram: { sendMessage: async (c: number, t: string) => (sent.push({ c, t }), { ok: true }) }, supabase: db.db };
    const ai = { ...loadAiConfig({ AI_ENABLED: "true", GROQ_API_KEY: "k" })!, botToken: "T" };
    const message: any = { message_id: 555, chat: { id: chatId, type: "supergroup" }, from: { id: 9 }, text };
    return { go: () => applyLeaveForward(deps, ai, message), fwCalls, sent, store: db.store };
  }

  it("chuyển xong -> thả ❤️ vào đúng tin gốc ở QLL", async () => {
    const r = run(FORM);
    await r.go();
    const react = r.fwCalls.find((c) => c.url.includes("/setMessageReaction"));
    expect(react.body).toEqual({ chat_id: QLL, message_id: 555, reaction: [{ type: "emoji", emoji: "❤️" }] });
  });

  it("forward lỗi + bản sao cũng lỗi -> KHÔNG thả react", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (calls.push(url), { json: async () => ({ ok: false }), status: 403 })));
    const deps: any = { telegram: { sendMessage: async () => ({ ok: false }) }, supabase: fakeDb().db };
    const ai = { ...loadAiConfig({ AI_ENABLED: "true", GROQ_API_KEY: "k" })!, botToken: "T" };
    await applyLeaveForward(deps, ai, { message_id: 9, chat: { id: QLL, type: "supergroup" }, from: { id: 9 }, text: FORM } as any);
    expect(calls.some((u) => u.includes("/setMessageReaction"))).toBe(false);
  });

  it("form ở QLL -> forwardMessage đúng nhóm Cộng đồng, 1 lần", async () => {
    const r = run(FORM);
    await r.go();
    r.fwCalls.splice(0, r.fwCalls.length, ...r.fwCalls.filter((c) => !c.url.includes("/setMessageReaction")));
    expect(r.fwCalls).toHaveLength(1);
    expect(r.fwCalls[0].url).toContain("/forwardMessage");
    expect(r.fwCalls[0].body).toEqual({ chat_id: COMMUNITY_CHAT_ID, from_chat_id: QLL, message_id: 555 });
    // webhook gửi lặp cùng tin -> không chuyển, không react lại
    const again = run(FORM, QLL, r.store);
    await again.go();
    expect(again.fwCalls).toHaveLength(0);
  });

  it("form ở nhóm KHÁC QLL -> không chuyển", async () => {
    const r = run(FORM, -1002458492731);
    await r.go();
    expect(r.fwCalls).toHaveLength(0);
  });

  it("tin xin muộn đủ mẫu ở QLL -> CÓ chuyển", async () => {
    const r = run(FORM.replace(" xin nghỉ ", "  ") + "\n#VH xin muộn");
    await r.go();
    expect(r.fwCalls.filter((c) => c.url.includes("/forwardMessage"))).toHaveLength(1);
  });

  it("cùng HS, tin khác (xin muộn rồi xin nghỉ) -> chuyển cả hai", async () => {
    const a = run(FORM);
    await a.go();
    const db = fakeDb(Object.fromEntries(a.store));
    const fw: any[] = [];
    vi.stubGlobal("fetch", vi.fn(async (u: string, init: any) => {
      if (u.includes("/forwardMessage")) fw.push(JSON.parse(init.body));
      return { json: async () => ({ ok: true }) };
    }));
    const deps: any = { telegram: { sendMessage: async () => ({ ok: true }) }, supabase: db.db };
    const ai = { ...loadAiConfig({ AI_ENABLED: "true", GROQ_API_KEY: "k" })!, botToken: "T" };
    await applyLeaveForward(deps, ai, { message_id: 556, chat: { id: QLL, type: "supergroup" }, from: { id: 9 }, text: FORM } as any);
    expect(fw).toHaveLength(1);
    expect(fw[0].message_id).toBe(556);
  });

  it("forward bị chặn -> gửi bản sao kèm link tin gốc", async () => {
    const r = run(FORM, QLL, undefined, false);
    await r.go();
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0].c).toBe(COMMUNITY_CHAT_ID);
    expect(r.sent[0].t).toContain("https://t.me/c/2273179613/555");
  });

  it("che dữ liệu nhạy cảm cho AI nhưng GIỮ mã lớp", () => {
    const r = redactForAi("SĐT 0964 517 258, mk: abc123, lớp TOAN.2026.1836, Code: 4756684");
    expect(r).toContain("[số đã ẩn]");
    expect(r).toContain("mk: [đã ẩn]");
    expect(r).toContain("TOAN.2026.1836");
    expect(r).toContain("4756684");
    expect(r).not.toContain("0964");
  });

  it("admin dán form + nhờ việc: không bị đẩy vào luồng tra số, AI được đọc (đã che số)", async () => {
    const t = setup([say("Dạ em hiểu rồi ạ")]);
    await t.run(FORM + "\n\nCác tin dạng form như thế này em fw vào nhóm Cộng đồng được không");
    expect(t.f).toHaveBeenCalledTimes(1);
    expect(t.sent[0].text).not.toContain("Em tra theo");
  });
});

import { parseDurationMs, estimateTokens, tpmWaitMs } from "../lib/ai.js";

describe("Báo bận do hạn mức token/phút (lỗi thực tế: 5 lần 429)", () => {
  it("parseDurationMs đọc đúng header reset của Groq", () => {
    expect(parseDurationMs("7.66s")).toBe(7660);
    expect(parseDurationMs("1m2.5s")).toBe(62500);
    expect(parseDurationMs("450ms")).toBe(450);
    expect(parseDurationMs("")).toBe(0);
  });

  it("request đã gọn hơn: system + tools dưới ~5.000 ký tự (trước ~8.100)", async () => {
    const t = setup([say("ok")]);
    await t.run("hôm nay sao rồi em");
    const b = t.bodies[0];
    const size = b.messages[0].content.length + JSON.stringify(b.tools).length;
    expect(size).toBeLessThan(5000);
    expect(b.tools.length).toBe(16); // không bỏ công cụ nào
  });

  it("biết trước thiếu token/phút và không kịp chờ -> KHÔNG gọi Groq, báo rõ số giây", async () => {
    const t = setup([]);
    setTpmStateForTest({ rem: 300, resetAt: Date.now() + 40_000 });
    await t.run("hôm nay tình hình thế nào em");
    expect(t.f).not.toHaveBeenCalled();
    expect(t.sent[0].text).toMatch(/giới hạn miễn phí của Groq theo phút.*đợi khoảng \d+ giây/);
  });

  it("thiếu token nhưng chỉ cần chờ ~1s -> chờ rồi gọi bình thường", async () => {
    const t = setup([say("Ổn anh ơi")]);
    setTpmStateForTest({ rem: 300, resetAt: Date.now() + 800 });
    await t.run("hôm nay tình hình thế nào em");
    expect(t.f).toHaveBeenCalledTimes(1);
    expect(t.sent[0].text).toBe("Ổn anh ơi");
  });

  it("429 với reset ngắn (1s) -> chờ rồi thử lại 1 lần, trả lời được", async () => {
    const t = setup([{ status: 429, headers: { "x-ratelimit-reset-tokens": "1s" } }, say("Có ngay anh")]);
    await t.run("hôm nay tình hình thế nào em");
    expect(t.f).toHaveBeenCalledTimes(2);
    expect(t.sent[0].text).toBe("Có ngay anh");
  });

  it("429 cần đợi lâu (30s) -> không thử lại, báo đợi ~30 giây", async () => {
    const t = setup([{ status: 429, headers: { "retry-after": "30" } }]);
    await t.run("hôm nay tình hình thế nào em");
    expect(t.f).toHaveBeenCalledTimes(1);
    expect(t.sent[0].text).toContain("đợi khoảng 30 giây");
  });

  it("header lần trước được ghi nhớ để canh lượt sau", async () => {
    const t = setup([
      {
        status: 200,
        body: { choices: [{ message: { content: "ok" } }] },
        headers: { "x-ratelimit-remaining-tokens": "100", "x-ratelimit-reset-tokens": "50s" },
      },
    ]);
    await t.run("hôm nay tình hình thế nào em");
    expect(tpmWaitMs(estimateTokens("x".repeat(3000), 300), Date.now())).toBeGreaterThan(40_000);
  });

  it("'em ơi' giữa cuộc trò chuyện: trả mẫu, KHÔNG tốn lượt AI", async () => {
    const t = setup([], {
      [HISTORY_ROW]: {
        kind: "history",
        byUser: { [`${ADMIN}:${ADMIN}`]: [{ t: NOW.getTime() - 60_000, role: "user", content: "x" }] },
      },
    });
    await t.run("em ơi");
    expect(t.f).not.toHaveBeenCalled();
    expect(t.sent).toHaveLength(1);
  });
});

import { parse429, pickModel, fmtWait, resetModelBlocksForTest } from "../lib/ai.js";

describe("Hết hạn mức NGÀY của Groq (lỗi thực tế: token/phút còn 8000 vẫn 429)", () => {
  beforeEach(() => resetModelBlocksForTest());
  const TPD =
    "Rate limit reached for model `openai/gpt-oss-120b` in organization `org_x` service tier `on_demand` on tokens per day (TPD): Limit 200000, Used 199500, Requested 2100. Please try again in 12m3.5s.";
  const TPM = "Rate limit reached ... on tokens per minute (TPM): Limit 8000, Used 7000, Requested 2000. Please try again in 7.5s.";

  it("parse429 phân biệt ngày / phút và đọc đúng thời gian chờ", () => {
    expect(parse429(TPD)).toEqual({ daily: true, waitMs: 723500 });
    expect(parse429(TPM)).toEqual({ daily: false, waitMs: 7500 });
    expect(parse429("")).toEqual({ daily: false, waitMs: 0 });
  });

  it("fmtWait nói đúng thời gian, không cắt trần 60 giây", () => {
    expect(fmtWait(45)).toBe("45 giây");
    expect(fmtWait(723.5)).toBe("13 phút");
    expect(fmtWait(7500)).toBe("2 giờ 5 phút");
  });

  it("120b hết hạn mức ngày -> tự chuyển sang 20b và trả lời được", async () => {
    const t = setup([{ status: 429, body: TPD }, say("Dạ QLL chưa có case mới ạ")]);
    await t.run("có case nào mới trong nhóm qll không em");
    expect(t.bodies.map((b) => b.model)).toEqual(["openai/gpt-oss-120b", "openai/gpt-oss-20b"]);
    expect(t.sent.at(-1)!.text).toBe("Dạ QLL chưa có case mới ạ");
  });

  it("lượt sau: không gọi lại 120b đang bị chặn, dùng thẳng 20b", async () => {
    const a = setup([{ status: 429, body: TPD }, say("ok")]);
    await a.run("hôm nay thế nào em");
    const b = setup([say("Vẫn ổn ạ")]);
    await b.run("còn gì nữa không em");
    expect(b.bodies.map((x) => x.model)).toEqual(["openai/gpt-oss-20b"]);
  });

  it("cả 2 model hết hạn mức ngày -> báo đúng số phút, các lệnh khác vẫn dùng được", async () => {
    const t = setup([
      { status: 429, body: TPD },
      { status: 429, body: TPD.replace("gpt-oss-120b", "gpt-oss-20b").replace("12m3.5s", "40m") },
    ]);
    await t.run("có case nào mới không em");
    expect(t.f).toHaveBeenCalledTimes(2);
    expect(t.sent.at(-1)!.text).toMatch(/hết hạn mức miễn phí theo ngày.*13 phút/);
    // lượt sau: không gọi Groq nữa
    const u = setup([]);
    await u.run("hôm nay thế nào em");
    expect(u.f).not.toHaveBeenCalled();
    expect(u.sent.at(-1)!.text).toContain("hết hạn mức miễn phí theo ngày");
    // câu xem đơn giản vẫn chạy bằng TypeScript
    const v = setup([]);
    await v.run("case tồn nhóm HTKT");
    expect(v.sent).toHaveLength(1);
    expect(v.sent[0].text).not.toContain("hạn mức");
  });

  it("429 theo phút vẫn xử lý như cũ (không chặn model)", async () => {
    const t = setup([{ status: 429, body: TPM, headers: { "retry-after": "30" } }]);
    await t.run("hôm nay thế nào em");
    const ai = loadAiConfig({ AI_ENABLED: "true", GROQ_API_KEY: "k" })!;
    expect(pickModel(ai, Date.now())).toBe("openai/gpt-oss-120b");
    expect(t.sent[0].text).toContain("theo phút");
  });
});

import { tagLine, looksLikeQuestionToAdmin } from "../lib/ai.js";

describe("Lời nhắn khi admin bảo tag: code chọn mẫu nhờ hỗ trợ", () => {
  it("có tin case: câu nhờ hỗ trợ case này, đúng danh xưng, 1 icon", () => {
    for (let i = 0; i < 4; i++) {
      const s = tagLine("chị", "215965", true, () => i / 4);
      expect(s).toMatch(/case này/);
      expect(s).not.toMatch(/\?|@/);
      expect((s.match(/😊|🥺/g) ?? []).length).toBe(1);
    }
    expect(tagLine("anh", "", true, () => 0)).toBe("Hỗ trợ case này giúp em với ạ 😊");
    expect(tagLine("chị", "", true, () => 0.3)).toBe("Chị xem giúp em case này với ạ 😊");
  });
  it("không tìm thấy tin case: nêu rõ mã case", () => {
    expect(tagLine("anh", "215965", false, () => 0)).toBe("Anh hỗ trợ giúp em case 215965 với ạ 😊");
  });
  it("không có case: câu nhờ hỗ trợ chung", () => {
    expect(tagLine("anh chị", "", false, () => 0)).toBe("Nhờ anh chị hỗ trợ giúp em với ạ 😊");
  });
  it("nhận ra câu hỏi dành cho admin", () => {
    expect(looksLikeQuestionToAdmin("215965 mới vào HTKT, chưa xử lý. Bạn muốn em tag CTV nào?")).toBe(true);
    expect(looksLikeQuestionToAdmin("Hỗ trợ case này giúp em với ạ 😊")).toBe(false);
  });
});

import { markForwardedHandled } from "../lib/ai.js";

describe("Tin Bee đã chuyển + ❤️ không bị nhắc SLA (lỗi thực tế #142153)", () => {
  function db(ledger: unknown) {
    const updates: { ids: number[]; filters: Record<string, unknown>; payload: unknown }[] = [];
    const from = (table: string) => {
      const filters: Record<string, unknown> = {};
      let ids: number[] = [];
      let payload: unknown;
      const c: any = {
        select: () => c,
        eq: (k: string, v: unknown) => ((filters[k] = v), c),
        in: (_k: string, v: number[]) => ((ids = v), c),
        update: (p: unknown) => ((payload = p), c),
        maybeSingle: async () => ({ data: table === "pending_batches" && ledger ? { items: ledger } : null }),
        then: (r: (v: unknown) => unknown) => {
          if (table === "qll_tracking") updates.push({ ids, filters, payload });
          return r({ data: ids.map((message_id) => ({ message_id })), error: null });
        },
      };
      return c;
    };
    return { client: { from } as any, updates };
  }
  const today = "2026-11-06";

  it("chỉ đánh dấu tin Bee ĐÃ thả ❤️ thành công (không phải mọi tin đã thử chuyển)", async () => {
    const d = db({ kind: "leavefw", day: today, keys: ["142153", "142107", "142999"], reacted: ["142153", "142107"], count: 3 });
    const n = await markForwardedHandled(d.client, NOW);
    expect(n).toBe(2);
    expect(d.updates).toHaveLength(1);
    expect(d.updates[0].ids).toEqual([142153, 142107]); // 142999 chuyển lỗi/không có tim -> vẫn nhắc SLA
    expect(d.updates[0].payload).toEqual({ handled: true });
    expect(d.updates[0].filters).toEqual({ handled: false });
  });

  it("sổ của ngày cũ / trống -> không cập nhật gì", async () => {
    const old = db({ kind: "leavefw", day: "2026-11-05", keys: ["1"] });
    expect(await markForwardedHandled(old.client, NOW)).toBe(0);
    expect(old.updates).toHaveLength(0);
    const empty = db(null);
    expect(await markForwardedHandled(empty.client, NOW)).toBe(0);
    expect(empty.updates).toHaveLength(0);
  });

  it("lỗi DB -> không ném lỗi (không làm hỏng cron)", async () => {
    const bad: any = { from: () => { throw new Error("db down"); } };
    await expect(markForwardedHandled(bad, NOW)).resolves.toBe(0);
  });
});

describe("Luồng đầy đủ: Bee react -> có/không bị nhắc SLA", () => {
  const QLL2 = -1002273179613;
  const FORM2 = [
    "Bùi Bích San",
    "Code: 6443837",
    "Mã học sinh: 199182 TOAN.2026.0001 | TOÁN 5 | LỚP 1-1 | NỀN TẢNG 2 | Ngày vào lớp: 01/10/2026",
    "GV dạy: T1 - Cô A",
  ].join("\n");
  afterEach(() => vi.unstubAllGlobals());

  async function forward(heartOk: boolean, fwOk = true) {
    const { db, store } = fakeDb();
    vi.stubGlobal("fetch", vi.fn(async (url: string) => ({
      status: 200,
      json: async () => ({ ok: url.includes("setMessageReaction") ? heartOk : fwOk }),
    })));
    const deps: any = { telegram: { sendMessage: async () => ({ ok: fwOk }) }, supabase: db };
    const ai = { ...loadAiConfig({ AI_ENABLED: "true", GROQ_API_KEY: "k" })!, botToken: "T" };
    await applyLeaveForward(deps, ai, { message_id: 142153, chat: { id: QLL2, type: "supergroup" }, from: { id: 9 }, text: FORM2 } as any);
    return (store.get(-9105) as any) ?? {};
  }

  it("Bee chuyển + thả ❤️ thành công -> có trong danh sách đánh dấu handled (KHÔNG nhắc SLA)", async () => {
    const led = await forward(true);
    expect(Array.isArray(led.keys) ? led.keys : []).toContain("142153");
    expect(led.reacted).toContain("142153");
  });

  it("thả ❤️ lỗi -> KHÔNG đánh dấu (vẫn nhắc SLA như case thường)", async () => {
    const led = await forward(false);
    expect(Array.isArray(led.keys) ? led.keys : []).toContain("142153");
    expect(led.reacted ?? []).not.toContain("142153");
  });

  it("chuyển lỗi hoàn toàn -> không thả ❤️, không đánh dấu (vẫn nhắc SLA)", async () => {
    const led = await forward(true, false);
    expect(led.reacted ?? []).not.toContain("142153");
  });
});
