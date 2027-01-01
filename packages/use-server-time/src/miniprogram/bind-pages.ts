import { isObjectRecord } from '../core/index.js';
import {
  compareSdkVersion,
  emitConsoleWarn,
  isListenerRegistrar,
  MIN_BEHAVIOR_SDK_VERSION,
  MIN_GLOBAL_SDK_VERSION,
  readGetCurrentPages,
  readSdkVersion,
  readWxGlobal,
} from './host.js';
import type { GetCurrentPagesFn, ListenerRegistrar, VoidListener } from './host.js';
import type { MiniProgramPageManager } from './page-manager.js';
import type { BindPagesWarnReason, ParsedSdkVersion } from './types.js';

interface GlobalPagesSession {
  active: boolean;
  refCount: number;
  wxHost: Record<string, unknown>;
  getCurrentPages: GetCurrentPagesFn;
  inForeground: boolean;
  routeSettled: boolean;
  currentPage: object | undefined;
  lastPage: object | undefined;
  cleanupListeners: (() => void)[];
}

interface RequiredGlobalApis {
  onBeforeAppRoute: ListenerRegistrar;
  offBeforeAppRoute: ListenerRegistrar;
  onAppRoute: ListenerRegistrar;
  offAppRoute: ListenerRegistrar;
  onBeforePageUnload: ListenerRegistrar;
  offBeforePageUnload: ListenerRegistrar;
  onAppShow: ListenerRegistrar;
  offAppShow: ListenerRegistrar;
  onAppHide: ListenerRegistrar;
  offAppHide: ListenerRegistrar;
  getCurrentPages: GetCurrentPagesFn;
}

const REQUIRED_WX_LISTENER_PAIRS: readonly (readonly [string, string])[] = [
  ['onBeforeAppRoute', 'offBeforeAppRoute'],
  ['onAppRoute', 'offAppRoute'],
  ['onBeforePageUnload', 'offBeforePageUnload'],
  ['onAppShow', 'offAppShow'],
  ['onAppHide', 'offAppHide'],
];

function readRequiredGlobalApis(wxHost: Record<string, unknown> | undefined): {
  apis: RequiredGlobalApis | undefined;
  missing: string[];
} {
  const missing: string[] = [];
  const getCurrentPages = readGetCurrentPages();
  if (getCurrentPages === undefined) {
    missing.push('getCurrentPages');
  }

  if (wxHost === undefined) {
    for (const [onName, offName] of REQUIRED_WX_LISTENER_PAIRS) {
      missing.push(`wx.${onName}`, `wx.${offName}`);
    }
    return { apis: undefined, missing };
  }

  function readRegistrar(name: string): ListenerRegistrar | undefined {
    try {
      const value = wxHost !== undefined ? wxHost[name] : undefined;
      if (isListenerRegistrar(value)) {
        return value;
      }
    } catch {
      // 忽略属性读取异常，按缺失处理
    }
    missing.push(`wx.${name}`);
    return undefined;
  }

  const onBeforeAppRoute = readRegistrar('onBeforeAppRoute');
  const offBeforeAppRoute = readRegistrar('offBeforeAppRoute');
  const onAppRoute = readRegistrar('onAppRoute');
  const offAppRoute = readRegistrar('offAppRoute');
  const onBeforePageUnload = readRegistrar('onBeforePageUnload');
  const offBeforePageUnload = readRegistrar('offBeforePageUnload');
  const onAppShow = readRegistrar('onAppShow');
  const offAppShow = readRegistrar('offAppShow');
  const onAppHide = readRegistrar('onAppHide');
  const offAppHide = readRegistrar('offAppHide');

  if (
    missing.length > 0 ||
    getCurrentPages === undefined ||
    onBeforeAppRoute === undefined ||
    offBeforeAppRoute === undefined ||
    onAppRoute === undefined ||
    offAppRoute === undefined ||
    onBeforePageUnload === undefined ||
    offBeforePageUnload === undefined ||
    onAppShow === undefined ||
    offAppShow === undefined ||
    onAppHide === undefined ||
    offAppHide === undefined
  ) {
    return { apis: undefined, missing };
  }

  return {
    apis: {
      onBeforeAppRoute,
      offBeforeAppRoute,
      onAppRoute,
      offAppRoute,
      onBeforePageUnload,
      offBeforePageUnload,
      onAppShow,
      offAppShow,
      onAppHide,
      offAppHide,
      getCurrentPages,
    },
    missing: [],
  };
}

