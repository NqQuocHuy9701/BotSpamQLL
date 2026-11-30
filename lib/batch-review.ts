import { randomBytes } from "node:crypto";
import type { Deps } from "./handler.js";
import { mapQllByUser, nameToCore, usernameToCore } from "./qllmap.js";
import { addUserManual, listKnownUsers, loadPendingBatch } from "./supabase.js";
import type { InlineKeyboard } from "./telegram.js";
import type { MappedItem, TelegramCallbackQuery } from "./types.js";

const PAGE_SIZE = 8;
const newKey = () => randomBytes(8).toString("base64url");

export function markBatchReviews(items: MappedItem[], names: Set<string>): void {
  if (items.length === 0) return;
  items[0].mappingReviewRevision = newKey();
  const keys = new Map<string, string>();
  for (const item of items) {
    if (!item.qll || !names.has(item.qll)) continue;
    let key = keys.get(item.qll);
    if (!key) {
      key = newKey();
      keys.set(item.qll, key);
    }
    item.mappingReviewKey = key;
  }
}

export async function sendBatchReviewButtons(chatId: number, items: MappedItem[], deps: Deps): Promise<void> {
  const groups = new Map<string, MappedItem>();
  for (const item of items) {
    if (item.mappingReviewKey) groups.set(item.mappingReviewKey, item);
  }
  const entries = [...groups];
  for (let i = 0; i < entries.length; i += PAGE_SIZE) {
    const keyboard: InlineKeyboard = entries.slice(i, i + PAGE_SIZE).map(([key, item]) => {
      const buttons = [{ text: `Chọn QLL · ${item.qll}`, callback_data: `qr:${key}:p:0` }];
      if (item.username) {
        buttons.unshift({ text: `Đúng người · @${item.username}`, callback_data: `qr:${key}:a` });
      }
      return buttons;
    });
    await deps.telegram.sendMessage(chatId, "Duyệt mapping QLL trước khi gõ /ok.", undefined, undefined, keyboard);
  }
}

export async function handleBatchReview(
  query: TelegramCallbackQuery,
  chatId: number,
  groupId: number,
  deps: Deps
): Promise<void> {
  const [, key, action, value] = (query.data ?? "").split(":");
  if (!key || !["a", "p", "s"].includes(action)) return;
  const draft = await loadPendingBatch(deps.supabase, chatId);
  const items = draft.items ?? [];
  const item = items.find((row) => row.mappingReviewKey === key);
  const revision = items[0]?.mappingReviewRevision;
  if (!draft.ok || !item?.qll || !revision) {
    await deps.telegram.sendMessage(chatId, "Nút này đã hết hiệu lực. Bạn kiểm tra danh sách đang chờ nhé.");
    return;
  }

  let username = item.username;
  if (action !== "a") {
    const { ok, users: knownUsers } = await listKnownUsers(deps.supabase);
    if (!ok) {
      await deps.telegram.sendMessage(chatId, "Chưa đọc được danh sách QLL. Bạn thử lại nhé.");
      return;
    }
    const users = knownUsers.filter((user) => /^[A-Za-z0-9_]{1,32}$/.test(user.username));
    if (action === "p") {
      const match = mapQllByUser(item.qll, users);
      const suggested = new Set(match.kind === "ambiguous" ? match.candidates : match.kind === "found" ? [match.username] : []);
      const core = nameToCore(item.qll).replace(/\d+$/, "");
      const rank = (user: (typeof users)[number]) => suggested.has(user.username) ? 0
        : core && usernameToCore(user.username).startsWith(core) ? 1 : 2;
      users.sort((a, b) => rank(a) - rank(b) || a.username.localeCompare(b.username));
      const page = Math.max(0, Math.min(Number.parseInt(value, 10) || 0, Math.ceil(users.length / PAGE_SIZE) - 1));
      const keyboard: InlineKeyboard = users.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((user) => ([{
        text: `${user.full_name || user.username} · @${user.username}`,
        callback_data: `qr:${key}:s:${user.username}`,
      }]));
      const navigation: InlineKeyboard[number] = [];
      if (page > 0) navigation.push({ text: "Trang trước", callback_data: `qr:${key}:p:${page - 1}` });
      if ((page + 1) * PAGE_SIZE < users.length) navigation.push({ text: "Trang sau", callback_data: `qr:${key}:p:${page + 1}` });
      if (navigation.length) keyboard.push(navigation);
      await deps.telegram.sendMessage(chatId, users.length ? `Chọn tài khoản cho ${item.qll}:` : "Chưa có tài khoản QLL trong danh sách.", undefined, undefined, keyboard.length ? keyboard : undefined);
      return;
    }
    username = users.find((user) => user.username === value)?.username ?? "";
  }
  if (!username) {
    await deps.telegram.sendMessage(chatId, "Tài khoản này không còn trong danh sách QLL. Bạn chọn lại nhé.");
    return;
  }

  const updated = items.map((row) => row.mappingReviewKey === key
    ? { ...row, username, pending: false, mappingReviewKey: undefined }
    : { ...row });
  updated[0].mappingReviewRevision = newKey();
  const { data, error } = await deps.supabase.from("pending_batches")
    .update({ items: updated })
    .eq("admin_id", chatId)
    .eq("items->0->>mappingReviewRevision", revision)
    .select("admin_id");
  if (error || !data?.length) {
    await deps.telegram.sendMessage(chatId, "Chưa lưu được lựa chọn. Danh sách có thể vừa thay đổi, bạn thử lại nhé.");
    return;
  }

  const saved = await addUserManual(deps.supabase, username, item.qll, groupId);
  const detail = saved.ok ? "Đã ghi nhớ cho lần sau." : "Đã áp dụng vào danh sách này. Chưa lưu được cho lần sau.";
  await deps.telegram.sendMessage(chatId, `✅ ${item.qll} → @${username}. ${detail}`);
}
