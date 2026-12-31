import type { Env } from './types';
import { EPHEMERAL, InteractionType, ResponseType, json, postWebhook, verifyRequest, type Interaction } from './discord';
import { announceButtonResponse, autocompleteChoices, handleCommand, handleComponent, handleModal, isPublicQuestion } from './commands';
import { listMembers } from './db';
import { buildScheduleMessages } from './schedule';
import { homePage, privacyPage } from './pages';
import { purgeConciergeLog } from './concierge';
import { pollOtayori } from './otayori';
import { pollBills } from './bills';
import { pollMedical } from './medical';
import { scheduledTargetDay } from './time';

/** 予定の自動投稿（UTC。日本時間 20:00 と 7:00。wrangler.toml の crons と同じ文字列にする） */
const DAILY_CRON = '0 11,22 * * *';
/** おたより・請求書・医療費の確認（それぞれ5分おき。wrangler.toml の crons と同じ文字列にする） */
const POLL_CRON = '0,2,4,5,7,9,10,12,14,15,17,19,20,22,24,25,27,29,30,32,34,35,37,39,40,42,44,45,47,49,50,52,54,55,57,59 * * * *';

/** チャンネルIDが入っているか（空や、見本の「YOUR_〜」のままなら、その機能は使わない） */
const isChannelSet = (id: string | undefined) => /^\d+$/.test(id ?? '');

/**
 * 実行予定時刻の「分」を5で割った余りで、確認する機能を1つだけ選ぶ（0：おたより、2：請求書、4：医療費）。
 * 無料プランの上限（外部通信50回・CPU 10ミリ秒）があるので、1回の実行で複数の機能を動かさない
 */
async function runPoll(env: Env, scheduledTime: number): Promise<void> {
  const minute = new Date(scheduledTime).getUTCMinutes();
  switch (minute % 5) {
    case 0:
      return isChannelSet(env.OTAYORI_CHANNEL_ID) ? pollOtayori(env) : undefined;
    case 2:
      return isChannelSet(env.BILLS_CHANNEL_ID) ? pollBills(env) : undefined;
    case 4:
      return isChannelSet(env.MEDICAL_CHANNEL_ID) ? pollMedical(env) : undefined;
    default:
      console.error(`cron: 担当する処理がない時刻です（${minute}分）`);
  }
}

/** AIコンシェルジュの古い記録を消す。失敗してもログに残すだけで、予定の投稿は続ける */
async function purgeOldLogs(env: Env): Promise<void> {
  try {
    const count = await purgeConciergeLog(env);
    if (count > 0) console.log(`concierge: 古い質問と回答の本文を消しました（${count}件）`);
  } catch (e) {
    console.error('concierge: 古い質問と回答の本文を消せませんでした', e);
  }
}

/** 予定の自動投稿。朝は今日の予定、夜は明日の予定 */
async function postDailySchedule(env: Env, scheduledTime: number): Promise<void> {
  const members = await listMembers(env);
  if (members.length === 0) return;
  const at = new Date(scheduledTime);
  const messages = await buildScheduleMessages(env, members, scheduledTargetDay(at, env.TIMEZONE), at);
  for (const embeds of messages) {
    await postWebhook(env.DISCORD_WEBHOOK_URL, { username: '家族の予定', embeds });
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method === 'GET') {
      const html = (body: string) => new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });
      const { pathname } = new URL(request.url);
      if (pathname === '/') return html(homePage());
      if (pathname === '/privacy') return html(privacyPage());
      return new Response('Not Found', { status: 404 });
    }
    if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });

    const body = await verifyRequest(request, env.DISCORD_PUBLIC_KEY);
    if (body === null) return new Response('invalid request signature', { status: 401 });

    const interaction = JSON.parse(body) as Interaction;
    if (interaction.type === InteractionType.PING) return json({ type: ResponseType.PONG });

    if (interaction.guild_id !== env.GUILD_ID || !interaction.member) {
      return json({ type: ResponseType.MESSAGE, data: { content: 'このサーバーでは使えません。', flags: EPHEMERAL } });
    }

    switch (interaction.type) {
      case InteractionType.APPLICATION_COMMAND:
        // Discord は3秒以内の応答を求めるので、先に「考え中…」を返して処理は後で行う
        ctx.waitUntil(handleCommand(env, interaction));
        // `/質問` の回答はチャンネルの全員に見せる。それ以外のコマンドは本人にだけ表示
        return json({ type: ResponseType.DEFERRED_MESSAGE, data: { flags: isPublicQuestion(interaction) ? 0 : EPHEMERAL } });
      case InteractionType.MESSAGE_COMPONENT: {
        // 「📢 お知らせに投稿」ボタンは、コメントの入力フォームをその場で開く
        const announce = interaction.data?.custom_id?.match(/^otayori-announce:(.+)$/);
        if (announce) return json(await announceButtonResponse(env, announce[1]));
        ctx.waitUntil(handleComponent(env, interaction));
        // おたより返信の「カレンダーに追加」ボタンは公開メッセージ上にあるため、押した人にだけ見える新しいメッセージで応答する
        const startsFlow = interaction.data?.custom_id?.startsWith('otayori-add:');
        return json(
          startsFlow
            ? { type: ResponseType.DEFERRED_MESSAGE, data: { flags: EPHEMERAL } }
            : { type: ResponseType.DEFERRED_UPDATE },
        );
      }
      case InteractionType.MODAL_SUBMIT:
        ctx.waitUntil(handleModal(env, interaction));
        return json({ type: ResponseType.DEFERRED_MESSAGE, data: { flags: EPHEMERAL } });
      case InteractionType.AUTOCOMPLETE:
        return json({ type: ResponseType.AUTOCOMPLETE_RESULT, data: { choices: await autocompleteChoices(env, interaction) } });
    }

    return new Response('unsupported interaction', { status: 400 });
  },

  /** 定期実行（wrangler.toml の crons で設定） */
  async scheduled(controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    switch (controller.cron) {
      case DAILY_CRON:
        // 投稿の成否やメンバーの有無に関係なく消えるように、先に消す
        await purgeOldLogs(env);
        if (env.DAILY_POST === 'off') return;
        return postDailySchedule(env, controller.scheduledTime);
      case POLL_CRON:
        return runPoll(env, controller.scheduledTime);
      default:
        console.error(`cron: 想定していない Cron です（${controller.cron}）。src/index.ts と wrangler.toml の設定を合わせてください`);
    }
  },
} satisfies ExportedHandler<Env>;