function buildLowSdkWarning(rawVersion: string, parsedVersion: ParsedSdkVersion): string {
  if (compareSdkVersion(parsedVersion, MIN_BEHAVIOR_SDK_VERSION) < 0) {
    return `[@okkkde/use-server-time] bindPages() 未启用，当前基础库 ${rawVersion}，全局模式需要 3.5.5 或更高版本，且低于 2.9.2 不支持页面行为。请升级基础库，或在需要时间时直接调用 serverTime.now()。`;
  }
  return `[@okkkde/use-server-time] bindPages() 未启用，当前基础库 ${rawVersion}，全局模式需要 3.5.5 或更高版本。请在需要展示时间的页面添加 behaviors: [serverTimeBehavior]。`;
}

function buildMissingApiWarning(rawVersion: string | undefined, missingApis: string[]): string {
  const missingSummary = missingApis.join('、');
  if (rawVersion !== undefined) {
    return `[@okkkde/use-server-time] bindPages() 未启用，当前基础库 ${rawVersion} 缺少必需监听接口（${missingSummary}）。请在需要展示时间的页面添加 behaviors: [serverTimeBehavior]，或直接调用 serverTime.now()。`;
  }
  return `[@okkkde/use-server-time] bindPages() 未启用，当前运行环境缺少必需监听接口（${missingSummary}）。若支持页面行为，请在需要展示时间的页面添加 behaviors: [serverTimeBehavior]，否则请直接调用 serverTime.now()。`;
}

function buildRegisterErrorWarning(rawVersion: string | undefined): string {
  if (rawVersion !== undefined) {
    return `[@okkkde/use-server-time] bindPages() 未启用，当前基础库 ${rawVersion} 注册页面路由或生命周期监听时发生异常，已回滚本次安装。请在需要展示时间的页面添加 behaviors: [serverTimeBehavior]，或直接调用 serverTime.now()。`;
  }
  return '[@okkkde/use-server-time] bindPages() 未启用，注册页面路由或生命周期监听时发生异常，已回滚本次安装。若支持页面行为，请在需要展示时间的页面添加 behaviors: [serverTimeBehavior]，否则请直接调用 serverTime.now()。';
}

function readCurrentPagesStack(getCurrentPages: GetCurrentPagesFn): object[] {
  try {
    const rawPages = getCurrentPages();
    if (!Array.isArray(rawPages)) {
      return [];
    }
    const pages: object[] = [];
    for (const item of rawPages) {
      if (isObjectRecord(item)) {
        pages.push(item);
      }
    }
    return pages;
  } catch {
    return [];
  }
}

function readPageWebviewId(page: object): unknown {
  if (!isObjectRecord(page)) {
    return undefined;
  }
  try {
    if (page['__wxWebviewId__'] !== undefined) {
      return page['__wxWebviewId__'];
    }
    return page['webviewId'];
  } catch {
    return undefined;
  }
}

function readPageRoute(page: object): string | undefined {
  if (!isObjectRecord(page)) {
    return undefined;
  }
  try {
    const route = page['route'];
    if (typeof route === 'string') {
      return route;
    }
    const fallbackRoute = page['__route__'];
    return typeof fallbackRoute === 'string' ? fallbackRoute : undefined;
  } catch {
    return undefined;
  }
}

