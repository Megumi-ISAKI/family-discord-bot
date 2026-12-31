// スラッシュコマンド・選択メニュー・入力候補の処理本体

import type { CalendarReg, Env, Member } from './types';
import {
  EPHEMERAL,
  displayName,
  editOriginal,
  focusedOption,
  followup,
  getOption,
  modalValue,
  ResponseType,
  selectMenu,
  type Interaction,
  type MessageBody,
  type SelectOption,
} from './discord';
import {
  GoogleApiError,
  GoogleAuthError,
  botEmail,
  insertEvent,
  isSubCalendarId,
  listBotCalendars,
  listSharedCalendars,
  subscribeCalendar,
  type CalendarInfo,
  type NewEvent,
} from './google';
import {
  FAMILY_DEFAULT_NAME,
  FAMILY_USER_ID,
  deleteCalendars,
  getMemberCalendars,
  getMemberName,
  listMembers,
  registeredSources,
  upsertCalendar,
  upsertMember,
} from './db';
import { fetchIcs, icsItemsForDay, normalizeIcsUrl } from './ics';
import { buildScheduleEmbeds, buildScheduleMessages, groupEmbeds } from './schedule';
import { ConciergeLimitError, askConcierge } from './concierge';
import { createMcpReader } from './calendar-mcp';
import { announceOtayori, announcedUrl, chunkText, eventsForAttachment, getAnnounceState, getOtayoriEvent } from './otayori';
import { addDays, addMinutes, formatDayLabel, localDateTimeString, parseDate, parseTime, todayYMD, ymdFromString, ymdString } from './time';

const ROLE_LABEL: Record<string, string> = {
  owner: 'オーナー（予定の追加もできます）',
  writer: '予定の変更（予定の追加もできます）',
  reader: '予定の表示（`/予定追加` は使えません）',
  freeBusyReader: '空き時間情報のみ（自動投稿には「予定あり」とだけ表示されます）',
  ics: 'iCal URL（閲覧のみ）',
};

const ROLE_SHORT: Record<string, string> = {
  owner: '予定の変更',
  writer: '予定の変更',
  reader: '予定の表示',
  freeBusyReader: '空き時間のみ',
};

const canWrite = (c: CalendarReg) => c.kind === 'google' && (c.access_role === 'owner' || c.access_role === 'writer');

type Reply = (body: string | MessageBody) => Promise<void>;

function makeReply(env: Env, i: Interaction): Reply {
  return (body) =>
    editOriginal(env.DISCORD_APPLICATION_ID, i.token, typeof body === 'string' ? { content: body, components: [] } : body);
}

async function withErrors(reply: Reply, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    console.error(e);
    if (e instanceof GoogleAuthError) {
      return reply('⚠️ Bot の Google アカウントへのアクセス許可が切れています。管理者に連絡してください。');
    }
    await reply('⚠️ エラーが発生しました。時間をおいてもう一度お試しください。');
  }
}

/** スラッシュコマンド（「考え中…」を返したあとに実行し、結果で差し替える） */
export async function handleCommand(env: Env, i: Interaction): Promise<void> {
  const reply = makeReply(env, i);
  await withErrors(reply, async () => {
    switch (i.data?.name) {
      case 'カレンダー登録':
        return register(env, i, reply);
      case 'カレンダー解除':
        return unregister(env, i, reply);
      case '家族カレンダー設定':
        return familySettings(env, i, reply);
      case '今日の予定':
        return showSchedule(env, i, reply);
      case '予定追加':
        return addEvent(env, i, reply);
      case '質問':
        return askQuestion(env, i, reply);
      default:
        return reply('不明なコマンドです。');
    }
  });
}

