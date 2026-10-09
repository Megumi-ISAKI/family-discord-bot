// Discord Interactions の検証と送信まわり

import type { Embed } from './schedule';

const API = 'https://discord.com/api/v10';

export const InteractionType = { PING: 1, APPLICATION_COMMAND: 2, MESSAGE_COMPONENT: 3, AUTOCOMPLETE: 4, MODAL_SUBMIT: 5 } as const;
export const ResponseType = { PONG: 1, MESSAGE: 4, DEFERRED_MESSAGE: 5, DEFERRED_UPDATE: 6, AUTOCOMPLETE_RESULT: 8, MODAL: 9 } as const;
export const EPHEMERAL = 64;

export interface CommandOption {
  name: string;
  type: number;
  value?: string | number | boolean;
  focused?: boolean;
}

export interface Interaction {
  type: number;
  token: string;
  guild_id?: string;
  data?: {
    /** スラッシュコマンド */
    name?: string;
    options?: CommandOption[];
    /** メッセージコンポーネント（選択メニュー） */
    custom_id?: string;
    values?: string[];
    /** 入力フォーム（モーダル）の送信 */
    components?: { type: number; components: { type: number; custom_id: string; value?: string }[] }[];
  };
  member?: { nick?: string | null; user: DiscordUser };
}

export interface DiscordUser {
  id: string;
  username: string;
  global_name?: string | null;
}

export interface SelectOption {
  label: string;
  value: string;
  description?: string;
  default?: boolean;
}

export interface ActionRow {
  type: 1;
  components: (
    | { type: 3; custom_id: string; placeholder?: string; min_values?: number; max_values?: number; options: SelectOption[] }
    | { type: 2; style: number; custom_id: string; label: string }
    | {
        type: 4;
        custom_id: string;
        label: string;
        style: number;
        placeholder?: string;
        required?: boolean;
        max_length?: number;
      }
  )[];
}

export interface MessageBody {
  content?: string;
  embeds?: Embed[];
  components?: ActionRow[];
  flags?: number;
}

/** 選択メニューを1つ持つ行を作る（選択肢は最大25個、文字数は100まで） */
export function selectMenu(
  customId: string,
  placeholder: string,
  options: SelectOption[],
  maxValues = options.length,
  minValues = 1,
): ActionRow {
  const cut = (t: string) => (t.length > 100 ? t.slice(0, 99) + '…' : t);
  options = options.slice(0, 25);
  return {
    type: 1,
    components: [
      {
        type: 3,
        custom_id: customId,
        placeholder,
        min_values: minValues,
        max_values: Math.max(1, Math.min(maxValues, options.length)),
        options: options.map((o) => ({ ...o, label: cut(o.label), description: o.description && cut(o.description) })),
      },
    ],
  };
}

/** ボタンを1つ持つ行を作る（style は 1=青 2=グレー 3=緑 4=赤） */
export function button(customId: string, label: string, style = 1): ActionRow {
  return buttons([{ customId, label, style }]);
}

/** ボタンを横に並べた行を作る（1行に5個まで） */
export function buttons(list: { customId: string; label: string; style?: number }[]): ActionRow {
  return {
    type: 1,
    components: list.slice(0, 5).map((b) => ({ type: 2, style: b.style ?? 1, custom_id: b.customId, label: b.label.slice(0, 80) })),
  };
}

/** 入力フォーム（モーダル）で入力された値 */
export function modalValue(i: Interaction, customId: string): string | undefined {
  for (const row of i.data?.components ?? []) {
    const c = row.components.find((x) => x.custom_id === customId);
    if (c) return c.value;
  }
  return undefined;
}

const hexToBytes = (hex: string) => new Uint8Array(hex.match(/.{2}/g)!.map((b) => parseInt(b, 16)));

export async function verifyRequest(request: Request, publicKey: string): Promise<string | null> {
  const signature = request.headers.get('x-signature-ed25519');
  const timestamp = request.headers.get('x-signature-timestamp');
  const body = await request.text();
  if (!signature || !timestamp) return null;
  const key = await crypto.subtle.importKey('raw', hexToBytes(publicKey), { name: 'Ed25519' }, false, ['verify']);
  const ok = await crypto.subtle.verify('Ed25519', key, hexToBytes(signature), new TextEncoder().encode(timestamp + body));
  return ok ? body : null;
}

export function focusedOption(i: Interaction): CommandOption | undefined {
  return i.data?.options?.find((o) => o.focused);
}

export function getOption<T extends string | number | boolean = string>(i: Interaction, name: string): T | undefined {
  return i.data?.options?.find((o) => o.name === name)?.value as T | undefined;
}

export function displayName(i: Interaction): string {
  const m = i.member!;
  return m.nick || m.user.global_name || m.user.username;
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
}

const noMentions = { allowed_mentions: { parse: [] } };

