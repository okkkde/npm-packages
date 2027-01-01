import { isObjectRecord } from '../core/index.js';
import type { CoreClockInternal, ServerTimeClock, ServerTimeSnapshot } from '../core/index.js';
import { isAnyFn, isListenerRegistrar, readWxGlobal } from './host.js';
import type { ListenerRegistrar, VoidListener } from './host.js';
import type { PageActivationSource } from './types.js';

interface ActivePageRecord {
  sources: Set<PageActivationSource>;
  lastWrittenSnapshot: ServerTimeSnapshot | undefined;
}

interface AppShowRegistration {
  host: Record<string, unknown>;
  offAppShow: ListenerRegistrar;
  listener: VoidListener;
}

export interface MiniProgramPageManager {
  activatePage(page: object, source: PageActivationSource, isCurrent?: () => boolean): boolean;
  deactivatePage(page: object, source: PageActivationSource): void;
  deactivateSourceFromAllPages(source: PageActivationSource): void;
  disposePage(page: object): void;
  acquireGlobalAppShow(
    wxHost: Record<string, unknown>,
    prepareGlobalAppShow: () => (() => void) | undefined,
  ): () => void;
}

function hasOwnField(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

export function createMiniProgramPageManager(
  clock: ServerTimeClock,
  internal: CoreClockInternal,
): MiniProgramPageManager {
  const activePages = new Map<object, ActivePageRecord>();
  const ownedPages = new WeakSet<object>();
  const conflictedPages = new WeakSet<object>();
  const disposedPages = new WeakSet<object>();
  const pendingActivations: Record<PageActivationSource, WeakMap<object, object>> = {
    behavior: new WeakMap(),
    global: new WeakMap(),
  };

  let unsubscribeClock: (() => void) | undefined = undefined;
  let appShowRegistration: AppShowRegistration | undefined = undefined;
  let prepareGlobalAppShow: (() => (() => void) | undefined) | undefined = undefined;
  let pendingBehavior: { cancelled: boolean } | undefined;
  let behaviorRecovery: { waitFor: 'microtask' | 'update' } | undefined;
  let registeringGlobal = false;
  let handlingAppShow = false;

  function hasConflictingBusinessFields(page: object): boolean {
    if (ownedPages.has(page)) {
      return false;
    }
    if (conflictedPages.has(page)) {
      return true;
    }
    if (!isObjectRecord(page)) {
      return true;
    }
    try {
      const pageData = page['data'];
      if (isObjectRecord(pageData)) {
        if (hasOwnField(pageData, 'time') || hasOwnField(pageData, 'isRelativeAccurate')) {
          conflictedPages.add(page);
          return true;
        }
      }
      return false;
    } catch {
      conflictedPages.add(page);
      return true;
    }
  }

  function writeSnapshotToPage(page: object, record: ActivePageRecord, snapshot: ServerTimeSnapshot): void {
    if (activePages.get(page) !== record || record.lastWrittenSnapshot === snapshot || !isObjectRecord(page)) {
      return;
    }
    let setDataFn: unknown;
    try {
      setDataFn = page['setData'];
    } catch {
      return;
    }
    if (!isAnyFn(setDataFn)) {
      return;
    }
    const hasConflict = hasConflictingBusinessFields(page);
    if (activePages.get(page) !== record || record.lastWrittenSnapshot === snapshot) {
      return;
    }
    if (hasConflict) {
      activePages.delete(page);
      releaseClockIfIdle();
      if (record.sources.has('behavior')) {
        syncBehaviorAppShow();
      }
      return;
    }

    const alreadyOwned = ownedPages.has(page);
    ownedPages.add(page);
    record.lastWrittenSnapshot = snapshot;

    try {
      Reflect.apply(setDataFn, page, [
        {
          time: snapshot.time,
          isRelativeAccurate: snapshot.isRelativeAccurate,
        },
      ]);
    } catch {
      if (!alreadyOwned) {
        ownedPages.delete(page);
      }
    }
  }

  function handleClockUpdate(): void {
    if (activePages.size === 0) {
      return;
    }
    if (behaviorRecovery?.waitFor === 'update') {
      syncBehaviorAppShow();
    }
    for (const [page, record] of Array.from(activePages.entries())) {
      writeSnapshotToPage(page, record, clock.getSnapshot());
    }
  }

  function ensureClockSubscribed(): void {
    if (unsubscribeClock !== undefined || activePages.size === 0) {
      return;
    }
    unsubscribeClock = clock.subscribe(handleClockUpdate);
  }

  function releaseClockIfIdle(): void {
    if (activePages.size > 0 || unsubscribeClock === undefined) {
      return;
    }
    const unsubscribe = unsubscribeClock;
    unsubscribeClock = undefined;
    unsubscribe();
  }

  function handleAppShow(): void {
    if (handlingAppShow) {
      return;
    }
    handlingAppShow = true;
    try {
      const syncGlobalPage = prepareGlobalAppShow?.();
      if (activePages.size > 0) {
        internal.refreshNow({ restartTicker: false });
        handleClockUpdate();
      }
      syncGlobalPage?.();
    } finally {
      handlingAppShow = false;
    }
  }

  function removeAppShowListener(registration: AppShowRegistration): void {
    try {
      Reflect.apply(registration.offAppShow, registration.host, [registration.listener]);
    } catch {
      // 隔离宿主的撤销异常，已失效的回调不会再更新页面。
    }
  }

  function replaceAppShowRegistration(next: AppShowRegistration | undefined): void {
    const previous = appShowRegistration;
    // 先切换身份。旧宿主撤销时可能同步触发生命周期，不能在返回后覆盖新登记。
    appShowRegistration = next;
    if (previous !== undefined && previous !== next) {
      removeAppShowListener(previous);
    }
  }

  function registerAppShow(wxHost: Record<string, unknown>): AppShowRegistration {
    const onAppShow = wxHost['onAppShow'];
    const offAppShow = wxHost['offAppShow'];
    if (!isListenerRegistrar(onAppShow) || !isListenerRegistrar(offAppShow)) {
      throw new Error('wx.onAppShow/wx.offAppShow is unavailable');
    }

    const registration: AppShowRegistration = {
      host: wxHost,
      offAppShow,
      listener: () => {
        if (appShowRegistration === registration) {
          handleAppShow();
        }
      },
    };
    try {
      Reflect.apply(onAppShow, wxHost, [registration.listener]);
    } catch (error) {
      removeAppShowListener(registration);
      throw error;
    }
    return registration;
  }

  function hasAnyBehaviorActivePage(): boolean {
    for (const record of activePages.values()) {
      if (record.sources.has('behavior')) {
        return true;
      }
    }
    return false;
  }

  function registerBehaviorAppShow(attempt: { cancelled: boolean }): 'expired' | undefined {
    const wxHost = readWxGlobal();
    if (wxHost === undefined || appShowRegistration?.host === wxHost || prepareGlobalAppShow !== undefined) {
      return;
    }
    if (attempt.cancelled) return 'expired';
    const previous = appShowRegistration;
    let registration: AppShowRegistration;
    try {
      registration = registerAppShow(wxHost);
    } catch {
      // 逐页恢复监听可选。缺少接口或登记抛错时不自动重试。
      return;
    }
    // 登记中末页退出即失效，即使同页又显示，也不能把旧回调交给新订阅。
    const replaced = appShowRegistration !== undefined && appShowRegistration !== previous;
    if (attempt.cancelled || !hasAnyBehaviorActivePage() || prepareGlobalAppShow !== undefined || replaced) {
      removeAppShowListener(registration);
      return attempt.cancelled ? 'expired' : undefined;
    }
    replaceAppShowRegistration(registration);
  }

  function syncBehaviorAppShow(fromMicrotask = false): void {
    if (!hasAnyBehaviorActivePage()) {
      behaviorRecovery = undefined;
      if (pendingBehavior !== undefined) {
        pendingBehavior.cancelled = true;
      }
      if (prepareGlobalAppShow === undefined) {
        replaceAppShowRegistration(undefined);
      }
      return;
    }
    // 登记中重入的逐页需求由外层返回时统一复核，避免同页重显或多页接入递归注册。
    if (
      pendingBehavior !== undefined ||
      registeringGlobal ||
      prepareGlobalAppShow !== undefined ||
      behaviorRecovery?.waitFor === 'microtask'
    ) {
      return;
    }

    // 先消费待办，再进入宿主。登记中同步重显触发的追时不能递归消费同一个待办。
    behaviorRecovery = undefined;
    try {
      const limit = fromMicrotask ? 1 : 2;
      for (let index = 0; index < limit; index += 1) {
        pendingBehavior = { cancelled: false };
        if (
          registerBehaviorAppShow(pendingBehavior) !== 'expired' ||
          appShowRegistration !== undefined ||
          prepareGlobalAppShow !== undefined ||
          !hasAnyBehaviorActivePage()
        ) {
          return;
        }
      }
    } finally {
      pendingBehavior = undefined;
    }

    // 同步补登仍过期时仅排一次微任务。若再次过期，等原有时钟推进或下一次页面事件。
    if (fromMicrotask) {
      behaviorRecovery = { waitFor: 'update' };
      return;
    }
    behaviorRecovery = { waitFor: 'microtask' };
    const recovery = behaviorRecovery;
    void Promise.resolve().then(() => {
      if (behaviorRecovery !== recovery) return;
      behaviorRecovery = undefined;
      syncBehaviorAppShow(true);
    });
  }

  function canWriteToPage(page: object): boolean {
    if (!isObjectRecord(page)) {
      return false;
    }
    try {
      return isAnyFn(page['setData']);
    } catch {
      return false;
    }
  }

  function activatePage(page: object, source: PageActivationSource, isCurrent?: () => boolean): boolean {
    if (disposedPages.has(page) || !canWriteToPage(page) || hasConflictingBusinessFields(page)) {
      return false;
    }

    // 追时会同步通知业务订阅者，页面可能在通知返回前隐藏、卸载或切换绑定。
    const activation = {};
    pendingActivations[source].set(page, activation);
    internal.refreshNow({ restartTicker: false });
    if (pendingActivations[source].get(page) !== activation) {
      return false;
    }
    const canActivate = isCurrent?.() !== false && canWriteToPage(page) && !hasConflictingBusinessFields(page);
    if (pendingActivations[source].get(page) !== activation) {
      return false;
    }
    pendingActivations[source].delete(page);
    if (!canActivate || disposedPages.has(page)) {
      return false;
    }

    const record: ActivePageRecord = activePages.get(page) ?? {
      sources: new Set(),
      lastWrittenSnapshot: undefined,
    };
    record.sources.add(source);
    activePages.set(page, record);
    ensureClockSubscribed();
    if (source === 'behavior') {
      syncBehaviorAppShow();
    }

    if (record.sources.has(source)) {
      writeSnapshotToPage(page, record, clock.getSnapshot());
    }
    return activePages.get(page) === record && record.sources.has(source);
  }

  function deactivatePage(page: object, source: PageActivationSource): void {
    pendingActivations[source].delete(page);
    const existing = activePages.get(page);
    if (existing === undefined) {
      return;
    }
    existing.sources.delete(source);
    if (existing.sources.size === 0) {
      activePages.delete(page);
      releaseClockIfIdle();
    }
    if (source === 'behavior') {
      syncBehaviorAppShow();
    }
  }

  function deactivateSourceFromAllPages(source: PageActivationSource): void {
    pendingActivations[source] = new WeakMap();
    for (const [page, record] of Array.from(activePages.entries())) {
      if (!record.sources.has(source)) {
        continue;
      }
      record.sources.delete(source);
      if (record.sources.size === 0) {
        activePages.delete(page);
      }
    }
    releaseClockIfIdle();
    if (source === 'behavior') {
      syncBehaviorAppShow();
    }
  }

  function disposePage(page: object): void {
    disposedPages.add(page);
    pendingActivations.behavior.delete(page);
    pendingActivations.global.delete(page);
    const existing = activePages.get(page);
    if (existing === undefined) {
      return;
    }
    const hadBehavior = existing.sources.has('behavior');
    activePages.delete(page);
    releaseClockIfIdle();
    if (hadBehavior) {
      syncBehaviorAppShow();
    }
  }

  function acquireGlobalAppShow(wxHost: Record<string, unknown>, prepare: () => (() => void) | undefined): () => void {
    if (registeringGlobal) {
      throw new Error('wx.onAppShow registration already in progress');
    }
    registeringGlobal = true;
    try {
      // 全局绑定必须拿到已成功登记的监听，不能依赖尚可能抛错的逐页登记。
      const registration = appShowRegistration?.host === wxHost ? appShowRegistration : registerAppShow(wxHost);
      behaviorRecovery = undefined;
      prepareGlobalAppShow = prepare;
      replaceAppShowRegistration(registration);
    } finally {
      registeringGlobal = false;
      if (appShowRegistration === undefined && hasAnyBehaviorActivePage()) {
        // 全局登记失败时，恢复登记期间新出现的逐页需求。
        syncBehaviorAppShow();
      }
    }
    return () => {
      if (prepareGlobalAppShow === prepare) {
        prepareGlobalAppShow = undefined;
        if (!hasAnyBehaviorActivePage()) {
          replaceAppShowRegistration(undefined);
        }
      }
    };
  }

  return {
    activatePage,
    deactivatePage,
    deactivateSourceFromAllPages,
    disposePage,
    acquireGlobalAppShow,
  };
}
