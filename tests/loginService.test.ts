import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountSummary, AppEvent } from '../src/shared/domain';
import type { XingtuGateway } from '../src/infrastructure/xingtu/gateway';
import type { ApplicationRepository } from '../src/infrastructure/storage/repositories';

const { MockBrowserWindow, electronState } = vi.hoisted(() => {
  class SimpleEmitter {
    private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();

    on(event: string, listener: (...args: unknown[]) => void): this {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
      return this;
    }

    emit(event: string, ...args: unknown[]): boolean {
      const list = this.listeners.get(event) ?? [];
      for (const listener of [...list]) listener(...args);
      return list.length > 0;
    }
  }

  class HoistedWebContents extends SimpleEmitter {
    currentUrl = '';
    setWindowOpenHandler = vi.fn();
    getURL = (): string => this.currentUrl;
  }

  const state: {
    instances: HoistedBrowserWindow[];
    sessionCookies: Array<{ name: string; value: string }>;
    onBeforeSendHeadersHandler:
      | ((details: { requestHeaders: Record<string, string> }, callback: (res: { requestHeaders: Record<string, string> }) => void) => void)
      | null;
  } = {
    instances: [],
    sessionCookies: [],
    onBeforeSendHeadersHandler: null,
  };

  class HoistedBrowserWindow extends SimpleEmitter {
    webContents = new HoistedWebContents();
    destroyed = false;
    title: string;

    constructor(options: { title?: string } = {}) {
      super();
      this.title = options.title ?? '';
      state.instances.push(this);
    }

    loadURL = vi.fn(async (url: string) => {
      this.webContents.currentUrl = url;
    });

    setTitle = vi.fn((title: string) => {
      this.title = title;
    });

    isDestroyed = (): boolean => this.destroyed;

    close = vi.fn(() => {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit('closed');
    });
  }

  return { MockBrowserWindow: HoistedBrowserWindow, electronState: state };
});

vi.mock('electron', () => ({
  BrowserWindow: MockBrowserWindow,
  session: {
    fromPartition: () => ({
      clearStorageData: vi.fn(async () => undefined),
      clearCache: vi.fn(async () => undefined),
      cookies: {
        get: vi.fn(async () => electronState.sessionCookies),
      },
      webRequest: {
        onBeforeSendHeaders: vi.fn((_filter, handler) => {
          electronState.onBeforeSendHeadersHandler = handler;
        }),
        onCompleted: vi.fn(),
      },
    }),
  },
}));

import { LoginService } from '../src/main/services/loginService';

class MockRepo {
  accounts: AccountSummary[] = [];
  private counter = 0;

  listAccounts(): AccountSummary[] {
    return this.accounts.map((account) => ({ ...account }));
  }

  addAccount(
    draft: { remark: string; cookies: string },
    details: { nickname?: string; grade?: number; status?: AccountSummary['status'] } = {},
  ): AccountSummary {
    const account: AccountSummary = {
      id: `acc-${++this.counter}`,
      remark: draft.remark,
      nickname: details.nickname ?? '',
      grade: details.grade ?? 0,
      status: details.status ?? 'healthy',
      quota: { used: 0, limit: 500, reserved: 0, date: '2026-12-10' },
      lastCheckedAt: null,
      cookiePreview: '已安全保存',
    };
    this.accounts.push(account);
    return account;
  }

  updateAccount(id: string, draft: { remark: string; cookies: string }): AccountSummary {
    const account = this.accounts.find((item) => item.id === id)!;
    account.remark = draft.remark;
    void draft.cookies;
    return account;
  }

  updateAccountHealth(id: string, details: { nickname: string; grade: number; status: AccountSummary['status'] }): AccountSummary {
    const account = this.accounts.find((item) => item.id === id)!;
    account.nickname = details.nickname;
    account.grade = details.grade;
    account.status = details.status;
    return account;
  }
}

beforeEach(() => {
  electronState.instances = [];
  electronState.sessionCookies = [];
  electronState.onBeforeSendHeadersHandler = null;
});