/** 「考え中…」の応答を差し替える */
export async function editOriginal(appId: string, token: string, body: MessageBody): Promise<void> {
  const res = await fetch(`${API}/webhooks/${appId}/${token}/messages/@original`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, ...noMentions }),
  });
  if (!res.ok) console.error('editOriginal failed', res.status, await res.text());
}

export async function followup(appId: string, token: string, body: MessageBody): Promise<void> {
  const res = await fetch(`${API}/webhooks/${appId}/${token}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, ...noMentions }),
  });
  if (!res.ok) console.error('followup failed', res.status, await res.text());
}

export async function postWebhook(url: string, body: MessageBody & { username?: string }): Promise<void> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, ...noMentions }),
  });
  if (!res.ok) throw new Error(`Webhook への投稿に失敗 (${res.status}): ${await res.text()}`);
}

// ───────────── Bot トークンでの REST API（おたよりOCR用） ─────────────

export class DiscordApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export interface DiscordAttachment {
  id: string;
  filename: string;
  content_type?: string;
  size: number;
  url: string;
  /** 画像の縮小・形式変換ができる配信先（media.discordapp.net） */
  proxy_url?: string;
  width?: number | null;
  height?: number | null;
}

/** 画像の長辺の上限（Discord のスマホアプリが送る画像と同じ大きさ） */
const MAX_LONG_SIDE = 2880;

/**
 * 添付ファイルを取得する。画像（JPEG・PNG・WebP）は Discord の画像変換を通して JPEG で受け取る。
 * スマホで撮った元の画像は 2〜4MB あるが、同じ解像度のまま 0.5MB 前後になり、文字の読みやすさは変わらない。
 * （attachment の size は変換後の大きさで、元のファイルの大きさではない）
 * Workers の無料プランでは画像を自前で縮める計算時間がないため、この方法を使う。変換できなければ元のファイルを使う
 */
export async function downloadAttachment(att: DiscordAttachment, type: string): Promise<{ data: ArrayBuffer; contentType: string }> {
  if (att.proxy_url && ['image/jpeg', 'image/png', 'image/webp'].includes(type)) {
    try {
      const url = new URL(att.proxy_url);
      url.searchParams.set('format', 'jpeg');
      // 幅と高さは両方指定する必要がある。元より大きくするとエラーになるため、縮めるときだけ指定する
      const { width: w, height: h } = att;
      if (w && h && Math.max(w, h) > MAX_LONG_SIDE) {
        const scale = MAX_LONG_SIDE / Math.max(w, h);
        url.searchParams.set('width', String(Math.round(w * scale)));
        url.searchParams.set('height', String(Math.round(h * scale)));
      }
      const res = await fetch(url);
      if (res.ok && res.headers.get('content-type')?.startsWith('image/jpeg')) {
        const data = await res.arrayBuffer();
        if (data.byteLength > 0) return { data, contentType: 'image/jpeg' };
      }
    } catch (e) {
      console.error('image convert failed', att.id, e);
    }
  }
  const res = await fetch(att.url);
  if (!res.ok) throw new Error(`添付ファイルの取得に失敗 (${res.status})`);
  return { data: await res.arrayBuffer(), contentType: type };
}

export interface DiscordMessage {
  id: string;
  type: number;
  channel_id: string;
  timestamp: string;
  content?: string;
  author: { id: string; bot?: boolean };
  attachments: DiscordAttachment[];
}

export interface DiscordThread {
  id: string;
  name?: string;
  parent_id?: string;
  applied_tags?: string[];
  thread_metadata?: { archived?: boolean; locked?: boolean };
  last_message_id?: string | null;
}

/** ファイルを添付してメッセージを送る（multipart/form-data） */
export async function postMessageWithFile(
  token: string,
  channelId: string,
  body: { content: string },
  file?: { name: string; data: ArrayBuffer; contentType: string },
): Promise<{ id: string }> {
  const form = new FormData();
  const payload = { ...body, ...noMentions, ...(file ? { attachments: [{ id: 0, filename: file.name }] } : {}) };
  form.append('payload_json', JSON.stringify(payload));
  if (file) form.append('files[0]', new Blob([file.data], { type: file.contentType }), file.name);
  const res = await fetch(`${API}/channels/${channelId}/messages`, { method: 'POST', headers: { authorization: `Bot ${token}` }, body: form });
  if (!res.ok) throw new DiscordApiError(res.status, `POST /channels/${channelId}/messages → ${res.status} ${await res.text()}`);
  return (await res.json()) as { id: string };
}

export async function botApi<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(API + path, {
    ...init,
    headers: { authorization: `Bot ${token}`, 'content-type': 'application/json', ...init.headers },
  });
  if (!res.ok) throw new DiscordApiError(res.status, `${init.method ?? 'GET'} ${path} → ${res.status} ${await res.text()}`);
  return (res.status === 204 ? undefined : await res.json()) as T;
}
