import { isObjectRecord, isRecordLike } from '../core/index.js';
import type { MiniProgramBehavior, MiniProgramBehaviorDefinition, ParsedSdkVersion } from './types.js';

export type AnyFn = (...args: unknown[]) => unknown;
export type VoidListener = (event?: unknown) => void;
export type ListenerRegistrar = (listener: VoidListener) => void;
export type GlobalBehaviorConstructor = (definition: MiniProgramBehaviorDefinition) => MiniProgramBehavior;
export type GetCurrentPagesFn = () => unknown;
export type ConsoleWarnFn = (message: string) => void;

const SDK_VERSION_PATTERN = /^\s*(\d+)\.(\d+)\.(\d+)(?:$|[.\-+])/;

export const MIN_GLOBAL_SDK_VERSION: ParsedSdkVersion = {
  major: 3,
  minor: 5,
  patch: 5,
};

export const MIN_BEHAVIOR_SDK_VERSION: ParsedSdkVersion = {
  major: 2,
  minor: 9,
  patch: 2,
};

export function isAnyFn(value: unknown): value is AnyFn {
  return typeof value === 'function';
}

export function isListenerRegistrar(value: unknown): value is ListenerRegistrar {
  return typeof value === 'function';
}

export function isGlobalBehaviorConstructor(value: unknown): value is GlobalBehaviorConstructor {
  return typeof value === 'function';
}

export function isGetCurrentPagesFn(value: unknown): value is GetCurrentPagesFn {
  return typeof value === 'function';
}

export function isConsoleWarnFn(value: unknown): value is ConsoleWarnFn {
  return typeof value === 'function';
}

export function readGlobalObject(): Record<string, unknown> | undefined {
  const root: unknown = globalThis;
  return isRecordLike(root) ? root : undefined;
}

export function readWxGlobal(): Record<string, unknown> | undefined {
  const root = readGlobalObject();
  if (root === undefined) {
    return undefined;
  }
  try {
    const wxValue = root['wx'];
    return isRecordLike(wxValue) ? wxValue : undefined;
  } catch {
    return undefined;
  }
}

export function readGlobalBehavior(): GlobalBehaviorConstructor | undefined {
  const root = readGlobalObject();
  if (root === undefined) {
    return undefined;
  }
  try {
    const behaviorValue = root['Behavior'];
    return isGlobalBehaviorConstructor(behaviorValue) ? behaviorValue : undefined;
  } catch {
    return undefined;
  }
}

export function readGetCurrentPages(): GetCurrentPagesFn | undefined {
  const root = readGlobalObject();
  if (root === undefined) {
    return undefined;
  }
  try {
    const fn = root['getCurrentPages'];
    return isGetCurrentPagesFn(fn) ? fn : undefined;
  } catch {
    return undefined;
  }
}

export function safeCallMethod(host: Record<string, unknown>, methodName: string, args: unknown[]): unknown {
  const fn = host[methodName];
  if (!isAnyFn(fn)) {
    return undefined;
  }
  return Reflect.apply(fn, host, args);
}

export function emitConsoleWarn(message: string): void {
  const root = readGlobalObject();
  if (root === undefined) {
    return;
  }
  try {
    const consoleObj = root['console'];
    if (!isRecordLike(consoleObj)) {
      return;
    }
    const warnFn = consoleObj['warn'];
    if (!isConsoleWarnFn(warnFn)) {
      return;
    }
    Reflect.apply(warnFn, consoleObj, [message]);
  } catch {
    // 控制台日志缺失或抛错时静默隔离，不影响回滚和返回值
  }
}

export function parseSdkVersion(raw: string): ParsedSdkVersion | undefined {
  const match = SDK_VERSION_PATTERN.exec(raw);
  if (match === null) {
    return undefined;
  }
  const majorStr = match[1];
  const minorStr = match[2];
  const patchStr = match[3];
  if (majorStr === undefined || minorStr === undefined || patchStr === undefined) {
    return undefined;
  }
  const major = Number(majorStr);
  const minor = Number(minorStr);
  const patch = Number(patchStr);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return undefined;
  }
  return { major, minor, patch };
}

export function compareSdkVersion(left: ParsedSdkVersion, right: ParsedSdkVersion): -1 | 0 | 1 {
  if (left.major !== right.major) {
    return left.major < right.major ? -1 : 1;
  }
  if (left.minor !== right.minor) {
    return left.minor < right.minor ? -1 : 1;
  }
  if (left.patch !== right.patch) {
    return left.patch < right.patch ? -1 : 1;
  }
  return 0;
}

function readSdkVersionFromInfoObject(info: unknown): string | undefined {
  if (!isObjectRecord(info)) {
    return undefined;
  }
  try {
    const raw = info['SDKVersion'];
    if (typeof raw !== 'string') {
      return undefined;
    }
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

export function readSdkVersion(wxHost: Record<string, unknown> | undefined): {
  raw: string | undefined;
  parsed: ParsedSdkVersion | undefined;
} {
  if (wxHost === undefined) {
    return { raw: undefined, parsed: undefined };
  }

  try {
    const getAppBaseInfo = wxHost['getAppBaseInfo'];
    if (isAnyFn(getAppBaseInfo)) {
      const baseInfo = Reflect.apply(getAppBaseInfo, wxHost, []);
      const raw = readSdkVersionFromInfoObject(baseInfo);
      if (raw !== undefined) {
        const parsed = parseSdkVersion(raw);
        if (parsed !== undefined) {
          return { raw, parsed };
        }
      }
    }
  } catch {
    // 读取基础信息失败时回退到系统信息接口
  }

  try {
    const getSystemInfoSync = wxHost['getSystemInfoSync'];
    if (isAnyFn(getSystemInfoSync)) {
      const systemInfo = Reflect.apply(getSystemInfoSync, wxHost, []);
      const raw = readSdkVersionFromInfoObject(systemInfo);
      if (raw !== undefined) {
        const parsed = parseSdkVersion(raw);
        if (parsed !== undefined) {
          return { raw, parsed };
        }
      }
    }
  } catch {
    // 无法读取版本时不猜测版本号
  }

  return { raw: undefined, parsed: undefined };
}
