import { BrowserWindow, session } from 'electron';
import type { AppEvent } from '../../shared/domain';
import { XingtuApiError, type XingtuGateway } from '../../infrastructure/xingtu/gateway';
import type { ApplicationRepository } from '../../infrastructure/storage/repositories';

const LOGIN_DOMAIN_ROOTS = ['xingtu.cn', 'oceanengine.com', 'douyin.com', 'bytedance.com'];

const isTrustedLoginUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && LOGIN_DOMAIN_ROOTS.some(
      (domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`),
    );
  } catch {
    return false;
  }
};

const parseCookieMap = (cookieHeader: string): Map<string, string> => {
  const map = new Map<string, string>();
  for (const pair of cookieHeader.split(';')) {
    const index = pair.indexOf('=');
    if (index <= 0) continue;
    const name = pair.slice(0, index).trim();
    const value = pair.slice(index + 1).trim();
    if (name && value) map.set(name, value);
  }
  return map;
};

const mergeCookieHeader = (sessionCookies: Electron.Cookie[], headerCookie?: string): string => {
  const map = headerCookie ? parseCookieMap(headerCookie) : new Map<string, string>();
  for (const cookie of sessionCookies) {
    if (cookie.name && cookie.value) {
      map.set(cookie.name, cookie.value);
    }
  }
  return [...map.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
};

const extractAuthFingerprint = (cookieHeader: string): string | null => {
  const map = parseCookieMap(cookieHeader);
  const authToken =
    map.get('star_sessionid')
    || map.get('sessionid')
    || map.get('sessionid_ss')
    || map.get('sid_tt')
    || map.get('acsessionid');
  if (!authToken) return null;
  const starId = map.get('possess_scene_star_id') || 'default';
  return `${starId}:${authToken}`;
};

type CaptureResult =
  | { ok: true; nickname: string }
  | { ok: false; error: string; isAuthExpired: boolean };

export class LoginService {
  private windows = new Set<BrowserWindow>();
  private counter = 0;

  constructor(
    private readonly parent: () => BrowserWindow | null,
    private readonly repository: ApplicationRepository,
    private readonly gateway: XingtuGateway,
    private readonly emit: (event: AppEvent) => void,
  ) {}

  async open(provider: 'xingtu' | 'fangzhou', remark: string): Promise<void> {
    const accountRemark = remark.trim();
    if (!accountRemark) throw new Error('请输入账号备注');

    const partition = `memory:login-${Date.now()}-${this.counter++}`;
    const loginSession = session.fromPartition(partition, { cache: false });
    await Promise.all([loginSession.clearStorageData(), loginSession.clearCache()]);
    const capturedFingerprints = new Set<string>();
    const inFlightFingerprints = new Set<string>();
    const inFlightPromises = new Set<Promise<void>>();
    let capturedCount = 0;
    let lastCaptureError = '';

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        reject(error);
      };

      const tryCaptureFromSession = (headerCookie?: string, sourceWindow?: BrowserWindow): void => {
        const task = (async () => {
          let sessionCookies: Electron.Cookie[];
          try {
            sessionCookies = await loginSession.cookies.get({ url: 'https://www.xingtu.cn' });
          } catch {
            sessionCookies = [];
          }
          const cookies = mergeCookieHeader(sessionCookies, headerCookie);
          const fingerprint = extractAuthFingerprint(cookies);
          if (!fingerprint || capturedFingerprints.has(fingerprint) || inFlightFingerprints.has(fingerprint)) {
            return;
          }
          inFlightFingerprints.add(fingerprint);
          try {
            const result = await this.captureAccount(cookies, accountRemark);
            if (result.ok) {
              capturedFingerprints.add(fingerprint);
              capturedCount += 1;
              lastCaptureError = '';
              if (provider === 'fangzhou' && sourceWindow && !sourceWindow.isDestroyed()) {
                sourceWindow.setTitle(`已捕获账号：${result.nickname || accountRemark} - 可继续选择其他子账号或关闭窗口`);
              }
              if (provider === 'xingtu') {
                this.closeAll();
                finish();
              }
            } else if (!result.isAuthExpired && result.error) {
              lastCaptureError = result.error;
            }
          } finally {
            inFlightFingerprints.delete(fingerprint);
          }
        })();
        inFlightPromises.add(task);
        void task.finally(() => inFlightPromises.delete(task));
      };

      loginSession.webRequest.onBeforeSendHeaders(
        { urls: ['https://www.xingtu.cn/gw/api/demander/*'] },
        (details, callback) => {
          const cookies = details.requestHeaders.Cookie ?? details.requestHeaders.cookie;
          callback({ requestHeaders: details.requestHeaders });
          tryCaptureFromSession(cookies);
        },
      );

      loginSession.webRequest.onCompleted(
        { urls: ['https://www.xingtu.cn/gw/api/*'] },
        (details) => {
          if (details.statusCode === 200) {
            tryCaptureFromSession();
          }
        },
      );

      const createWindow = (url: string, title: string): BrowserWindow => {
        if (!isTrustedLoginUrl(url)) throw new Error('登录窗口拒绝打开不受信任的地址');
        const parentWindow = this.parent();
        const window = new BrowserWindow({
          width: 1200,
          height: 820,
          ...(parentWindow ? { parent: parentWindow } : {}),
          title,
          autoHideMenuBar: true,
          webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            partition,
          },
        });
        this.windows.add(window);
        const maybeCaptureOnXingtu = (): void => {
          if (window.isDestroyed()) return;
          const currentUrl = window.webContents.getURL();
          if (currentUrl.startsWith('https://www.xingtu.cn/ad/')) {
            tryCaptureFromSession(undefined, window);
          }
        };
        window.webContents.on('did-finish-load', maybeCaptureOnXingtu);
        window.webContents.on('did-navigate', maybeCaptureOnXingtu);
        window.webContents.on('did-navigate-in-page', maybeCaptureOnXingtu);
        window.webContents.setWindowOpenHandler(({ url: childUrl }) => {
          if (isTrustedLoginUrl(childUrl)) createWindow(childUrl, '方舟平台 - 子账号');
          return { action: 'deny' };
        });
        window.webContents.on('will-navigate', (event, target) => {
          if (!isTrustedLoginUrl(target)) event.preventDefault();
        });
        window.on('closed', () => {
          this.windows.delete(window);
          if (this.windows.size === 0) {
            void Promise.allSettled([...inFlightPromises]).finally(() => {
              void loginSession.clearStorageData();
              void loginSession.clearCache();
              if (capturedCount === 0 && lastCaptureError) {
                fail(new Error(`登录账号保存失败：${lastCaptureError}`));
              } else {
                finish();
              }
            });
          }
        });
        void window.loadURL(url);
        return window;
      };

      try {
        createWindow(
          provider === 'xingtu' ? 'https://www.xingtu.cn/' : 'https://agent.oceanengine.com/login',
          provider === 'xingtu' ? '星图平台 - 登录账号' : '方舟平台 - 选择子账号',
        );
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  closeAll(): void {
    [...this.windows].forEach((window) => {
      if (!window.isDestroyed()) window.close();
    });
    this.windows.clear();
  }

  private async captureAccount(cookies: string, remark: string): Promise<CaptureResult> {
    try {
      const details = await this.gateway.checkAccount(cookies);
      const starId = parseCookieMap(cookies).get('possess_scene_star_id') ?? '';
      const rawNickname = details.nickname.trim();
      const displayNickname = rawNickname || (starId ? `星图账号(${starId})` : remark);
      const existing = rawNickname || starId
        ? this.repository.listAccounts().find((account) => account.nickname === displayNickname)
        : undefined;
      if (existing) {
        this.repository.updateAccount(existing.id, { remark, cookies });
        this.repository.updateAccountHealth(existing.id, {
          nickname: displayNickname,
          grade: details.grade,
          status: 'healthy',
        });
      } else {
        this.repository.addAccount(
          { remark, cookies },
          { nickname: displayNickname, grade: details.grade, status: 'healthy' },
        );
      }
      this.emit({ type: 'accounts.changed', accounts: this.repository.listAccounts() });
      return { ok: true, nickname: displayNickname };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const isAuthExpired =
        (error instanceof XingtuApiError && error.code === 'AUTH_EXPIRED')
        || /未登录|11001|登录态已失效/u.test(message);
      console.error('[LoginService] capture account failed:', error);
      return { ok: false, error: message, isAuthExpired };
    }
  }
}
