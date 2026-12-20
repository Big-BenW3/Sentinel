/** Telegram Bot API client + update/command parsing. grammY-compatible surface, fetch-based (Worker-safe). */

export interface TelegramUpdate {
  update_id?: number;
  message?: TelegramMessage;
  callback_query?: CallbackQuery;
}

export interface TelegramMessage {
  message_id: number;
  chat: { id: number };
  from?: { id: number; username?: string };
  text?: string;
  voice?: { file_id: string; duration?: number };
  caption?: string;
}

export interface CallbackQuery {
  id: string;
  from: { id: number };
  message?: TelegramMessage;
  data?: string;
}

export type InlineButton = { text: string; callback_data: string } | { text: string; url: string };
export type InlineKeyboard = InlineButton[][];

export function keyboard(rows: InlineButton[][]): { inline_keyboard: InlineButton[][] } {
  return { inline_keyboard: rows };
}

export function parseCommand(text: string | undefined): { command: string; args: string[] } | null {
  if (!text?.startsWith("/")) return null;
  const [head, ...rest] = text.slice(1).split(/\s+/).filter(Boolean);
  const command = head.split("@")[0].toLowerCase();
  return { command, args: rest };
}

export interface TelegramApi {
  sendMessage(chatId: number, text: string, extra?: Record<string, unknown>): Promise<{ message_id?: number }>;
  editMessageText(chatId: number, messageId: number, text: string, extra?: Record<string, unknown>): Promise<unknown>;
  deleteMessage(chatId: number, messageId: number): Promise<boolean>;
  sendMediaGroup(chatId: number, media: { type: string; media: string; caption?: string }[]): Promise<unknown>;
  answerCallbackQuery(id: string, text?: string): Promise<unknown>;
  getFile(fileId: string): Promise<{ file_path?: string }>;
}

export class TelegramClient implements TelegramApi {
  constructor(
    private token: string,
    private fetchFn: typeof fetch = fetch,
  ) {}

  private async call(method: string, payload: Record<string, unknown>): Promise<unknown> {
    const res = await this.fetchFn(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const json = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: unknown; description?: string };
    if (!res.ok || json.ok === false) throw new Error(`Telegram ${method} failed: ${json.description ?? res.status}`);
    return json.result;
  }

  private normalizeExtra(extra: Record<string, unknown>): Record<string, unknown> {
    const { inline_keyboard, ...rest } = extra as { inline_keyboard?: unknown };
    if (inline_keyboard !== undefined) return { ...rest, reply_markup: { inline_keyboard } };
    return extra;
  }

  async sendMessage(chatId: number, text: string, extra: Record<string, unknown> = {}) {
    const r = (await this.call("sendMessage", { chat_id: chatId, text, ...this.normalizeExtra(extra) })) as { message_id?: number };
    return r ?? {};
  }

  async editMessageText(chatId: number, messageId: number, text: string, extra: Record<string, unknown> = {}) {
    return this.call("editMessageText", { chat_id: chatId, message_id: messageId, text, ...this.normalizeExtra(extra) });
  }

  async deleteMessage(chatId: number, messageId: number): Promise<boolean> {
    try {
      await this.call("deleteMessage", { chat_id: chatId, message_id: messageId });
      return true;
    } catch {
      return false;
    }
  }

  async sendMediaGroup(chatId: number, media: { type: string; media: string; caption?: string }[]) {
    return this.call("sendMediaGroup", { chat_id: chatId, media });
  }

  async answerCallbackQuery(id: string, text?: string) {
    return this.call("answerCallbackQuery", { callback_query_id: id, text });
  }

  async getFile(fileId: string) {
    return (await this.call("getFile", { file_id: fileId })) as { file_path?: string };
  }

  async downloadFile(filePath: string): Promise<ArrayBuffer> {
    const res = await this.fetchFn(`https://api.telegram.org/file/bot${this.token}/${filePath}`);
    return res.arrayBuffer();
  }
}

/** In-memory TelegramApi fake for tests / local dev. */
export class FakeTelegram implements TelegramApi {
  sent: { chatId: number; text: string; extra?: Record<string, unknown> }[] = [];
  mediaGroups: { chatId: number; media: unknown[] }[] = [];
  edited: { chatId: number; messageId: number; text: string }[] = [];
  deleted: { chatId: number; messageId: number }[] = [];
  answered: string[] = [];
  private nextId = 100;

  async sendMessage(chatId: number, text: string, extra?: Record<string, unknown>) {
    this.sent.push({ chatId, text, extra });
    return { message_id: this.nextId++ };
  }
  async editMessageText(chatId: number, messageId: number, text: string) {
    this.edited.push({ chatId, messageId, text });
    return {};
  }
  async deleteMessage(chatId: number, messageId: number) {
    this.deleted.push({ chatId, messageId });
    return true;
  }
  async sendMediaGroup(chatId: number, media: { type: string; media: string }[]) {
    this.mediaGroups.push({ chatId, media });
    return {};
  }
  async answerCallbackQuery(id: string) {
    this.answered.push(id);
    return {};
  }
  async getFile() {
    return { file_path: "voice/test.ogg" };
  }
}