/** 選択メニュー・ボタンが選ばれたとき（メニューのあるメッセージを結果で差し替える） */
export async function handleComponent(env: Env, i: Interaction): Promise<void> {
  const reply = makeReply(env, i);
  const customId = i.data?.custom_id ?? '';
  await withErrors(reply, async () => {
    if (customId === 'register-select') return registerSelected(env, i, reply);
    if (customId === 'unregister-select') return unregisterSelected(env, i, reply);
    if (customId === 'family-select') return familySelected(env, i, reply);
    if (customId.startsWith('otayori-add:')) return otayoriAddStart(env, i, reply, customId.slice('otayori-add:'.length));
    if (customId === 'otayori-event-select') return otayoriEventSelected(env, i, reply);
    if (customId.startsWith('otayori-cal:')) return otayoriCalendarSelected(env, i, reply, Number(customId.slice('otayori-cal:'.length)));
  });
}

/** 入力候補（`/予定追加` の「カレンダー」欄）。3秒以内に返す必要があるので、DB だけを見る */
export async function autocompleteChoices(env: Env, i: Interaction): Promise<{ name: string; value: string }[]> {
  const focused = focusedOption(i);
  if (i.data?.name !== '予定追加' || focused?.name !== 'カレンダー') return [];
  const typed = String(focused.value ?? '').trim();
  const mine = (await getMemberCalendars(env, i.member!.user.id)).filter(canWrite);
  return mine
    .filter((c) => !typed || c.label.includes(typed))
    .slice(0, 25)
    .map((c) => ({ name: c.label.slice(0, 100), value: String(c.id) }));
}

// ───────────── カレンダー登録 ─────────────

function registrationGuide(env: Env): string {
  const bot = botEmail(env);
  return [
    '## 📅 カレンダー登録',
    `Bot は家族アカウント \`${bot}\` に共有されたカレンダーを読み取ります。`,
    '',
    '**まだ共有していないカレンダーがある場合**',
    '1. パソコンで Google カレンダーを開き、右上の ⚙️ →「設定」',
    '2. 左の「マイカレンダーの設定」から、共有したいカレンダーを選ぶ（メイン以外のカレンダーも可）',
    `3. 「特定のユーザーまたはグループと共有する」に \`${bot}\` を追加`,
    '4. 権限を選んで「送信」',
    '　・予定の追加もしたい →「予定の変更」',
    '　・見せるだけでいい →「すべての予定の詳細を表示」',
    '　・中身は隠したい →「予定の表示（時間枠のみ、詳細は非表示）」',
    '5. もう一度 `/カレンダー登録` を実行すると、下のメニューに表示されます',
    '',
    '**Google 以外（iCloud・Outlook など）の場合**',
    'カレンダーの「公開 URL / iCal URL」をコピーして `/カレンダー登録 アドレス:URL` を実行してください（閲覧のみ）。',
  ].join('\n');
}

function registeredList(calendars: CalendarReg[]): string {
  if (calendars.length === 0) return '（まだありません）';
  return calendars
    .map((c) => {
      const role = c.kind === 'ics' ? 'iCal・閲覧のみ' : ROLE_SHORT[c.access_role ?? ''];
      return `・${c.label}${role ? `（${role}）` : ''}`;
    })
    .join('\n');
}

/** メニューに出す候補：家族アカウントに共有されていて、他の人が登録していないカレンダー */
async function candidateCalendars(env: Env, userId: string): Promise<CalendarInfo[]> {
  const [shared, taken] = await Promise.all([listSharedCalendars(env), registeredSources(env)]);
  return shared.filter((c) => !taken.has(c.id) || taken.get(c.id) === userId);
}

async function register(env: Env, i: Interaction, reply: Reply) {
  const input = getOption(i, 'アドレス')?.trim();
  const userId = i.member!.user.id;
  if (input) return registerByAddress(env, i, input, reply);

  const [mine, candidates] = await Promise.all([getMemberCalendars(env, userId), candidateCalendars(env, userId)]);
  const mineSources = new Set(mine.map((c) => c.source));

  const content = [
    registrationGuide(env),
    '',
    '**あなたが登録中のカレンダー**',
    registeredList(mine),
    '',
    candidates.length
      ? '👇 **下のメニューから、自分のカレンダーをすべて選んでください**（複数選択できます。選ばなかったカレンダーは登録から外れます）'
      : '家族アカウントに共有されているカレンダーが見つかりませんでした。上の手順で共有してから、もう一度実行してください。',
    candidates.length > 25 ? '-# 候補が多いため、先頭の25件だけを表示しています。' : '',
  ].join('\n');

  const options: SelectOption[] = candidates.map((c) => ({
    label: c.summary,
    value: c.id,
    description: `${ROLE_SHORT[c.accessRole] ?? c.accessRole}・${c.id}`,
    default: mineSources.has(c.id),
  }));

  return reply({
    content,
    components: options.length ? [selectMenu('register-select', '自分のカレンダーを選ぶ', options)] : [],
  });
}

