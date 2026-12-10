type ContextMethod<TCtx> = (ctx: TCtx, ...args: never[]) => unknown;

export type BoundContextMethods<TCtx, TMap extends Record<string, ContextMethod<TCtx>>> = {
  [K in keyof TMap]: TMap[K] extends (ctx: TCtx, ...args: infer TArgs) => infer TResult
    ? (...args: TArgs) => TResult
    : never;
};

export function installContextMethods<
  TOwner,
  TCtx,
  TMap extends Record<string, ContextMethod<TCtx>>,
>(proto: object, getCtx: (instance: TOwner) => TCtx, methods: TMap): void {
  for (const [name, fn] of Object.entries(methods)) {
    Object.defineProperty(proto, name, {
      configurable: true,
      writable: true,
      value(this: TOwner, ...args: never[]) {
        return fn(getCtx(this), ...args);
      },
    });
  }
}

export function bindContextMethods<TCtx, TMap extends Record<string, ContextMethod<TCtx>>>(
  ctx: TCtx,
  methods: TMap,
): BoundContextMethods<TCtx, TMap> {
  const out: Record<string, (...args: never[]) => unknown> = {};
  for (const [name, fn] of Object.entries(methods)) {
    out[name] = (...args: never[]) => fn(ctx, ...args);
  }
  return out as BoundContextMethods<TCtx, TMap>;
}