function resolveUnloadingPages(event: unknown, session: GlobalPagesSession): object[] {
  const stack = readCurrentPagesStack(session.getCurrentPages);
  const candidates: object[] = [];

  for (const page of stack) {
    if (!candidates.includes(page)) {
      candidates.push(page);
    }
  }
  if (session.currentPage !== undefined && !candidates.includes(session.currentPage)) {
    candidates.push(session.currentPage);
  }
  if (session.lastPage !== undefined && !candidates.includes(session.lastPage)) {
    candidates.push(session.lastPage);
  }

  if (isObjectRecord(event)) {
    try {
      const explicitPage = event['page'];
      if (isObjectRecord(explicitPage)) {
        return [explicitPage];
      }
    } catch {
      // 忽略异常属性读取
    }

    try {
      if (event['openType'] === 'reLaunch') {
        return candidates;
      }
    } catch {
      // 忽略异常属性读取
    }

    try {
      const webviewId = event['webviewId'];
      if (webviewId !== undefined) {
        const matchedByWebview = candidates.filter((page) => readPageWebviewId(page) === webviewId);
        if (matchedByWebview.length > 0) {
          return matchedByWebview;
        }
      }
    } catch {
      // 忽略异常属性读取
    }

    try {
      const eventPath = event['path'];
      if (typeof eventPath === 'string' && eventPath.length > 0) {
        for (let idx = stack.length - 1; idx >= 0; idx -= 1) {
          const item = stack[idx];
          if (item !== undefined && readPageRoute(item) === eventPath) {
            return [item];
          }
        }
        if (session.currentPage !== undefined && readPageRoute(session.currentPage) === eventPath) {
          return [session.currentPage];
        }
        if (session.lastPage !== undefined && readPageRoute(session.lastPage) === eventPath) {
          return [session.lastPage];
        }
      }
    } catch {
      // 忽略异常属性读取
    }
  }

  if (session.currentPage !== undefined) {
    return [session.currentPage];
  }
  if (session.lastPage !== undefined) {
    return [session.lastPage];
  }
  const topPage = stack.length > 0 ? stack[stack.length - 1] : undefined;
  return topPage !== undefined ? [topPage] : [];
}

function runRollbackList(rollbacks: (() => void)[]): void {
  for (let idx = rollbacks.length - 1; idx >= 0; idx -= 1) {
    const rollback = rollbacks[idx];
    if (rollback === undefined) {
      continue;
    }
    try {
      rollback();
    } catch {
      // 隔离单项撤销异常，保证其余已装监听全部撤销
    }
  }
}

