/**
 * 服务端渲染测试的 zustand 播种：renderToStaticMarkup 走 useSyncExternalStore 的 getServerSnapshot，
 * zustand 这时读的是 store 的**初始**状态（getInitialState），setState 改的当前状态渲染里看不到——
 * 两边一起写，组件在静态渲染里才拿得到测试摆好的状态。
 */
interface SeedableStore<T> {
  setState(partial: Partial<T>): void;
  getInitialState(): T;
}

export function seedStore<T>(store: SeedableStore<T>, partial: Partial<T>): void {
  store.setState(partial);
  Object.assign(store.getInitialState() as object, partial);
}