async function registerSelected(env: Env, i: Interaction, reply: Reply) {
  const userId = i.member!.user.id;
  const selected = new Set(i.data?.values ?? []);
  const candidates = await candidateCalendars(env, userId);
  const byId = new Map(candidates.map((c) => [c.id, c]));

  await upsertMember(env, userId, displayName(i));
  const skipped: string[] = [];
  for (const id of selected) {
    const c = byId.get(id);
    if (!c) {
      skipped.push(id); // 選んでいる間に他の人が登録した、または共有が外れた
      continue;
    }
    await upsertCalendar(env, { user_id: userId, kind: 'google', source: c.id, label: c.summary, access_role: c.accessRole });
  }

  // メニューに出ていたのに選ばれなかったカレンダーは登録から外す（アドレス指定・iCal で登録したものは残す）
  const mine = await getMemberCalendars(env, userId);
  await deleteCalendars(
    env,
    userId,
    mine.filter((c) => c.kind === 'google' && byId.has(c.source) && !selected.has(c.source)).map((c) => c.id),
  );

  const now = await getMemberCalendars(env, userId);
  return reply(
    [
      '✅ 登録を更新しました。次の自動投稿（毎朝7:00・毎晩20:00）から予定が表示されます。',
      '',
      '**登録中のカレンダー**',
      registeredList(now),
      skipped.length ? `\n⚠️ ${skipped.length} 件は登録できませんでした（他の人がすでに登録しているか、共有が外れています）。` : '',
    ].join('\n'),
  );
}

async function registerByAddress(env: Env, i: Interaction, input: string, reply: Reply) {
  const userId = i.member!.user.id;

  if (/^(https?|webcal):\/\//i.test(input)) {
    const url = normalizeIcsUrl(input);
    try {
      icsItemsForDay(await fetchIcs(url), todayYMD(env.TIMEZONE), env.TIMEZONE);
    } catch (e) {
      return reply(`⚠️ この URL からカレンダーを読み込めませんでした。\n${(e as Error).message}`);
    }
    await upsertMember(env, userId, displayName(i));
    await upsertCalendar(env, { user_id: userId, kind: 'ics', source: url, label: 'iCal', access_role: 'ics' });
    return reply(
      `✅ 登録しました（iCal URL・閲覧のみ）。\n\n**登録中のカレンダー**\n${registeredList(await getMemberCalendars(env, userId))}\n-# URL は他の人には表示されません。`,
    );
  }

  if (!/^[^\s@]+@[^\s@]+$/.test(input)) {
    return reply('⚠️ Gmail アドレス（カレンダーID）か、カレンダーの URL を入力してください。\nアドレスなしで `/カレンダー登録` を実行すると、メニューから選べます。');
  }

  let info: CalendarInfo;
  try {
    info = await subscribeCalendar(env, input);
  } catch (e) {
    if (e instanceof GoogleApiError && (e.status === 403 || e.status === 404)) {
      return reply(
        `⚠️ \`${input}\` のカレンダーにアクセスできませんでした。\n共有がまだ済んでいないか、アドレスが違う可能性があります。共有してから数分待って再度お試しください。\n\n${registrationGuide(env)}`,
      );
    }
    throw e;
  }

  await upsertMember(env, userId, displayName(i));
  await upsertCalendar(env, { user_id: userId, kind: 'google', source: info.id, label: info.summary, access_role: info.accessRole });
  return reply(
    `✅ 登録しました。\n権限：${ROLE_LABEL[info.accessRole] ?? info.accessRole}\n\n**登録中のカレンダー**\n${registeredList(await getMemberCalendars(env, userId))}`,
  );
}

