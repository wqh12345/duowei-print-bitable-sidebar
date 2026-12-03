const API_BASE = "https://bitable-print.lundong.com.cn/bitable/print/authorization/sidebar";
const TOKEN_KEY = "daoyinbao_user_info";
export const SIDEBAR_AUTH_CALLBACK_ORIGIN = "https://manage.lundong.com.cn";
export const SIDEBAR_AUTH_CALLBACK_TYPE = "duowei-sidebar-auth-callback";

export type SidebarAuthCallbackMessage = {
  type: typeof SIDEBAR_AUTH_CALLBACK_TYPE;
  phase: "status" | "return";
  outcome: "cancel" | "success" | "failure";
  uuid: string;
};

export function readSidebarAuthCallbackMessage(
  event: Pick<MessageEvent, "origin" | "source" | "data">,
  iframeWindow: MessageEventSource | null,
  uuid: string,
): SidebarAuthCallbackMessage | null {
  if (!iframeWindow || event.origin !== SIDEBAR_AUTH_CALLBACK_ORIGIN || event.source !== iframeWindow) return null;
  const data: unknown = event.data;
  if (!data || typeof data !== "object") return null;
  const message = data as Partial<SidebarAuthCallbackMessage>;
  if (message.type !== SIDEBAR_AUTH_CALLBACK_TYPE
    || (message.phase !== "status" && message.phase !== "return")
    || (message.outcome !== "cancel" && message.outcome !== "success" && message.outcome !== "failure")
    || typeof message.uuid !== "string") return null;
  // A rejected authorization can lose every callback parameter. Only that failure may omit UUID.
  if (message.uuid !== uuid && !(message.uuid === "" && message.outcome === "failure")) return null;
  return message as SidebarAuthCallbackMessage;
}

type ApiResponse<T> = { code: number; msg?: string; result: T };

export type SidebarPermissionResult = {
  printBaoInstalled: boolean;
  orderType: 0 | 1;
  status: 0 | 1;
  displayText?: string;
};

export function getTrialRenewalMessage(result: SidebarPermissionResult): string | null {
  if (!result.printBaoInstalled || result.orderType !== 1 || result.status !== 0) return null;
  return result.displayText?.trim() ? result.displayText : null;
}

export type SidebarEntitlement = "allowed" | "install" | "renew";

export function classifySidebarPermission(result: SidebarPermissionResult): SidebarEntitlement {
  if (!result.printBaoInstalled) return "install";
  return result.status === 0 ? "allowed" : "renew";
}

export class SidebarAuthorizationError extends Error {
  readonly code?: number;

  constructor(message: string, code?: number) {
    super(message);
    this.name = "SidebarAuthorizationError";
    this.code = code;
  }
}

export function sidebarTokenStorageKey(tenantKey: string): string {
  const key = typeof tenantKey === "string" ? tenantKey.trim() : "";
  if (!key) throw new SidebarAuthorizationError("无法获取租户信息，请重试");
  return `${key}_${TOKEN_KEY}`;
}

export function readSidebarToken(storage: Storage, tenantKey: string): string | null {
  return storage.getItem(sidebarTokenStorageKey(tenantKey))?.trim() || null;
}

export function saveSidebarToken(storage: Storage, tenantKey: string, token: string): void {
  storage.setItem(sidebarTokenStorageKey(tenantKey), token);
}

export function clearSidebarToken(storage: Storage, tenantKey: string): void {
  storage.removeItem(sidebarTokenStorageKey(tenantKey));
}

export function buildSidebarAuthorizationUrl(uuid: string): string {
  const redirect = new URL("/dayinbao.html", SIDEBAR_AUTH_CALLBACK_ORIGIN);
  redirect.searchParams.set("uuid", uuid);
  const authorize = new URL("https://accounts.feishu.cn/open-apis/authen/v1/authorize");
  authorize.searchParams.set("client_id", "cli_9feb186350fe900e");
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("redirect_uri", redirect.toString());
  return authorize.toString();
}

async function requestApi<T>(url: string, options: RequestInit, fetchImpl: typeof fetch): Promise<ApiResponse<T>> {
  const response = await fetchImpl(url, options);
  if (!response.ok) throw new SidebarAuthorizationError("授权服务暂时不可用，请稍后重试");
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || typeof (body as ApiResponse<T>).code !== "number") {
    throw new SidebarAuthorizationError("授权服务返回异常，请稍后重试");
  }
  return body as ApiResponse<T>;
}

export async function checkSidebarPermission(token: string, signal?: AbortSignal, fetchImpl: typeof fetch = fetch): Promise<SidebarPermissionResult> {
  const response = await requestApi<unknown>(API_BASE + "/permissions", {
    signal,
    headers: { Authorization: "Bearer " + token },
  }, fetchImpl);
  if (response.code === 99991663) throw new SidebarAuthorizationError("权限令牌失效", response.code);
  if (response.code !== 0) throw new SidebarAuthorizationError(response.msg || "授权验证失败，请稍后重试", response.code);
  const result = response.result;
  if (!result || typeof result !== "object") {
    throw new SidebarAuthorizationError("套餐权限信息异常，请稍后重试");
  }
  const permission = result as Partial<SidebarPermissionResult>;
  if (typeof permission.printBaoInstalled !== "boolean"
    || (permission.orderType !== 0 && permission.orderType !== 1)
    || (permission.status !== 0 && permission.status !== 1)) {
    throw new SidebarAuthorizationError("套餐权限信息异常，请稍后重试");
  }
  return {
    printBaoInstalled: permission.printBaoInstalled,
    orderType: permission.orderType,
    status: permission.status,
    ...(typeof permission.displayText === "string" ? { displayText: permission.displayText } : {}),
  };
}

function waitForNextPoll(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    function onAbort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function pollSidebarToken(
  uuid: string,
  signal: AbortSignal,
  options: {
    fetchImpl?: typeof fetch;
    intervalMs?: number;
    timeoutMs?: number;
    now?: () => number;
    wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  } = {},
): Promise<string> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const intervalMs = options.intervalMs ?? 2000;
  const timeoutMs = options.timeoutMs ?? 120000;
  const now = options.now ?? Date.now;
  const wait = options.wait ?? waitForNextPoll;
  const deadline = now() + timeoutMs;
  const url = new URL(API_BASE + "/cache");
  url.searchParams.set("uuid", uuid);

  while (now() < deadline) {
    if (signal.aborted) throw signal.reason;
    await wait(Math.min(intervalMs, deadline - now()), signal);
    if (signal.aborted) throw signal.reason;
    if (now() >= deadline) break;
    const response = await requestApi<unknown>(url.toString(), { signal }, fetchImpl);
    if (response.code === 404) continue;
    if (response.code === 0 && typeof response.result === "string" && response.result.trim()) {
      return response.result.trim();
    }
    throw new SidebarAuthorizationError(response.msg || "获取登录结果失败，请重新登录", response.code);
  }
  throw new SidebarAuthorizationError("登录等待超时，请重新登录");
}
