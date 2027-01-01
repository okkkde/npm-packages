import { isObjectRecord } from '../core/index.js';
import { isAnyFn } from './host.js';

type CallbackName = 'success' | 'fail' | 'complete';

function inheritedDescriptor(
  prototype: object | null,
  name: CallbackName | 'constructor',
): PropertyDescriptor | undefined {
  const visited = new Set<object>();
  while (prototype !== null) {
    if (visited.has(prototype)) {
      throw new TypeError('Invalid wx.request options prototype');
    }
    visited.add(prototype);
    const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
    if (descriptor !== undefined) {
      return descriptor;
    }
    prototype = Reflect.getPrototypeOf(prototype);
  }
  return undefined;
}

export function withRequestCallbacks(
  options: unknown,
  onSuccess: (response: unknown) => void,
  onFailure: () => void,
): object | undefined {
  try {
    if (!isObjectRecord(options)) {
      return undefined;
    }

    const prototype = Reflect.getPrototypeOf(options);
    const constructor = inheritedDescriptor(prototype, 'constructor');
    if (constructor !== undefined && constructor.value !== Object) {
      // 不能用普通对象的浅复制保留类实例的私有字段或原生内部状态。
      return undefined;
    }
    const descriptors = Object.getOwnPropertyDescriptors(options);
    let wrappedOptions: object | undefined;

    function wrap(name: CallbackName, observe: (response: unknown) => void): boolean {
      const descriptor = Object.prototype.hasOwnProperty.call(descriptors, name)
        ? descriptors[name]
        : inheritedDescriptor(prototype, name);
      if (descriptor !== undefined && !('value' in descriptor)) {
        return false;
      }
      const callback: unknown = descriptor?.value;
      if (callback !== undefined && !isAnyFn(callback)) {
        return false;
      }

      const replacement: PropertyDescriptor = {
        configurable: descriptor?.configurable ?? true,
        enumerable: descriptor?.enumerable ?? true,
        writable: descriptor?.writable ?? true,
        value: function (this: unknown, ...args: unknown[]): unknown {
          observe(args[0]);
          if (isAnyFn(callback)) {
            return Reflect.apply(callback, this === wrappedOptions ? options : this, args);
          }
          return undefined;
        },
      };
      Object.defineProperty(descriptors, name, { value: replacement, enumerable: true, configurable: true });
      return true;
    }

    if (!wrap('success', onSuccess) || !wrap('fail', onFailure) || !wrap('complete', onFailure)) {
      return undefined;
    }

    const copy: unknown = Object.create(prototype, descriptors);
    if (isObjectRecord(copy)) {
      wrappedOptions = copy;
    }
    return wrappedOptions;
  } catch {
    return undefined;
  }
}
