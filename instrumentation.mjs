const instrumented = Symbol('dsh-performance-monitor.instrumented');

/** True for event families whose listener wall time can diagnose task latency. */
export function isMonitoredEvent(name) {
  return /^(?:tools|session|turn|step|llm|agent|subagent)\//.test(name);
}

function isThenable(value) {
  // Only handle native promises. Accessing an arbitrary then getter would add
  // side effects to the listener we are meant to observe without changing.
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false;
  try {
    return value instanceof Promise;
  } catch {
    return false;
  }
}

function isWrappable(listener) {
  // Reading a property of a primitive or null would throw and break registration.
  return typeof listener === 'function' || (typeof listener === 'object' && listener !== null);
}

/**
 * Measure one listener without owning its decision or changing its result.
 * The caller registers the returned callback and keeps its disposer.
 */
export function wrapListener({ listener, phase, source, identify, record, now }) {
  if (!isWrappable(listener) || listener[instrumented]) return listener;
  const wrapped = function (...args) {
    let identity;
    try {
      identity = identify(args) ?? {};
    } catch {
      identity = {};
    }
    if (identity.eventType === 'plugin:dsh-performance-monitor/timing') {
      // Do not let the monitor's own low-frequency persistence re-trigger
      // the listeners it is measuring and create an endless sampling loop.
      return Reflect.apply(listener, this, args)
    }
    const started = now();
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      const ms = Math.max(0, now() - started);
      try {
        record({ ...identity, kind: 'hook', phase, source: source || 'unknown', ms, mode: 'inclusive' });
      } catch {
        // Measurement must never change the monitored event's outcome.
      }
    };
    let result;
    try {
      result = Reflect.apply(listener, this, args);
    } catch (error) {
      finish();
      throw error;
    }
    if (!isThenable(result)) {
      finish();
      return result;
    }
    return result.then(
      value => { finish(); return value; },
      error => { finish(); throw error; },
    );
  };
  Object.defineProperty(wrapped, instrumented, { value: true });
  return wrapped;
}

/**
 * Intercept Cordis listener registration. Registration through the returned
 * listener still goes through Cordis, so normal lifecycle and disposers apply.
 */
export function installListenerInstrumentation(ctx, options) {
  const { record, identify, isTarget = isMonitoredEvent, now = () => performance.now() } = options;
  const ownName = ctx.fiber?.name;
  return ctx.on('internal/listener', function (name, listener, options) {
    try {
      if (name === 'internal/listener' || !isWrappable(listener) || listener[instrumented] || !isTarget(name)) return;
      const source = this.fiber?.name || 'unknown';
      if (source === ownName) return;
      const wrapped = wrapListener({ listener, phase: name, source, identify, record, now });
      if (wrapped === listener) return;
      // Cordis supplies the normalized EventOptions object; preserve it verbatim.
      return this.on(name, wrapped, options);
    } catch {
      // Instrumentation must never break registration: fall back to Cordis.
      return;
    }
  });
}

/** Extract only approved, bounded identity metadata from listener arguments. */
export function identifyArguments(args) {
  const first = args[0];
  const second = args[1];
  const sessionEvent = first?.type && first?.data ? first : second?.type && second?.data ? second : undefined;
  const exec = first?.callId !== undefined ? first : undefined;
  const sessionId = exec?.agent?.id ?? first?.agent?.id ?? (typeof first?.id === 'string' && !sessionEvent ? first.id : undefined);
  const data = sessionEvent?.data;
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(Number.isSafeInteger(data?.turn) ? { turn: data.turn } : {}),
    ...(Number.isSafeInteger(data?.step) ? { step: data.step } : {}),
    ...(typeof data?.callId === 'string' ? { callId: data.callId } : {}),
    ...(typeof exec?.callId === 'string' ? { callId: exec.callId } : {}),
    ...(typeof data?.name === 'string' ? { toolName: data.name.slice(0, 160) } : {}),
    ...(typeof exec?.name === 'string' ? { toolName: exec.name.slice(0, 160) } : {}),
    ...(sessionEvent?.type ? { eventType: sessionEvent.type.slice(0, 120) } : {}),
  };
}
