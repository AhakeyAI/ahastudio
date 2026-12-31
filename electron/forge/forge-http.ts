import { createHash } from 'node:crypto';
import { ForgeError, type ForgeCredential } from './forge-types.js';

/**
 * Like `fetch` with `redirect: 'manual'`: a redirect must come back as its 3xx response with
 * `location`. Following it inside the transport would carry `Authorization` to another host.
 */
export type ForgeFetch = (url: string, init: {
  method: string; headers: Record<string, string>; body?: string; signal: AbortSignal;
}) => Promise<Response>;

const TIMEOUT_MS = 20_000;
const MAX_BYTES = 8 * 1024 * 1024;
/** A log is read to its end but only this much of the end is kept. */
const TAIL_BYTES = 2 * 1024 * 1024;
const MAX_TAIL_READ = 128 * 1024 * 1024;
const TAIL_TIMEOUT_MS = 60_000;
const MAX_REDIRECTS = 3;
const MAX_CACHED = 100;
const MAX_CACHED_CHARS = 256 * 1024;
const DEFAULT_BACKOFF_MS = 60_000;

const SOURCE_LABEL = {
  app: '应用内保存的 Token', GH_TOKEN: '环境变量 GH_TOKEN', GITHUB_TOKEN: '环境变量 GITHUB_TOKEN', gh: 'gh 登录',
} as const;

export interface ForgeRequest {
  url: string;
  credential: ForgeCredential;
  method?: 'GET' | 'POST';
  body?: unknown;
  signal?: AbortSignal;
}

export class ForgeHttp {
  private readonly etags = new Map<string, { etag: string; text: string }>();
  private readonly blocked = new Map<string, number>();

  constructor(private readonly fetch: ForgeFetch, private readonly options: { now?: () => number; timeoutMs?: number } = {}) {}

  async json<T>(request: ForgeRequest): Promise<T> {
    const text = await this.text(request);
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ForgeError('bad_response', 'GitHub 返回了无法识别的内容');
    }
  }

  /** The end of a large text. Never cached: its address expires. */
  tail(request: ForgeRequest): Promise<{ text: string; cut: boolean }> {
    return this.read(request, readTail, TAIL_TIMEOUT_MS);
  }

  private text(request: ForgeRequest): Promise<string> {
    return this.read(request, readText, TIMEOUT_MS, true);
  }

  private read(request: ForgeRequest, body: typeof readText, timeoutMs: number, cache: true): Promise<string>;
  private read<T>(request: ForgeRequest, body: (response: Response) => Promise<T>, timeoutMs: number): Promise<T>;
  private async read<T>(request: ForgeRequest, readBody: (response: Response) => Promise<T>, timeoutMs: number, cache = false): Promise<T | string> {
    const { credential, method = 'GET' } = request;
    const account = createHash('sha256').update(credential.token).digest('hex');
    const bucket = `${account}:${new URL(request.url).pathname === '/graphql' ? 'graphql' : 'core'}`;
    const now = this.options.now ?? Date.now;
    const retryAt = Math.max(this.blocked.get(account) ?? 0, this.blocked.get(bucket) ?? 0);
    if (retryAt > now()) throw rateLimited(retryAt);

    const cacheKey = `${account}:${request.url}`;
    const cached = cache && method === 'GET' ? this.etags.get(cacheKey) : undefined;
    const body = request.body === undefined ? undefined : JSON.stringify(request.body);
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'user-agent': 'AhaStudio',
      'x-github-api-version': '2022-11-28',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(cached ? { 'if-none-match': cached.etag } : {}),
    };
    const timeout = AbortSignal.timeout(this.options.timeoutMs ?? timeoutMs);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
    try {
      const response = await this.send(request.url, { method, headers, signal, ...(body === undefined ? {} : { body }) }, credential);
      const limitedUntil = this.noteLimits(response, account, bucket, now());
      if (response.status === 304 && cached) {
        this.remember(cacheKey, cached);
        return cached.text;
      }
      if (!response.ok) {
        const text = await readText(response);
        // A secondary limit may say nothing but its sentence: back off all the same.
        let until = limitedUntil;
        if (!until && response.status === 403 && /secondary rate limit/i.test(text)) this.blocked.set(account, until = now() + DEFAULT_BACKOFF_MS);
        throw failure(response, text, credential, until);
      }
      const content = await readBody(response);
      const etag = response.headers.get('etag');
      if (cache && method === 'GET' && etag && typeof content === 'string' && content.length <= MAX_CACHED_CHARS) this.remember(cacheKey, { etag, text: content });
      return content;
    } catch (error) {
      if (request.signal?.aborted) throw new ForgeError('cancelled', '已取消');
      if (error instanceof ForgeError) throw error;
      if (timeout.aborted) throw new ForgeError('timeout', '连接 GitHub 超时');
      throw new ForgeError('offline', '无法连接 GitHub，请检查网络或代理');
    }
  }

  private async send(start: string, init: Parameters<ForgeFetch>[1], credential: ForgeCredential): Promise<Response> {
    const origin = new URL(start).origin;
    let url = start;
    let authorized = true;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = await this.fetch(url, {
        ...init,
        headers: authorized ? { ...init.headers, authorization: `Bearer ${credential.token}` } : init.headers,
      });
      const location = response.headers.get('location');
      if (![301, 302, 303, 307, 308].includes(response.status) || !location) return response;
      void response.body?.cancel().catch(() => {});
      const next = new URL(location, url);
      // A write is never replayed at an address the host chose.
      if (init.method !== 'GET' || next.protocol !== 'https:') throw new ForgeError('bad_response', 'GitHub 返回了不支持的跳转');
      // Once another host has been involved, the credential stays off for the rest of the chain.
      authorized &&= next.origin === origin;
      url = next.href;
    }
    throw new ForgeError('bad_response', 'GitHub 跳转次数过多');
  }

  /** Records how long the host asked to be left alone; returns that time when this response was refused for it. */
  private noteLimits(response: Response, account: string, bucket: string, now: number): number | null {
    const refused = response.status === 403 || response.status === 429;
    // Seconds, or the date HTTP also allows.
    const after = response.headers.get('retry-after') ?? '';
    const retryAfter = /^\s*\d+\s*$/.test(after) ? now + Number(after) * 1000 : Date.parse(after);
    if (refused && retryAfter > now) {
      this.blocked.set(account, retryAfter);
      return retryAfter;
    }
    if (response.headers.get('x-ratelimit-remaining') === '0') {
      const reset = Number(response.headers.get('x-ratelimit-reset')) * 1000;
      const until = reset > now ? reset : refused ? now + DEFAULT_BACKOFF_MS : 0;
      if (until) this.blocked.set(bucket, until);
      return refused ? until : null;
    }
    if (response.status !== 429) return null;
    this.blocked.set(account, now + DEFAULT_BACKOFF_MS);
    return now + DEFAULT_BACKOFF_MS;
  }

  private remember(key: string, entry: { etag: string; text: string }): void {
    this.etags.delete(key);
    this.etags.set(key, entry);
    if (this.etags.size > MAX_CACHED) this.etags.delete(this.etags.keys().next().value!);
  }
}