// ───────────── カレンダー解除 ─────────────

async function unregister(env: Env, i: Interaction, reply: Reply) {
  const userId = i.member!.user.id;
  const mine = await getMemberCalendars(env, userId);
  if (mine.length === 0) return reply('カレンダーは登録されていません。');
  if (mine.length === 1) {
    await deleteCalendars(env, userId, [mine[0].id]);
    return reply(unregisteredMessage(env, mine));
  }
  return reply({
    content: '解除するカレンダーを選んでください（複数選択できます）。',
    components: [
      selectMenu(
        'unregister-select',
        '解除するカレンダーを選ぶ',
        mine.map((c) => ({ label: c.label, value: String(c.id), description: c.kind === 'ics' ? 'iCal URL' : c.source })),
      ),
    ],
  });
}

async function unregisterSelected(env: Env, i: Interaction, reply: Reply) {
  const userId = i.member!.user.id;
  const ids = new Set((i.data?.values ?? []).map(Number));
  const mine = await getMemberCalendars(env, userId);
  const targets = mine.filter((c) => ids.has(c.id));
  await deleteCalendars(env, userId, targets.map((c) => c.id));
  const rest = mine.filter((c) => !ids.has(c.id));
  return reply(
    unregisteredMessage(env, targets) + (rest.length ? `\n\n**登録中のカレンダー**\n${registeredList(rest)}` : '\n自動投稿から外れました。'),
  );
}

function unregisteredMessage(env: Env, removed: CalendarReg[]): string {
  // 家族アカウント側のカレンダー一覧や共有には触れない（Google カレンダーで見る用途を妨げないため）
  return (
    `✅ 登録を解除しました：${removed.map((c) => c.label).join('、')}` +
    (removed.some((c) => c.kind === 'google')
      ? `\n家族アカウント（${botEmail(env)}）への共有もやめたい場合は、Google カレンダーの設定画面から削除してください。`
      : '')
  );
}

// ───────────── 家族アカウントのカレンダー ─────────────

/** メニューに出す候補：家族アカウントのカレンダー一覧のうち、家族のだれかが自分のカレンダーとして登録していないもの */
async function familyCandidates(env: Env): Promise<CalendarInfo[]> {
  const [all, taken] = await Promise.all([listBotCalendars(env), registeredSources(env)]);
  return all.filter((c) => !taken.has(c.id) || taken.get(c.id) === FAMILY_USER_ID);
}

async function familySettings(env: Env, i: Interaction, reply: Reply) {
  const name = getOption(i, '表示名')?.trim().slice(0, 50);
  if (name) await upsertMember(env, FAMILY_USER_ID, name);

  const [current, candidates, savedName] = await Promise.all([
    getMemberCalendars(env, FAMILY_USER_ID),
    familyCandidates(env),
    getMemberName(env, FAMILY_USER_ID),
  ]);
  const currentSources = new Set(current.map((c) => c.source));

  const content = [
    '## 🏠 家族カレンダー設定',
    `家族アカウント \`${botEmail(env)}\` 自身のカレンダーのうち、自動投稿・\`/今日の予定\`・\`/質問\` に表示するものを選びます。`,
    `表示名：**${savedName ?? FAMILY_DEFAULT_NAME}**（\`/家族カレンダー設定 表示名:〇〇\` で変更できます）`,
    '',
    '**表示中のカレンダー**',
    registeredList(current),
    '',
    candidates.length
      ? '👇 **表示するカレンダーをすべて選んでください**（複数選択できます。選ばなかったカレンダーは表示から外れます。すべて外すと表示しなくなります）'
      : '家族アカウントのカレンダーが見つかりませんでした。',
    '-# 家族のだれかが自分のカレンダーとして登録しているものは、ここには表示されません。',
    candidates.length > 25 ? '-# 候補が多いため、先頭の25件だけを表示しています。' : '',
  ].join('\n');

  const options: SelectOption[] = candidates.map((c) => ({
    label: c.primary ? `メイン（${c.summary}）` : c.summary,
    value: c.id,
    description: c.primary ? '家族アカウントのメインカレンダー' : `${ROLE_SHORT[c.accessRole] ?? c.accessRole}・${c.id}`,
    default: currentSources.has(c.id),
  }));

  return reply({
    content,
    components: options.length ? [selectMenu('family-select', '表示するカレンダーを選ぶ', options, options.length, 0)] : [],
  });
}

