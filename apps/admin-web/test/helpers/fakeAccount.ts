/**
 * 单测用的假账户提供方（ext/account 扩展点）。
 *
 * 公共面的用例只该验「挂点有没有接对」，不该依赖本发行自带的那个提供方——它的具体行为由它自己那组用例覆盖。
 * 所以这里给一个最小提供方：代管 id 用中性的 `managed:demo`，文案用中性占位串，用例按这些值断言。
 */
import { accountProvider, registerAccountProvider, type AccountBlockingRow, type AccountProvider } from '../../src/ext/account/registry';

/** 假提供方认的「代管选中记录」。 */
export const FAKE_MANAGED_ID = 'managed:demo';

export const FAKE_ACCOUNT_WORDS = {
  blocked: '示例：代管模型还差一步',
  action: '去补上',
  hint: '去补上代管模型缺的那一步',
  note: '示例：当前用的是账户代管的模型',
  startExtra: '示例：登录即可免配置',
} as const;

export interface FakeAccountOptions {
  /** 命中后会出 keyBlock 的体检项 key（缺省 brain；传 null = 永不出）。 */
  blockOn?: string | null;
  loggedIn?: boolean;
  supported?: boolean;
}

/** 造一个假提供方（不注册）。 */
export function fakeAccountProvider(options: FakeAccountOptions = {}): AccountProvider {
  const { blockOn = 'brain', loggedIn = true, supported = true } = options;
  return {
    id: 'fake',
    useSession: () => ({ supported, loaded: true, loggedIn, ...(loggedIn ? { name: '示例账户' } : {}) }),
    useKeyBlock: (blocking: readonly AccountBlockingRow[]) => {
      if (blockOn === null || !blocking.some((row) => row.key === blockOn)) return undefined;
      const others = blocking.filter((row) => row.key !== blockOn);
      return { text: FAKE_ACCOUNT_WORDS.blocked, action: FAKE_ACCOUNT_WORDS.action, others, open: () => undefined };
    },
    useKeyAction: () => ({ hint: FAKE_ACCOUNT_WORDS.hint, open: () => undefined }),
    useManagedActiveNote: () => FAKE_ACCOUNT_WORDS.note,
    isManagedActiveId: (value: string) => value === FAKE_MANAGED_ID,
    StartNotice: () => FAKE_ACCOUNT_WORDS.startExtra,
  };
}

/**
 * 在一组用例里换上假提供方，返回复原函数（本发行自带的提供方在模块求值期已注册，用例跑完要还回去）。
 * 用法：`const restore = useFakeAccount(); afterEach(restore);`
 */
export function useFakeAccount(options: FakeAccountOptions = {}): () => void {
  const previous = accountProvider();
  registerAccountProvider(fakeAccountProvider(options));
  return () => registerAccountProvider(previous);
}