export function rateLimited(retryAt?: number): ForgeError {
  return new ForgeError('rate_limited', 'GitHub 请求过于频繁，稍后会恢复', retryAt ? { retryAt } : {});
}

async function readText(response: Response): Promise<string> {
  if (!response.body) return '';
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  // Leaving the loop early cancels the stream, which closes the connection.
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    bytes += chunk.byteLength;
    if (bytes > MAX_BYTES) throw new ForgeError('bad_response', 'GitHub 返回的内容过大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readTail(response: Response): Promise<{ text: string; cut: boolean }> {
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let total = 0;
  for await (const chunk of (response.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength;
    if (total > MAX_TAIL_READ) throw new ForgeError('bad_response', '日志过大');
    chunks.push(chunk);
    kept += chunk.byteLength;
    while (kept - chunks[0].byteLength >= TAIL_BYTES) kept -= chunks.shift()!.byteLength;
  }
  return { text: Buffer.concat(chunks).toString('utf8'), cut: kept < total };
}

/** Says what GitHub refused in our own words; its response is never quoted. */
function rejection(text: string): string {
  if (/No commits between/i.test(text)) return '目标分支已经包含这些提交，没有可以提交的内容';
  if (/pull request already exists/i.test(text)) return '这个分支已经有一个打开的 PR';
  if (/draft pull requests are not supported/i.test(text)) return '这个仓库不支持草稿 PR，请取消「草稿」后重试';
  if (/"field":\s*"base"/i.test(text)) return '目标分支不存在或不可用';
  if (/"field":\s*"head"/i.test(text)) return 'GitHub 上找不到要提交的分支';
  return 'GitHub 拒绝了请求（422）';
}

function failure(response: Response, text: string, { source }: ForgeCredential, limitedUntil: number | null): ForgeError {
  const { status } = response;
  if (status === 401) return new ForgeError('unauthorized', `${SOURCE_LABEL[source]} 已失效或被撤销，请更新后重试`, { source });
  if (limitedUntil) return rateLimited(limitedUntil);
  const sso = response.headers.get('x-github-sso');
  if (status === 403 && sso) {
    const url = /url=(https:\/\/github\.com\/[^\s;,]+)/.exec(sso)?.[1];
    return new ForgeError('sso_required', '该组织要求先为这个凭据授权 SAML 单点登录', { source, ...(url ? { url } : {}) });
  }
  if (status === 403) return new ForgeError('forbidden', '当前凭据没有读取该内容的权限', { source });
  if (status === 404) return new ForgeError('not_found', '仓库不存在，或当前凭据无权访问', { source });
  if (status === 422) return new ForgeError('rejected', rejection(text));
  if (status >= 500) return new ForgeError('server_error', `GitHub 暂时不可用（${status}）`);
  return new ForgeError('bad_response', `GitHub 拒绝了请求（${status}）`);
}