async function familySelected(env: Env, i: Interaction, reply: Reply) {
  const selected = new Set(i.data?.values ?? []);
  const candidates = await familyCandidates(env);
  const byId = new Map(candidates.map((c) => [c.id, c]));

  if (selected.size > 0) {
    await upsertMember(env, FAMILY_USER_ID, (await getMemberName(env, FAMILY_USER_ID)) ?? FAMILY_DEFAULT_NAME);
  }
  const skipped: string[] = [];
  for (const id of selected) {
    const c = byId.get(id);
    if (!c) {
      skipped.push(id); // 選んでいる間に家族のだれかが自分のカレンダーとして登録した
      continue;
    }
    await upsertCalendar(env, { user_id: FAMILY_USER_ID, kind: 'google', source: c.id, label: c.summary, access_role: c.accessRole });
  }

  // 選ばれなかったカレンダーは表示から外す（すべて外すとメンバーからも外れる）
  const current = await getMemberCalendars(env, FAMILY_USER_ID);
  await deleteCalendars(
    env,
    FAMILY_USER_ID,
    current.filter((c) => !selected.has(c.source)).map((c) => c.id),
  );

  const now = await getMemberCalendars(env, FAMILY_USER_ID);
  return reply(
    [
      now.length
        ? '✅ 家族アカウントのカレンダーの表示を更新しました。次の自動投稿（毎朝7:00・毎晩20:00）から反映されます。'
        : '✅ 家族アカウントのカレンダーを表示しないようにしました。',
      '',
      '**表示中のカレンダー**',
      registeredList(now),
      skipped.length ? `\n⚠️ ${skipped.length} 件は設定できませんでした（家族のだれかが自分のカレンダーとして登録しています）。` : '',
    ].join('\n'),
  );
}

// ───────────── 今日の予定 ─────────────

async function showSchedule(env: Env, i: Interaction, reply: Reply) {
  const dateInput = getOption(i, '日付');
  const day = dateInput ? parseDate(dateInput, env.TIMEZONE) : todayYMD(env.TIMEZONE);
  if (!day) return reply('⚠️ 日付が読み取れませんでした。「明日」「9/25」「2026-09-25」のように入力してください。');

  const targetId = getOption(i, 'メンバー');
  let members: Member[] = await listMembers(env);
  if (targetId) {
    members = members.filter((m) => m.user_id === targetId);
    if (members.length === 0) return reply('そのメンバーはカレンダーを登録していません。');
  }

  const [first, ...rest] = await buildScheduleMessages(env, members, day);
  await reply({ content: '', embeds: first, components: [] });
  for (const embeds of rest) await followup(env.DISCORD_APPLICATION_ID, i.token, { embeds, flags: EPHEMERAL });
}

// ───────────── 質問（AIコンシェルジュ） ─────────────

/** `/質問` は `自分だけ` を指定しない限りチャンネルの全員に見える */
export function isPublicQuestion(i: Interaction): boolean {
  return i.data?.name === '質問' && getOption<boolean>(i, '自分だけ') !== true;
}

/** 予定の一覧の表示で、カレンダーを読む回数の上限（回答を作るときの上限とは別に数える） */
const SCHEDULE_MCP_CALLS = 10;

