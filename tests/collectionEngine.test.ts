import { describe, expect, it } from 'vitest';
import type { DouyinLinkResolver } from '../src/infrastructure/douyin/linkResolver';
import type { XingtuGateway } from '../src/infrastructure/xingtu/gateway';
import type { ApplicationRepository } from '../src/infrastructure/storage/repositories';
import { CollectionEngine } from '../src/modules/collection/engine';
import type {
  AccountStatus,
  AccountSummary,
  AppEvent,
  CollectionItem,
  CollectionJob,
  CollectionSettings,
  CollectionSnapshot,
  ItemStatus,
  JobStatus,
} from '../src/shared/domain';

const waitFor = async (predicate: () => boolean, timeout = 1_000): Promise<void> => {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error('等待状态变更超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const settings: CollectionSettings = {
  filename: 'data.xlsx',
  directory: '',
  fields: [],
  accountMode: 'round-robin',
  singleAccountId: null,
  concurrency: 1,
};

const account: AccountSummary = {
  id: 'account-1',
  remark: '测试账号',
  nickname: 'tester',
  grade: 1,
  status: 'healthy',
  quota: { used: 0, limit: 5, reserved: 0, date: '2026-07-19' },
  lastCheckedAt: null,
  cookiePreview: '已安全保存',
};

class MemoryRepository {
  readonly snapshots: Array<Omit<CollectionSnapshot, 'createdAt'>> = [];
  readonly consumedByAccount = new Map<string, number>();
  consumed = 0;
  accounts: AccountSummary[];
  job: CollectionJob;
  items: CollectionItem[];

  constructor(itemCount: number, accounts: AccountSummary[] = [{ ...account, quota: { ...account.quota } }]) {
    this.accounts = accounts.map((entry) => ({ ...entry, quota: { ...entry.quota } }));
    this.job = {
      id: 'job-1',
      name: '测试任务',
      status: 'idle',
      total: itemCount,
      processed: 0,
      succeeded: 0,
      partial: 0,
      failed: 0,
      startedAt: null,
      finishedAt: null,
      speedPerMinute: 0,
    };
    this.items = Array.from({ length: itemCount }, (_, index) => ({
      id: `item-${index + 1}`,
      jobId: this.job.id,
      sourceUrl: `https://www.xingtu.cn/author/${index + 1}`,
      sourceType: 'xingtu' as const,
      authorId: `author-${index + 1}`,
      nickname: '',
      fans: '',
      status: 'pending' as const,
      accountRemark: '',
      collectedAt: null,
      errors: [],
    }));
  }

  getSettings(): CollectionSettings {
    return settings;
  }

  listAccounts(): AccountSummary[] {
    return this.accounts.map((entry) => ({ ...entry, quota: { ...entry.quota } }));
  }

  updateAccountHealth(id: string, details: { nickname: string; grade: number; status: AccountStatus }): AccountSummary {
    const found = this.accounts.find((entry) => entry.id === id);
    if (!found) throw new Error('账号不存在');
    found.status = details.status;
    if (details.nickname) found.nickname = details.nickname;
    if (details.grade) found.grade = details.grade;
    return { ...found, quota: { ...found.quota } };
  }

  incrementAccountUsage(accountId: string): void {
    this.consumed += 1;
    this.consumedByAccount.set(accountId, (this.consumedByAccount.get(accountId) ?? 0) + 1);
  }

  updateJobStatus(_id: string, status: JobStatus): CollectionJob {
    this.job.status = status;
    if (status === 'running') this.job.startedAt ??= new Date().toISOString();
    if (['completed', 'failed', 'cancelled'].includes(status)) this.job.finishedAt = new Date().toISOString();
    this.refreshCounters();
    return this.job;
  }

  getJob(): CollectionJob {
    return { ...this.job };
  }

  listCollectionItems(): CollectionItem[] {
    return this.items.map((item) => ({ ...item, errors: [...item.errors] }));
  }

  updateCollectionItem(id: string, patch: Partial<CollectionItem>): CollectionItem {
    const item = this.items.find((entry) => entry.id === id);
    if (!item) throw new Error('采集项不存在');
    Object.assign(item, patch);
    this.refreshCounters();
    return { ...item, errors: [...item.errors] };
  }

  getAccountCookies(accountId: string): string {
    return `session=${accountId}`;
  }

  saveSnapshot(snapshot: Omit<CollectionSnapshot, 'createdAt'>): void {
    this.snapshots.push(snapshot);
  }

  private refreshCounters(): void {
    const terminal: ItemStatus[] = ['ok', 'partial', 'failed', 'cancelled'];
    this.job.total = this.items.length;
    this.job.processed = this.items.filter((item) => terminal.includes(item.status)).length;
    this.job.succeeded = this.items.filter((item) => item.status === 'ok').length;
    this.job.partial = this.items.filter((item) => item.status === 'partial').length;
    this.job.failed = this.items.filter((item) => item.status === 'failed').length;
  }
}

const directLinkResolver: DouyinLinkResolver = {
  resolve: async (url) => url,
};

const createEngine = (
  repository: MemoryRepository,
  gateway: XingtuGateway,
  events: AppEvent[] = [],
  linkResolver: DouyinLinkResolver = directLinkResolver,
): CollectionEngine =>
  new CollectionEngine(repository as unknown as ApplicationRepository, gateway, linkResolver, (event) => events.push(event));

describe('CollectionEngine', () => {
  it('完成任务后持久化结果、快照和账号配额', async () => {
    const repository = new MemoryRepository(1);
    const gateway: XingtuGateway = {
      checkAccount: async () => ({ nickname: 'tester', grade: 1 }),
      searchAuthor: async () => ({ authorId: 'author-1', nickname: '达人', notRegistered: false }),
      collectAuthor: async () => ({
        status: 'ok',
        data: { 达人昵称: '达人', 粉丝数: 123 },
        errors: [],
      }),
    };
    const engine = createEngine(repository, gateway);

    await engine.start(repository.job.id);
    await waitFor(() => !engine.isRunning());

    expect(repository.job.status).toBe('completed');
    expect(repository.items[0]).toMatchObject({ status: 'ok', nickname: '达人', fans: '123' });
    expect(repository.snapshots).toHaveLength(1);
    expect(repository.consumed).toBe(1);
  });

  it('暂停后不领取下一项，恢复后继续运行', async () => {
    const repository = new MemoryRepository(2);
    let calls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const gateway: XingtuGateway = {
      checkAccount: async () => ({ nickname: 'tester', grade: 1 }),
      searchAuthor: async () => ({ authorId: 'author', nickname: '达人', notRegistered: false }),
      collectAuthor: async () => {
        calls += 1;
        if (calls === 1) await firstGate;
        return { status: 'ok', data: { 达人昵称: `达人${calls}` }, errors: [] };
      },
    };
    const engine = createEngine(repository, gateway);

    await engine.start(repository.job.id);
    await waitFor(() => calls === 1);
    engine.pause(repository.job.id);
    releaseFirst();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(calls).toBe(1);
    expect(repository.job.status).toBe('paused');

    engine.resume(repository.job.id);
    await waitFor(() => !engine.isRunning());
    expect(calls).toBe(2);
    expect(repository.job.status).toBe('completed');
  });

  it('采集抖音短链时先展开为用户主页，再调用星图搜索接口并持久化结果', async () => {
    const repository = new MemoryRepository(1);
    repository.items[0] = {
      ...repository.items[0]!,
      sourceUrl: 'https://v.douyin.com/short-link/',
      sourceType: 'douyin',
      authorId: null,
    };
    const resolvedUrl = 'https://www.douyin.com/user/resolved-user';
    const searchedUrls: string[] = [];
    const gateway: XingtuGateway = {
      checkAccount: async () => ({ nickname: 'tester', grade: 1 }),
      searchAuthor: async (url) => {
        searchedUrls.push(url);
        return { authorId: 'author-resolved', nickname: '短链达人', notRegistered: false };
      },
      collectAuthor: async () => ({ status: 'ok', data: { 达人昵称: '短链达人' }, errors: [] }),
    };
    const linkResolver: DouyinLinkResolver = {
      resolve: async (url) => {
        expect(url).toBe('https://v.douyin.com/short-link/');
        return resolvedUrl;
      },
    };
    const engine = createEngine(repository, gateway, [], linkResolver);

    await engine.start(repository.job.id);
    await waitFor(() => !engine.isRunning());

    expect(searchedUrls).toEqual([resolvedUrl]);
    expect(repository.items[0]).toMatchObject({
      sourceUrl: resolvedUrl,
      authorId: 'author-resolved',
      nickname: '短链达人',
      status: 'ok',
    });
  });

  it('停止任务会中止进行中的请求并保留取消状态', async () => {
    const repository = new MemoryRepository(1);
    let aborted = false;
    const gateway: XingtuGateway = {
      checkAccount: async () => ({ nickname: 'tester', grade: 1 }),
      searchAuthor: async () => ({ authorId: 'author-1', nickname: '达人', notRegistered: false }),
      collectAuthor: async (_authorId, _cookies, _fields, signal) =>
        new Promise((resolve, reject) => {
          signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new DOMException('操作已取消', 'AbortError'));
          }, { once: true });
          void resolve;
        }),
    };
    const engine = createEngine(repository, gateway);

    await engine.start(repository.job.id);
    await waitFor(() => repository.items[0]?.status === 'running');
    engine.stop(repository.job.id);
    await waitFor(() => !engine.isRunning());

    expect(aborted).toBe(true);
    expect(repository.job.status).toBe('cancelled');
    expect(repository.items[0]?.status).toBe('cancelled');
    expect(repository.consumed).toBe(0);
  });

  it('账号登录失效时标记账号 invalid、不扣配额，并自动切换到下一个健康账号', async () => {
    const acc1: AccountSummary = { ...account, id: 'account-1', remark: '失效账号' };
    const acc2: AccountSummary = { ...account, id: 'account-2', remark: '健康账号' };
    const repository = new MemoryRepository(1, [acc1, acc2]);
    const events: AppEvent[] = [];
    const gateway: XingtuGateway = {
      checkAccount: async () => ({ nickname: 'tester', grade: 5 }),
      searchAuthor: async () => ({ authorId: 'author-1', nickname: '达人', notRegistered: false }),
      collectAuthor: async (_authorId, cookies) => {
        if (cookies.includes('account-1')) {
          return {
            status: 'failed',
            data: { authorId: 'author-1' },
            errors: [{ step: 'getAuthorBaseInfo', message: 'getAuthorBaseInfo: 用户未登录(11001)', retryable: false }],
            authExpired: true,
          };
        }
        return {
          status: 'ok',
          data: { 达人昵称: '学长说车', 粉丝数: 597773 },
          errors: [],
        };
      },
    };
    const engine = createEngine(repository, gateway, events);

    await engine.start(repository.job.id);
    await waitFor(() => !engine.isRunning());

    expect(repository.accounts[0]?.status).toBe('invalid');
    expect(repository.accounts[1]?.status).toBe('healthy');
    expect(repository.consumedByAccount.get('account-1') ?? 0).toBe(0);
    expect(repository.consumedByAccount.get('account-2')).toBe(1);
    expect(repository.items[0]).toMatchObject({ status: 'ok', nickname: '学长说车', accountRemark: '健康账号' });
    expect(repository.snapshots).toHaveLength(1);
    expect(events.some((event) => event.type === 'accounts.changed')).toBe(true);
  });

  it('唯一账号登录失效时不写空快照也不扣配额，任务以失败结束', async () => {
    const repository = new MemoryRepository(1);
    const gateway: XingtuGateway = {
      checkAccount: async () => ({ nickname: 'tester', grade: 1 }),
      searchAuthor: async () => ({ authorId: 'author-1', nickname: '达人', notRegistered: false }),
      collectAuthor: async () => ({
        status: 'failed',
        data: { authorId: 'author-1' },
        errors: [{ step: 'getAuthorBaseInfo', message: 'getAuthorBaseInfo: 用户未登录(11001)', retryable: false }],
        authExpired: true,
      }),
    };
    const engine = createEngine(repository, gateway);

    await engine.start(repository.job.id);
    await waitFor(() => !engine.isRunning());

    expect(repository.accounts[0]?.status).toBe('invalid');
    expect(repository.consumed).toBe(0);
    expect(repository.snapshots).toHaveLength(0);
    expect(repository.items[0]?.status).toBe('failed');
    expect(repository.job.status).toBe('failed');
  });

  it('采集全部字段失败时不写空快照也不扣减配额', async () => {
    const repository = new MemoryRepository(1);
    const gateway: XingtuGateway = {
      checkAccount: async () => ({ nickname: 'tester', grade: 5 }),
      searchAuthor: async () => ({ authorId: 'author-1', nickname: '达人', notRegistered: false }),
      collectAuthor: async () => ({
        status: 'failed',
        data: { authorId: 'author-1', 采集错误: 'getAuthorBaseInfo: 失败' },
        errors: [{ step: 'getAuthorBaseInfo', message: 'getAuthorBaseInfo: 失败', retryable: true }],
      }),
    };
    const engine = createEngine(repository, gateway);

    await engine.start(repository.job.id);
    await waitFor(() => !engine.isRunning());

    expect(repository.consumed).toBe(0);
    expect(repository.snapshots).toHaveLength(0);
    expect(repository.items[0]?.status).toBe('failed');
    expect(repository.items[0]?.errors[0]?.message).toContain('getAuthorBaseInfo');
  });

  it('触发风控限制时标记账号 limited 并切换下一个健康账号重试', async () => {
    const acc1: AccountSummary = { ...account, id: 'account-1', remark: '风控账号' };
    const acc2: AccountSummary = { ...account, id: 'account-2', remark: '备用账号' };
    const repository = new MemoryRepository(1, [acc1, acc2]);
    const gateway: XingtuGateway = {
      checkAccount: async () => ({ nickname: 'tester', grade: 5 }),
      searchAuthor: async () => ({ authorId: 'author-1', nickname: '达人', notRegistered: false }),
      collectAuthor: async (_authorId, cookies) => {
        if (cookies.includes('account-1')) {
          return {
            status: 'failed',
            data: { authorId: 'author-1' },
            errors: [{ step: 'getBusinessCardInfo', message: '触发星图风控验证(bdturing-verify)', retryable: true }],
            rateLimited: true,
          };
        }
        return {
          status: 'ok',
          data: { 达人昵称: '备用采得达人', 粉丝数: 1000 },
          errors: [],
        };
      },
    };
    const engine = createEngine(repository, gateway);

    await engine.start(repository.job.id);
    await waitFor(() => !engine.isRunning());

    expect(repository.accounts[0]?.status).toBe('limited');
    expect(repository.accounts[1]?.status).toBe('healthy');
    expect(repository.consumedByAccount.get('account-1') ?? 0).toBe(0);
    expect(repository.consumedByAccount.get('account-2')).toBe(1);
    expect(repository.items[0]).toMatchObject({ status: 'ok', nickname: '备用采得达人' });
  });
});