describe('LoginService', () => {
  it('即使未拦截到 grade_info，进入星图首页后也能通过会话 Cookie 捕获账号', async () => {
    const repo = new MockRepo();
    const events: AppEvent[] = [];
    const gateway: XingtuGateway = {
      checkAccount: vi.fn(async () => ({ nickname: '引力传媒-豆包', grade: 1 })),
      searchAuthor: vi.fn(),
      collectAuthor: vi.fn(),
    };
    const service = new LoginService(
      () => null,
      repo as unknown as ApplicationRepository,
      gateway,
      (event) => events.push(event),
    );

    const openPromise = service.open('xingtu', '测试账号');
    await new Promise((resolve) => setTimeout(resolve, 10));
    const win = electronState.instances[0]!;
    electronState.sessionCookies = [
      { name: 'star_sessionid', value: 'sess-123' },
      { name: 'possess_scene_star_id', value: '1813156616154380' },
    ];
    win.webContents.currentUrl = 'https://www.xingtu.cn/ad/creator/index';
    win.webContents.emit('did-finish-load');

    await openPromise;

    expect(repo.accounts).toHaveLength(1);
    expect(repo.accounts[0]).toMatchObject({
      remark: '测试账号',
      nickname: '引力传媒-豆包',
      grade: 1,
      status: 'healthy',
    });
    expect(events.some((event) => event.type === 'accounts.changed')).toBe(true);
  });

  it('首次校验遇到瞬时异常后不会被指纹永久锁死，重试仍可成功保存', async () => {
    const repo = new MockRepo();
    const checkAccount = vi
      .fn<XingtuGateway['checkAccount']>()
      .mockRejectedValueOnce(new Error('请求超时'))
      .mockResolvedValueOnce({ nickname: '星图主号', grade: 5 });
    const gateway: XingtuGateway = {
      checkAccount,
      searchAuthor: vi.fn(),
      collectAuthor: vi.fn(),
    };
    const service = new LoginService(
      () => null,
      repo as unknown as ApplicationRepository,
      gateway,
      () => undefined,
    );

    const openPromise = service.open('xingtu', '重试账号');
    await new Promise((resolve) => setTimeout(resolve, 10));
    const win = electronState.instances[0]!;
    electronState.sessionCookies = [{ name: 'star_sessionid', value: 'sess-retry' }];

    electronState.onBeforeSendHeadersHandler?.(
      { requestHeaders: { Cookie: 'star_sessionid=sess-retry' } },
      () => undefined,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(repo.accounts).toHaveLength(0);

    win.webContents.currentUrl = 'https://www.xingtu.cn/ad/creator/index';
    win.webContents.emit('did-finish-load');
    await openPromise;

    expect(checkAccount).toHaveBeenCalledTimes(2);
    expect(repo.accounts).toHaveLength(1);
    expect(repo.accounts[0]?.nickname).toBe('星图主号');
  });

  it('保存阶段发生异常并关闭窗口时返回明确错误而非静默吞错', async () => {
    const repo = new MockRepo();
    repo.addAccount = () => {
      throw new Error('当前系统无法使用安全凭据存储');
    };
    const gateway: XingtuGateway = {
      checkAccount: vi.fn(async () => ({ nickname: '故障测试', grade: 1 })),
      searchAuthor: vi.fn(),
      collectAuthor: vi.fn(),
    };
    const service = new LoginService(
      () => null,
      repo as unknown as ApplicationRepository,
      gateway,
      () => undefined,
    );

    const openPromise = service.open('fangzhou', '异常测试');
    await new Promise((resolve) => setTimeout(resolve, 10));
    const win = electronState.instances[0]!;
    electronState.sessionCookies = [{ name: 'star_sessionid', value: 'sess-err' }];
    win.webContents.currentUrl = 'https://www.xingtu.cn/ad/creator/index';
    win.webContents.emit('did-finish-load');
    await new Promise((resolve) => setTimeout(resolve, 20));
    win.close();

    await expect(openPromise).rejects.toThrow('登录账号保存失败：当前系统无法使用安全凭据存储');
  });
});