async function askQuestion(env: Env, i: Interaction, reply: Reply) {
  const question = getOption(i, '内容')!.trim();
  const name = displayName(i);
  let result;
  try {
    result = await askConcierge(env, { id: i.member!.user.id, name }, question);
  } catch (e) {
    if (e instanceof ConciergeLimitError) return reply(`⚠️ ${e.message}`);
    throw e;
  }

  const quoted = question.length > 200 ? question.slice(0, 200) + '…' : question;
  const header = `💬 **${name}** さんの質問：${quoted}`;
  const warning = [result.calendarError, result.warning].map((w) => (w ? `\n-# ⚠️ ${w}` : '')).join('');
  const flags = isPublicQuestion(i) ? 0 : EPHEMERAL;

  // 予定の一覧：#📅-家族の予定 と同じ表示
  if (result.kind === 'schedule') {
    const messages = groupEmbeds(await buildScheduleEmbeds(env, result.members, result.days, new Date(), createMcpReader(SCHEDULE_MCP_CALLS)));
    await reply({ content: `${header}\n\n${result.intro}${warning}`, embeds: messages[0] ?? [], components: [] });
    for (const embeds of messages.slice(1)) await followup(env.DISCORD_APPLICATION_ID, i.token, { embeds, flags });
    return;
  }

  // 通常の回答。おたよりを根拠にした場合は、スレッドとドライブへのリンクを添える
  const sources = result.sources.length
    ? '\n\n📎 **出典**\n' +
      result.sources
        .map((s) => `・${s.title}（${s.posted}投稿）｜[スレッド](<${s.threadUrl}>)｜[ドライブ](<${s.driveUrl}>)`)
        .join('\n')
    : '';
  const [first, ...rest] = chunkText(`${header}\n\n${result.answer}${sources}${warning}`);
  await reply(first);
  for (const c of rest) await followup(env.DISCORD_APPLICATION_ID, i.token, { content: c, flags });
}

// ───────────── 予定追加 ─────────────

/** 追加先の既定：予定の変更ができるカレンダーのうち、メインカレンダー（ID がメールアドレス）を優先 */
function defaultTarget(calendars: CalendarReg[]): CalendarReg | undefined {
  const writable = calendars.filter(canWrite);
  return writable.find((c) => !isSubCalendarId(c.source)) ?? writable[0] ?? calendars.find((c) => c.kind === 'google');
}

async function addEvent(env: Env, i: Interaction, reply: Reply) {
  const mine = await getMemberCalendars(env, i.member!.user.id);
  if (mine.length === 0) return reply('先に `/カレンダー登録` でカレンダーを登録してください。');

  const chosen = getOption(i, 'カレンダー');
  const target = chosen ? mine.find((c) => String(c.id) === chosen || c.label === chosen) : defaultTarget(mine);
  if (!target) {
    return reply(
      chosen
        ? '⚠️ そのカレンダーは見つかりませんでした。「カレンダー」欄は候補から選んでください。'
        : 'iCal URL で登録したカレンダーには予定を追加できません。Google カレンダーを共有して登録してください。',
    );
  }
  if (target.kind !== 'google') return reply('iCal URL で登録したカレンダーには予定を追加できません。');

  const tz = env.TIMEZONE;
  const title = getOption(i, 'タイトル')!.trim();
  const day = parseDate(getOption(i, '日付')!, tz);
  if (!day) return reply('⚠️ 日付が読み取れませんでした。「明日」「9/25」「2026-09-25」のように入力してください。');

  const startInput = getOption(i, '開始');
  const endInput = getOption(i, '終了');
  const location = getOption(i, '場所')?.trim() || undefined;

  let event: NewEvent;
  let label: string;
  if (!startInput) {
    if (endInput) return reply('⚠️ 終了時刻を指定するときは開始時刻も入力してください。');
    event = { summary: title, location, start: { date: ymdString(day) }, end: { date: ymdString(addDays(day, 1)) } };
    label = `${formatDayLabel(day)} 終日`;
  } else {
    const start = parseTime(startInput);
    if (!start) return reply('⚠️ 開始時刻が読み取れませんでした。「15:00」「15時半」のように入力してください。');
    let end = addMinutes(day, start, 60);
    if (endInput) {
      const e = parseTime(endInput);
      if (!e) return reply('⚠️ 終了時刻が読み取れませんでした。「16:00」のように入力してください。');
      // 終了が開始より前なら日付をまたぐ予定とみなす
      const crosses = e.h * 60 + e.m <= start.h * 60 + start.m;
      end = { ymd: crosses ? addDays(day, 1) : day, hm: e };
    }
    event = {
      summary: title,
      location,
      start: { dateTime: localDateTimeString(day, start), timeZone: tz },
      end: { dateTime: localDateTimeString(end.ymd, end.hm), timeZone: tz },
    };
    const hm = (x: { h: number; m: number }) => `${x.h}:${String(x.m).padStart(2, '0')}`;
    label = `${formatDayLabel(day)} ${hm(start)}〜${hm(end.hm)}`;
  }

  try {
    const created = await insertEvent(env, target.source, event);
    const where = mine.length > 1 ? `\n追加先：${target.label}` : '';
    return reply(
      `✅ 予定を追加しました\n**${title}**　${label}${location ? `　📍${location}` : ''}${where}\n[Google カレンダーで開く](<${created.htmlLink}>)`,
    );
  } catch (e) {
    if (e instanceof GoogleApiError && (e.status === 403 || e.status === 404)) {
      return reply(
        `⚠️ 「${target.label}」に予定を追加する権限がありません。Google カレンダーの共有設定で、権限を「予定の変更」にしてください。`,
      );
    }
    throw e;
  }
}

