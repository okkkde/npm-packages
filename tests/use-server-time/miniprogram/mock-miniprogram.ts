import type { MiniProgramBehaviorDefinition } from '../../../packages/use-server-time/src/miniprogram/types.js';

export interface MockRequestOptions {
  url: string;
  method?: string;
  success?: (res: { statusCode: number; header: Record<string, string>; data?: unknown }) => void;
  fail?: (err: { errMsg: string }) => void;
  complete?: (res: unknown) => void;
}

export interface MockRequestTask {
  readonly id: number;
  readonly options: MockRequestOptions;
  aborted: boolean;
  onHeadersReceived: (listener: (res: { header: Record<string, string> }) => void) => void;
  offHeadersReceived: (listener?: (res: { header: Record<string, string> }) => void) => void;
  abort: () => void;
  emitHeaders: (header: Record<string, string>) => void;
  succeed: (statusCode: number, header: Record<string, string>, data?: unknown) => void;
  fail: (errMsg: string) => void;
  getHeaderListenerCount: () => number;
}

export interface MockPageConfig {
  route?: string;
  webviewId?: number;
  behaviors?: readonly string[];
  data?: Record<string, unknown>;
  onShow?: () => void;
  onHide?: () => void;
  onUnload?: () => void;
  setDataThrows?: boolean;
}

export interface MockPageInstance {
  route: string;
  __wxWebviewId__: number;
  data: Record<string, unknown>;
  setDataCalls: Record<string, unknown>[];
  lifecycleEvents: string[];
  setData: (patch: Record<string, unknown>) => void;
  triggerShow: () => void;
  triggerHide: () => void;
  triggerUnload: () => void;
}

export interface MockMiniProgramOptions {
  sdkVersion?: string | undefined;
  useSystemInfoFallback?: boolean;
  getAppBaseInfoThrows?: boolean;
  missingListeners?: readonly string[];
  missingGetCurrentPages?: boolean;
  throwOnRegister?: string;
  requestThrows?: Error;
  omitTaskOnHeadersReceived?: boolean;
  taskOnHeadersReceivedThrows?: Error;
  omitBehavior?: boolean;
}

export type MockListener = (event?: unknown) => void;