export function createGlobalPageBinder(pageManager: MiniProgramPageManager): () => (() => void) | undefined {
  let activeSession: GlobalPagesSession | undefined = undefined;
  let installing: { version: string | undefined } | undefined;
  let warning = false;
  const warnedReasons = new Set<BindPagesWarnReason>();

  function warnOnce(reason: BindPagesWarnReason, message: string): void {
    if (warning || warnedReasons.has(reason)) {
      return;
    }
    warnedReasons.add(reason);
    warning = true;
    try {
      emitConsoleWarn(message);
    } finally {
      warning = false;
    }
  }

  function createReleaser(session: GlobalPagesSession): () => void {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      if (!session.active) {
        return;
      }
      session.refCount -= 1;
      if (session.refCount > 0) {
        return;
      }
      session.active = false;
      const cleanup = session.cleanupListeners;
      session.cleanupListeners = [];
      session.currentPage = undefined;
      session.lastPage = undefined;
      // 先摘除本代来源。宿主 off 可同步重新绑定，返回后只撤销旧回调。
      if (activeSession === session) {
        activeSession = undefined;
        pageManager.deactivateSourceFromAllPages('global');
      }
      runRollbackList(cleanup);
    };
  }

  function install(attempt: { version: string | undefined }): (() => void) | undefined {
    const wxHost = readWxGlobal();
    const sdkVersion = readSdkVersion(wxHost);
    attempt.version = sdkVersion.raw;

    if (sdkVersion.parsed !== undefined && sdkVersion.raw !== undefined) {
      if (compareSdkVersion(sdkVersion.parsed, MIN_GLOBAL_SDK_VERSION) < 0) {
        warnOnce('low-sdk-version', buildLowSdkWarning(sdkVersion.raw, sdkVersion.parsed));
        return undefined;
      }
    }

    const { apis, missing } = readRequiredGlobalApis(wxHost);
    if (wxHost === undefined || apis === undefined) {
      warnOnce('missing-listener-api', buildMissingApiWarning(sdkVersion.raw, missing));
      return undefined;
    }

    if (activeSession !== undefined && activeSession.active && activeSession.wxHost === wxHost) {
      activeSession.refCount += 1;
      return createReleaser(activeSession);
    }

    const session: GlobalPagesSession = {
      active: false,
      refCount: 1,
      wxHost,
      getCurrentPages: apis.getCurrentPages,
      inForeground: true,
      routeSettled: false,
      currentPage: undefined,
      lastPage: undefined,
      cleanupListeners: [],
    };

    let pageActivation: object | undefined;
    const canSyncTopPage = (): boolean => session.active && session.inForeground && session.routeSettled;
    const readTopPage = (): object | undefined => {
      const stack = readCurrentPagesStack(session.getCurrentPages);
      return stack[stack.length - 1];
    };

    const syncTopPage = (): void => {
      if (!canSyncTopPage()) {
        return;
      }
      const activation = {};
      pageActivation = activation;
      const topPage = readTopPage();
      if (!canSyncTopPage() || pageActivation !== activation) {
        return;
      }
      const previousPage = session.currentPage;
      session.currentPage = topPage;
      if (previousPage !== undefined && previousPage !== topPage) {
        pageManager.deactivatePage(previousPage, 'global');
      }

      if (topPage === undefined) {
        return;
      }

      session.lastPage = topPage;
      const activated = pageManager.activatePage(
        topPage,
        'global',
        () =>
          canSyncTopPage() &&
          pageActivation === activation &&
          session.currentPage === topPage &&
          readTopPage() === topPage,
      );
      if (!activated && session.active && pageActivation === activation && session.currentPage === topPage) {
        session.currentPage = undefined;
        pageManager.deactivatePage(topPage, 'global');
      }
    };

    const onBeforeAppRoute: VoidListener = () => {
      if (!session.active) {
        return;
      }
      session.routeSettled = false;
      if (session.currentPage !== undefined) {
        session.lastPage = session.currentPage;
        pageManager.deactivatePage(session.currentPage, 'global');
        session.currentPage = undefined;
      }
    };

    const onAppRoute: VoidListener = () => {
      if (!session.active) {
        return;
      }
      session.routeSettled = true;
      syncTopPage();
    };

    const onBeforePageUnload: VoidListener = (event?: unknown) => {
      if (!session.active) {
        return;
      }
      const unloadingPages = resolveUnloadingPages(event, session);
      for (const targetPage of unloadingPages) {
        if (!session.active) {
          return;
        }
        if (session.currentPage === targetPage) {
          session.currentPage = undefined;
        }
        if (session.lastPage === targetPage) {
          session.lastPage = undefined;
        }
        pageManager.disposePage(targetPage);
      }
    };

    const onAppHide: VoidListener = () => {
      if (!session.active) {
        return;
      }
      session.inForeground = false;
      if (session.currentPage !== undefined) {
        session.lastPage = session.currentPage;
        pageManager.deactivatePage(session.currentPage, 'global');
        session.currentPage = undefined;
      }
    };

    const prepareGlobalAppShow = (): (() => void) | undefined => {
      if (!session.active) {
        return undefined;
      }
      // 先确认前台状态，追时中的 AppHide 仍可阻止稍后的页面更新。
      session.inForeground = true;
      return syncTopPage;
    };

    const rollbacks: (() => void)[] = [];
    function registerListener(on: ListenerRegistrar, off: ListenerRegistrar, listener: VoidListener): void {
      rollbacks.push(() => {
        Reflect.apply(off, wxHost, [listener]);
      });
      Reflect.apply(on, wxHost, [listener]);
    }

    try {
      registerListener(apis.onBeforeAppRoute, apis.offBeforeAppRoute, onBeforeAppRoute);
      registerListener(apis.onAppRoute, apis.offAppRoute, onAppRoute);
      registerListener(apis.onBeforePageUnload, apis.offBeforePageUnload, onBeforePageUnload);
      registerListener(apis.onAppHide, apis.offAppHide, onAppHide);
      rollbacks.push(pageManager.acquireGlobalAppShow(wxHost, prepareGlobalAppShow));
    } catch {
      runRollbackList(rollbacks);
      warnOnce('register-error', buildRegisterErrorWarning(sdkVersion.raw));
      return undefined;
    }

    session.cleanupListeners = rollbacks;
    session.active = true;
    activeSession = session;
    return createReleaser(session);
  }

  return function bindPages(): (() => void) | undefined {
    // 读宿主、注册、回滚及警告都可能同步重入。只有完整安装后才能发放共享句柄。
    if (installing !== undefined) {
      const version = installing.version === undefined ? '' : `当前基础库 ${installing.version}，`;
      warnOnce(
        'register-error',
        `[@okkkde/use-server-time] 本次 bindPages() 未启用，${version}页面监听正在注册，请等待本次安装结束后再试。若支持页面行为，可添加 behaviors: [serverTimeBehavior]，或直接调用 serverTime.now()。`,
      );
      return undefined;
    }
    const attempt = { version: undefined };
    installing = attempt;
    try {
      return install(attempt);
    } finally {
      if (installing === attempt) installing = undefined;
    }
  };
}