// ───────────── おたより → お知らせに投稿 ─────────────

const ANNOUNCE_MODAL = 'otayori-announce-modal:';
const ANNOUNCE_COMMENT = 'comment';

/**
 * おたより返信の「📢 お知らせに投稿」ボタン。ひとことコメントの入力フォームを開く（3秒以内にそのまま応答する）。
 * すでに投稿済み・まだ読み取り中なら、押した人にだけ理由を表示する
 */
export async function announceButtonResponse(env: Env, attachmentId: string): Promise<unknown> {
  const notice = (content: string) => ({ type: ResponseType.MESSAGE, data: { content, flags: EPHEMERAL, allowed_mentions: { parse: [] } } });
  const row = await getAnnounceState(env, attachmentId);
  if (!row || row.status !== 'done') return notice('⚠️ このおたよりは見つからないか、まだ読み取りが終わっていません。');
  if (row.announced_message_id) return notice(alreadyAnnounced(env, row.announced_message_id, row.announced_by));
  return {
    type: ResponseType.MODAL,
    data: {
      custom_id: ANNOUNCE_MODAL + attachmentId,
      title: '📢 お知らせに投稿',
      components: [
        {
          type: 1,
          components: [
            {
              type: 4,
              custom_id: ANNOUNCE_COMMENT,
              label: 'ひとことコメント（空欄でも投稿できます）',
              style: 1,
              placeholder: '例）保育園の10月のおたよりです',
              required: false,
              max_length: 200,
            },
          ],
        },
      ],
    },
  };
}

function alreadyAnnounced(env: Env, messageId: string, by: string | null): string {
  const link = messageId === 'posting' ? '' : `\n[お知らせを見る](<${announcedUrl(env, messageId)}>)`;
  return `このおたよりは${by ? ` ${by} さんが` : ''}すでにお知らせに投稿しています。${link}`;
}

/** 入力フォーム（モーダル）が送信されたとき（「考え中…」を返したあとに実行し、結果で差し替える） */
export async function handleModal(env: Env, i: Interaction): Promise<void> {
  const reply = makeReply(env, i);
  const customId = i.data?.custom_id ?? '';
  await withErrors(reply, async () => {
    if (!customId.startsWith(ANNOUNCE_MODAL)) return reply('不明な操作です。');
    const comment = (modalValue(i, ANNOUNCE_COMMENT) ?? '').trim();
    const result = await announceOtayori(env, customId.slice(ANNOUNCE_MODAL.length), comment, displayName(i));
    if (!result.ok) {
      if (result.reason === 'not-found') return reply('⚠️ このおたよりは見つかりませんでした。');
      return reply(alreadyAnnounced(env, result.messageId, result.by));
    }
    return reply(
      `✅ お知らせに投稿しました。[お知らせを見る](<${result.messageUrl}>)` +
        (result.fileAttached ? '' : '\n-# ファイルは添付できなかったため、ドライブへのリンクだけを載せています。'),
    );
  });
}