export interface MockMiniProgramEnv {
  wx: Record<string, unknown>;
  pageStack: MockPageInstance[];
  requestTasks: MockRequestTask[];
  requestCallCount: () => number;
  getCurrentPagesCallCount: () => number;
  showModalCallCount: () => number;
  showToastCallCount: () => number;
  getListenerCount: (name: string) => number;
  emitListener: (name: string, event?: unknown) => void;
  createPage: (config?: MockPageConfig) => MockPageInstance;
  launchTo: (page: MockPageInstance) => void;
  navigateTo: (page: MockPageInstance) => void;
  navigateBack: () => void;
  switchTab: (page: MockPageInstance) => void;
  redirectTo: (page: MockPageInstance) => void;
  reLaunch: (page: MockPageInstance) => void;
  enterBackground: () => void;
  enterForeground: () => void;
  restore: () => void;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

function readGlobalRoot(): Record<string, unknown> {
  const root: unknown = globalThis;
  if (!isRecordLike(root)) {
    throw new Error('globalThis is not accessible');
  }
  return root;
}

export function createMockRequestTask(
  id: number,
  options: MockRequestOptions,
  taskOptions: {
    omitOnHeadersReceived?: boolean;
    onHeadersReceivedThrows?: Error;
  } = {},
): MockRequestTask {
  const listeners: ((res: { header: Record<string, string> }) => void)[] = [];
  let aborted = false;

  const task: MockRequestTask = {
    id,
    options,
    get aborted(): boolean {
      return aborted;
    },
    set aborted(value: boolean) {
      aborted = value;
    },
    onHeadersReceived(listener: (res: { header: Record<string, string> }) => void): void {
      if (taskOptions.onHeadersReceivedThrows !== undefined) {
        throw taskOptions.onHeadersReceivedThrows;
      }
      if (!listeners.includes(listener)) {
        listeners.push(listener);
      }
    },
    offHeadersReceived(listener?: (res: { header: Record<string, string> }) => void): void {
      if (listener === undefined) {
        listeners.length = 0;
        return;
      }
      const idx = listeners.indexOf(listener);
      if (idx >= 0) {
        listeners.splice(idx, 1);
      }
    },
    abort(): void {
      aborted = true;
      const err = { errMsg: 'request:fail abort' };
      options.fail?.(err);
      options.complete?.(err);
    },
    emitHeaders(header: Record<string, string>): void {
      for (const listener of Array.from(listeners)) {
        listener({ header });
      }
    },
    succeed(statusCode: number, header: Record<string, string>, data?: unknown): void {
      task.emitHeaders(header);
      const res = { statusCode, header, data };
      options.success?.(res);
      options.complete?.(res);
    },
    fail(errMsg: string): void {
      const err = { errMsg };
      options.fail?.(err);
      options.complete?.(err);
    },
    getHeaderListenerCount(): number {
      return listeners.length;
    },
  };

  if (taskOptions.omitOnHeadersReceived) {
    Reflect.deleteProperty(task, 'onHeadersReceived');
  }

  return task;
}

export function installMiniProgramEnv(options: MockMiniProgramOptions = {}): MockMiniProgramEnv {
  const root = readGlobalRoot();

  const savedWx = Object.getOwnPropertyDescriptor(root, 'wx');
  const savedBehavior = Object.getOwnPropertyDescriptor(root, 'Behavior');
  const savedGetCurrentPages = Object.getOwnPropertyDescriptor(root, 'getCurrentPages');
  const savedPage = Object.getOwnPropertyDescriptor(root, 'Page');
  const savedComponent = Object.getOwnPropertyDescriptor(root, 'Component');

  const behaviorRegistry = new Map<string, MiniProgramBehaviorDefinition>();
  let behaviorSeq = 0;

  const listenerBuckets = new Map<string, MockListener[]>();
  const listenerPairs: readonly (readonly [string, string])[] = [
    ['onBeforeAppRoute', 'offBeforeAppRoute'],
    ['onAppRoute', 'offAppRoute'],
    ['onBeforePageUnload', 'offBeforePageUnload'],
    ['onAppShow', 'offAppShow'],
    ['onAppHide', 'offAppHide'],
  ];

  const missingSet = new Set(options.missingListeners ?? []);
  const pageStack: MockPageInstance[] = [];
  const requestTasks: MockRequestTask[] = [];
  let requestCalls = 0;
  let getCurrentPagesCalls = 0;
  let showModalCalls = 0;
  let showToastCalls = 0;
  let nextWebviewId = 1;

  const wx: Record<string, unknown> = {
    showModal(): void {
      showModalCalls += 1;
    },
    showToast(): void {
      showToastCalls += 1;
    },
  };

  wx['request'] = function (rawOptions: unknown): MockRequestTask {
    requestCalls += 1;
    if (options.requestThrows !== undefined) {
      throw options.requestThrows;
    }
    const normalized: MockRequestOptions = { url: '' };
    if (isObjectRecord(rawOptions)) {
      const rawUrl = rawOptions['url'];
      if (typeof rawUrl === 'string') {
        normalized.url = rawUrl;
      }
      const rawMethod = rawOptions['method'];
      if (typeof rawMethod === 'string') {
        normalized.method = rawMethod;
      }
      const rawSuccess = rawOptions['success'];
      if (typeof rawSuccess === 'function') {
        normalized.success = (res) => {
          Reflect.apply(rawSuccess, rawOptions, [res]);
        };
      }
      const rawFail = rawOptions['fail'];
      if (typeof rawFail === 'function') {
        normalized.fail = (err) => {
          Reflect.apply(rawFail, rawOptions, [err]);
        };
      }
      const rawComplete = rawOptions['complete'];
      if (typeof rawComplete === 'function') {
        normalized.complete = (res) => {
          Reflect.apply(rawComplete, rawOptions, [res]);
        };
      }
    }
    const task = createMockRequestTask(requestCalls, normalized, {
      omitOnHeadersReceived: options.omitTaskOnHeadersReceived,
      onHeadersReceivedThrows: options.taskOnHeadersReceivedThrows,
    });
    requestTasks.push(task);
    return task;
  };

  if (options.getAppBaseInfoThrows) {
    wx['getAppBaseInfo'] = () => {
      throw new Error('getAppBaseInfo failed');
    };
  } else if (!options.useSystemInfoFallback && options.sdkVersion !== undefined) {
    const version = options.sdkVersion;
    wx['getAppBaseInfo'] = () => ({ SDKVersion: version });
  }

  if (options.useSystemInfoFallback && options.sdkVersion !== undefined) {
    const version = options.sdkVersion;
    wx['getSystemInfoSync'] = () => ({ SDKVersion: version });
  }

  for (const [onName, offName] of listenerPairs) {
    listenerBuckets.set(onName, []);
    if (!missingSet.has(onName)) {
      wx[onName] = (listener: MockListener): void => {
        if (options.throwOnRegister === onName) {
          throw new Error(`register ${onName} failed`);
        }
        const bucket = listenerBuckets.get(onName);
        if (bucket !== undefined && !bucket.includes(listener)) {
          bucket.push(listener);
        }
      };
    }
    if (!missingSet.has(offName)) {
      wx[offName] = (listener: MockListener): void => {
        const bucket = listenerBuckets.get(onName);
        if (bucket === undefined) {
          return;
        }
        const idx = bucket.indexOf(listener);
        if (idx >= 0) {
          bucket.splice(idx, 1);
        }
      };
    }
  }

  Object.defineProperty(root, 'wx', {
    value: wx,
    writable: true,
    enumerable: true,
    configurable: true,
  });

  if (options.omitBehavior) {
    Reflect.deleteProperty(root, 'Behavior');
  } else {
    Object.defineProperty(root, 'Behavior', {
      value: (definition: MiniProgramBehaviorDefinition): string => {
        behaviorSeq += 1;
        const id = `behavior://mock-${behaviorSeq}`;
        behaviorRegistry.set(id, definition);
        return id;
      },
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }

  if (options.missingGetCurrentPages) {
    Reflect.deleteProperty(root, 'getCurrentPages');
  } else {
    Object.defineProperty(root, 'getCurrentPages', {
      value: (): MockPageInstance[] => {
        getCurrentPagesCalls += 1;
        return [...pageStack];
      },
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }

  function emitListener(name: string, event?: unknown): void {
    const bucket = listenerBuckets.get(name);
    if (bucket === undefined) {
      return;
    }
    for (const listener of Array.from(bucket)) {
      listener(event);
    }
  }

  function createPage(config: MockPageConfig = {}): MockPageInstance {
    const webviewId = config.webviewId ?? nextWebviewId;
    nextWebviewId += 1;
    const route = config.route ?? `pages/page-${webviewId}/index`;
    const data: Record<string, unknown> = config.data !== undefined ? { ...config.data } : {};
    const setDataCalls: Record<string, unknown>[] = [];
    const lifecycleEvents: string[] = [];
    const attachedBehaviors: MiniProgramBehaviorDefinition[] = [];

    for (const id of config.behaviors ?? []) {
      const def = behaviorRegistry.get(id);
      if (def !== undefined) {
        attachedBehaviors.push(def);
      }
    }

    const page: MockPageInstance = {
      route,
      __wxWebviewId__: webviewId,
      data,
      setDataCalls,
      lifecycleEvents,
      setData(patch: Record<string, unknown>): void {
        if (config.setDataThrows) {
          throw new Error('mock setData error');
        }
        setDataCalls.push({ ...patch });
        for (const [key, value] of Object.entries(patch)) {
          data[key] = value;
        }
      },
      triggerShow(): void {
        lifecycleEvents.push('show');
        for (const def of attachedBehaviors) {
          def.pageLifetimes.show.call(page);
        }
        config.onShow?.();
      },
      triggerHide(): void {
        lifecycleEvents.push('hide');
        for (const def of attachedBehaviors) {
          def.pageLifetimes.hide.call(page);
        }
        config.onHide?.();
      },
      triggerUnload(): void {
        lifecycleEvents.push('unload');
        for (const def of attachedBehaviors) {
          def.lifetimes.detached.call(page);
        }
        config.onUnload?.();
      },
    };

    return page;
  }

  function launchTo(page: MockPageInstance): void {
    emitListener('onBeforeAppRoute', { openType: 'appLaunch', path: page.route });
    pageStack.length = 0;
    pageStack.push(page);
    page.triggerShow();
    emitListener('onAppRoute', { openType: 'appLaunch', path: page.route, webviewId: page.__wxWebviewId__ });
  }

  function navigateTo(page: MockPageInstance): void {
    const previousTop = pageStack.length > 0 ? pageStack[pageStack.length - 1] : undefined;
    emitListener('onBeforeAppRoute', { openType: 'navigateTo', path: page.route });
    previousTop?.triggerHide();
    pageStack.push(page);
    page.triggerShow();
    emitListener('onAppRoute', { openType: 'navigateTo', path: page.route, webviewId: page.__wxWebviewId__ });
  }

  function navigateBack(): void {
    if (pageStack.length <= 1) {
      return;
    }
    const popped = pageStack[pageStack.length - 1];
    emitListener('onBeforeAppRoute', { openType: 'navigateBack' });
    if (popped !== undefined) {
      emitListener('onBeforePageUnload', {
        openType: 'navigateBack',
        path: popped.route,
        webviewId: popped.__wxWebviewId__,
      });
      popped.triggerUnload();
      pageStack.pop();
    }
    const nextTop = pageStack[pageStack.length - 1];
    nextTop?.triggerShow();
    emitListener('onAppRoute', {
      openType: 'navigateBack',
      path: nextTop?.route,
      webviewId: nextTop?.__wxWebviewId__,
    });
  }

  function switchTab(page: MockPageInstance): void {
    const previousTop = pageStack.length > 0 ? pageStack[pageStack.length - 1] : undefined;
    emitListener('onBeforeAppRoute', { openType: 'switchTab', path: page.route });
    previousTop?.triggerHide();
    pageStack.length = 0;
    pageStack.push(page);
    page.triggerShow();
    emitListener('onAppRoute', { openType: 'switchTab', path: page.route, webviewId: page.__wxWebviewId__ });
  }

  function redirectTo(page: MockPageInstance): void {
    const replaced = pageStack.length > 0 ? pageStack[pageStack.length - 1] : undefined;
    emitListener('onBeforeAppRoute', { openType: 'redirectTo', path: page.route });
    if (replaced !== undefined) {
      emitListener('onBeforePageUnload', {
        openType: 'redirectTo',
        path: replaced.route,
        webviewId: replaced.__wxWebviewId__,
      });
      replaced.triggerUnload();
      pageStack.pop();
    }
    pageStack.push(page);
    page.triggerShow();
    emitListener('onAppRoute', { openType: 'redirectTo', path: page.route, webviewId: page.__wxWebviewId__ });
  }

  function reLaunch(page: MockPageInstance): void {
    emitListener('onBeforeAppRoute', { openType: 'reLaunch', path: page.route });
    const existingPages = [...pageStack];
    emitListener('onBeforePageUnload', { openType: 'reLaunch', path: page.route });
    for (const oldPage of existingPages) {
      oldPage.triggerUnload();
    }
    pageStack.length = 0;
    pageStack.push(page);
    page.triggerShow();
    emitListener('onAppRoute', { openType: 'reLaunch', path: page.route, webviewId: page.__wxWebviewId__ });
  }

  function enterBackground(): void {
    const top = pageStack.length > 0 ? pageStack[pageStack.length - 1] : undefined;
    top?.triggerHide();
    emitListener('onAppHide');
  }

  function enterForeground(): void {
    const top = pageStack.length > 0 ? pageStack[pageStack.length - 1] : undefined;
    emitListener('onAppShow');
    top?.triggerShow();
  }

  function restoreGlobal(key: string, descriptor: PropertyDescriptor | undefined): void {
    if (descriptor === undefined) {
      Reflect.deleteProperty(root, key);
      return;
    }
    Object.defineProperty(root, key, descriptor);
  }

  return {
    wx,
    pageStack,
    requestTasks,
    requestCallCount: () => requestCalls,
    getCurrentPagesCallCount: () => getCurrentPagesCalls,
    showModalCallCount: () => showModalCalls,
    showToastCallCount: () => showToastCalls,
    getListenerCount: (name: string) => listenerBuckets.get(name)?.length ?? 0,
    emitListener,
    createPage,
    launchTo,
    navigateTo,
    navigateBack,
    switchTab,
    redirectTo,
    reLaunch,
    enterBackground,
    enterForeground,
    restore(): void {
      restoreGlobal('wx', savedWx);
      restoreGlobal('Behavior', savedBehavior);
      restoreGlobal('getCurrentPages', savedGetCurrentPages);
      restoreGlobal('Page', savedPage);
      restoreGlobal('Component', savedComponent);
    },
  };
}
