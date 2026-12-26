import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import type { SNSEvent } from 'aws-lambda';
import { toDiscordPayload } from './format.js';

export interface HandlerDeps {
  getWebhookUrl: () => Promise<string>;
  post: typeof fetch;
  /** 429 のあと待つ。試験で差し替える */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * 429 のときに待つ上限。Lambda の timeout は 10 秒なので、待って送り直しても収まる長さにする。
 * これより長く待てと言われたら、待たずに失敗させて Lambda の非同期の再試行に任せる
 */
const MAX_RETRY_WAIT_MS = 5000;

/** Discord の 429 の待ち時間（ms）。本文の retry_after（秒）→ Retry-After の見出し（秒）→ 1 秒の順 */
async function retryAfterMs(res: Response): Promise<number> {
  const text = await res.text().catch(() => '');
  try {
    const seconds = (JSON.parse(text) as { retry_after?: unknown }).retry_after;
    if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0) {
      return Math.ceil(seconds * 1000);
    }
  } catch {
    // 本文が JSON でなければ見出しを見る
  }
  const header = Number(res.headers.get('retry-after'));
  if (res.headers.has('retry-after') && Number.isFinite(header) && header >= 0) {
    return Math.ceil(header * 1000);
  }
  return 1000;
}

export function createHandler(deps: HandlerDeps): (event: SNSEvent) => Promise<void> {
  let webhookUrl: string | undefined;

  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  return async (event) => {
    for (const record of event.Records) {
      const payload = toDiscordPayload(record.Sns.Message);
      if (payload === null) {
        console.log(`MessageId=${record.Sns.MessageId} 送らない`);
        continue;
      }
      webhookUrl ??= await deps.getWebhookUrl();
      const send = (url: string) =>
        deps.post(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
      let res = await send(webhookUrl);
      // アラームが同時に何本も鳴ると 429 になりやすい。言われた時間だけ待って 1 回だけ送り直す
      if (res.status === 429) {
        const wait = await retryAfterMs(res.clone());
        if (wait <= MAX_RETRY_WAIT_MS) {
          console.warn(`Discord が 429 を返したので ${wait}ms 待って送り直す`);
          await sleep(wait);
          res = await send(webhookUrl);
        }
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        console.error(`Discord への送信に失敗した: status=${res.status} body=${text.slice(0, 500)}`);
        if (res.status === 401 || res.status === 404) webhookUrl = undefined;
        throw new Error(`Discord への送信に失敗した: ${res.status}`);
      }
    }
  };
}

const ssm = new SSMClient({});

async function getWebhookUrlFromSsm(): Promise<string> {
  const name = process.env.WEBHOOK_URL_PARAMETER_NAME;
  if (!name) throw new Error('WEBHOOK_URL_PARAMETER_NAME が未設定');
  const out = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
  const value = out.Parameter?.Value;
  if (!value) throw new Error(`SSM パラメータが空: ${name}`);
  return value;
}

export const handler = createHandler({ getWebhookUrl: getWebhookUrlFromSsm, post: fetch });
