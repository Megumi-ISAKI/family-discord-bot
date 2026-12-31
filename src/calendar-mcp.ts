// Google カレンダーの MCP サーバーから予定を読む（`/質問` 専用。読み取りだけ）
//
// AI に渡す予定は、Google の規約（Workspace AI Tools Addendum）により MCP 経由で取得する。
// 認証情報は、AI を使わない機能（google.ts）とは別のもの（GOOGLE_MCP_〜）を使う。
// 失敗しても Calendar API（google.ts）には切り替えない。

import type { Env } from './types';
import type { RangeItem } from './google';
import { zonedDateTimeString } from './time';

const ENDPOINT = 'https://calendarmcp.googleapis.com/mcp/v1';
const TIMEOUT_MS = 10_000;
/** 指定しないと誕生日などが返らないため、すべての種類を指定する（Calendar API と同じ範囲にする） */
const EVENT_TYPES = ['DEFAULT', 'OUT_OF_OFFICE', 'FOCUS_TIME', 'WORKING_LOCATION', 'BIRTHDAY', 'FROM_GMAIL'];

/** 期間内の予定を返す。q を指定すると、予定名・場所・説明にその言葉を含む予定だけを返す */
export type GoogleReader = (env: Env, calendarId: string, start: Date, end: Date, tz: string, q?: string) => Promise<RangeItem[]>;

export class CalendarMcpError extends Error {}

/** 同時に何件も読むので、取得中のトークンも使い回す（トークンの取得を1回で済ませる） */
let cachedToken: { token: Promise<string>; expiresAt: number } | null = null;

async function fetchToken(env: Env): Promise<string> {
  if (!env.GOOGLE_MCP_CLIENT_ID || !env.GOOGLE_MCP_CLIENT_SECRET || !env.GOOGLE_MCP_REFRESH_TOKEN) {
    throw new CalendarMcpError('MCP 用の認証情報が未設定です。npm run google-login-mcp を実行してください。');
  }
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: env.GOOGLE_MCP_CLIENT_ID,
      client_secret: env.GOOGLE_MCP_CLIENT_SECRET,
      refresh_token: env.GOOGLE_MCP_REFRESH_TOKEN,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    const expired = (await res.text()).includes('invalid_grant');
    throw new CalendarMcpError(expired ? 'MCP 用の許可が切れています。npm run google-login-mcp を実行してください。' : `MCP 用のトークンの取得に失敗（${res.status}）`);
  }
  const json = (await res.json()) as { access_token: string };
  return json.access_token;
}

function getToken(env: Env): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now()) return cachedToken.token;
  const token = fetchToken(env);
  // トークンの有効期限は1時間。余裕をみて50分で取り直す
  const entry = { token, expiresAt: Date.now() + 50 * 60_000 };
  cachedToken = entry;
  token.catch(() => {
    if (cachedToken === entry) cachedToken = null;
  });
  return token;
}

interface McpEvent {
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  start?: { date?: string; dateTime?: string };
  end?: { date?: string; dateTime?: string };
  attendees?: { self?: boolean; responseStatus?: string }[];
}

interface McpResponse {
  error?: { code?: number };
  result?: { isError?: boolean; structuredContent?: { events?: McpEvent[] }; content?: { type: string; text?: string }[] };
}

/** 応答は JSON か、Server-Sent Events（data: の行に JSON）で返る */
function parseResponse(body: string, contentType: string): McpResponse {
  if (!contentType.includes('text/event-stream')) return JSON.parse(body) as McpResponse;
  const messages = body
    .split(/\r?\n\r?\n/)
    .map((block) => block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n'))
    .filter(Boolean)
    .map((data) => JSON.parse(data) as McpResponse);
  const found = messages.find((m) => m.result || m.error);
  if (!found) throw new CalendarMcpError('MCP の応答に結果がありません');
  return found;
}

async function listEvents(env: Env, args: Record<string, unknown>): Promise<McpEvent[]> {
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${await getToken(env)}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_events', arguments: args } }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await res.text();
  // 予定の内容やカレンダーIDがログに残らないよう、エラーには応答の本文を入れない
  if (!res.ok) throw new CalendarMcpError(`MCP の呼び出しに失敗（${res.status}）`);
  const { error, result } = parseResponse(body, res.headers.get('content-type') ?? '');
  if (error || !result || result.isError) throw new CalendarMcpError(`MCP がエラーを返しました（${error?.code ?? 'tool error'}）`);
  if (result.structuredContent) return result.structuredContent.events ?? [];
  const text = result.content?.find((c) => c.type === 'text')?.text;
  if (!text) throw new CalendarMcpError('MCP の応答に予定のデータがありません');
  return (JSON.parse(text) as { events?: McpEvent[] }).events ?? [];
}

/** キーワードが無視されるカレンダー（祝日など）があるため、返ってきた予定を Bot 側でも絞り込む */
function matchesKeyword(ev: McpEvent, q: string): boolean {
  const text = `${ev.summary ?? ''}\n${ev.location ?? ''}\n${ev.description ?? ''}`.normalize('NFKC').toLowerCase();
  return q.normalize('NFKC').toLowerCase().split(/\s+/).every((w) => text.includes(w));
}

/**
 * MCP の呼び出しを maxCalls 回までに制限した読み取り関数を作る（1回の質問ごとに作る）。
 * 無料プランは、1回の実行につき外部通信が50回までのため
 */
export function createMcpReader(maxCalls: number): GoogleReader {
  let calls = 0;
  return async (env, calendarId, start, end, tz, q) => {
    if (++calls > maxCalls) throw new CalendarMcpError(`1回の質問で読める回数の上限（${maxCalls}回）を超えました`);
    const events = await listEvents(env, {
      calendarId,
      startTime: zonedDateTimeString(start, tz),
      endTime: zonedDateTimeString(end, tz),
      timeZone: tz,
      orderBy: 'startTime',
      pageSize: 250,
      eventType: EVENT_TYPES,
      ...(q ? { fullText: q } : {}),
    });
    const items: RangeItem[] = [];
    for (const ev of events) {
      if (ev.status === 'cancelled') continue;
      if (ev.attendees?.some((a) => a.self && a.responseStatus === 'declined')) continue;
      if (q && !matchesKeyword(ev, q)) continue;
      const title = ev.summary?.trim() || '予定あり';
      if (ev.start?.date) {
        items.push({ title, allDay: true, startDate: ev.start.date, endDate: ev.end?.date ?? ev.start.date, location: ev.location });
      } else if (ev.start?.dateTime && ev.end?.dateTime) {
        items.push({ title, allDay: false, start: new Date(ev.start.dateTime), end: new Date(ev.end.dateTime), location: ev.location });
      }
    }
    return items;
  };
}