// ───────────── おたより → カレンダー追加（Phase 7） ─────────────

/** おたより返信の「📅 カレンダーに追加」ボタン。予定候補が複数なら選択メニューを、1件だけならカレンダー選択に直接進む */
async function otayoriAddStart(env: Env, i: Interaction, reply: Reply, attachmentId: string) {
  const events = await eventsForAttachment(env, attachmentId);
  if (events.length === 0) {
    return reply('⚠️ この投稿からは日付が読み取れませんでした。');
  }
  if (events.length === 1) {
    return calendarSelectStep(env, i, reply, events[0].id);
  }
  const options: SelectOption[] = events.map((e) => ({
    label: `${formatDayLabel(ymdFromString(e.event_date))} ${e.title}`,
    value: String(e.id),
    description: e.kind,
  }));
  return reply({
    content: 'このおたよりには複数の日付候補があります。カレンダーに追加するものを選んでください。',
    components: [selectMenu('otayori-event-select', '追加する予定を選ぶ', options, 1)],
  });
}

async function otayoriEventSelected(env: Env, i: Interaction, reply: Reply) {
  const eventId = Number(i.data?.values?.[0]);
  return calendarSelectStep(env, i, reply, eventId);
}

/** 予定候補が決まったら、押した本人の登録カレンダー（予定の変更ができるもの）から選んでもらう */
async function calendarSelectStep(env: Env, i: Interaction, reply: Reply, eventId: number) {
  const event = await getOtayoriEvent(env, eventId);
  if (!event) return reply('⚠️ この予定候補は見つかりませんでした。');

  const mine = (await getMemberCalendars(env, i.member!.user.id)).filter(canWrite);
  if (mine.length === 0) {
    return reply('先に `/カレンダー登録` で、予定を追加できるカレンダー（権限「予定の変更」）を登録してください。');
  }

  const options: SelectOption[] = mine.map((c) => ({ label: c.label, value: String(c.id), description: c.source }));
  return reply({
    content: `「**${event.title}**」（${formatDayLabel(ymdFromString(event.event_date))}・${event.kind}）を追加するカレンダーを選んでください。`,
    components: [selectMenu(`otayori-cal:${eventId}`, '追加先のカレンダーを選ぶ', options, 1)],
  });
}

async function otayoriCalendarSelected(env: Env, i: Interaction, reply: Reply, eventId: number) {
  const event = await getOtayoriEvent(env, eventId);
  if (!event) return reply('⚠️ この予定候補は見つかりませんでした。');

  const calId = Number(i.data?.values?.[0]);
  const mine = await getMemberCalendars(env, i.member!.user.id);
  const target = mine.find((c) => c.id === calId && canWrite(c));
  if (!target) return reply('⚠️ そのカレンダーは見つかりませんでした。登録内容が変わっていないか確認してください。');

  const day = ymdFromString(event.event_date);
  const threadUrl = `https://discord.com/channels/${env.GUILD_ID}/${event.thread_id}`;
  const newEvent: NewEvent = {
    summary: event.title,
    start: { date: event.event_date },
    end: { date: ymdString(addDays(day, 1)) },
    description: `📎 おたより「${event.file_title}」より追加\n${threadUrl}`,
  };

  try {
    const created = await insertEvent(env, target.source, newEvent);
    return reply(
      `✅ 予定を追加しました\n**${event.title}**　${formatDayLabel(day)} 終日\n追加先：${target.label}\n[Google カレンダーで開く](<${created.htmlLink}>)\n📎 元のおたより：[スレッドを見る](<${threadUrl}>)`,
    );
  } catch (e) {
    if (e instanceof GoogleApiError && (e.status === 403 || e.status === 404)) {
      return reply(
        `⚠️ 「${target.label}」に予定を追加する権限がありません。Google カレンダーの共有設定で、権限を「予定の変更」にしてください。`,
      );
    }
    throw e;
  }
}
