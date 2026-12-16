export class RequestError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export function isDemoMode(): boolean {
  return (
    typeof window !== "undefined" &&
    /^\/demo(?:\/|$)/.test(window.location.pathname)
  );
}

export async function api<T>(
  path: string,
  options: { method?: string; body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
  if (isDemoMode()) {
    const { demoRequest } = await import("./demo");
    return demoRequest<T>(path, options);
  }
  const headers: Record<string, string> = { "X-CloudSeed-Request": "1" };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method: options.method ?? "GET",
      credentials: "same-origin",
      signal: options.signal,
      headers,
      body:
        options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new RequestError(0, "无法连接服务，请检查网络或服务状态");
  }
  if (response.status === 401 && path !== "/auth/login" && path !== "/auth/setup")
    window.dispatchEvent(new Event("session-expired"));
  let data: unknown;
  try {
    data = await response.json();
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new RequestError(
      response.ok ? 502 : response.status,
      `服务响应格式异常 (${response.status})`,
    );
  }
  if (!response.ok) {
    const message = data && typeof data === "object" && "error" in data
      ? data.error
      : undefined;
    throw new RequestError(
      response.status,
      typeof message === "string" && message ? message : `请求失败 (${response.status})`,
    );
  }
  if (!data || typeof data !== "object")
    throw new RequestError(502, "服务响应格式异常");
  return data as T;
}

export function downloadJson(filename: string, value: unknown): void {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(value, null, 2)], { type: "application/json" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return "0 B";
  const index = Math.min(4, Math.floor(Math.log(size) / Math.log(1024)));
  return `${(size / 1024 ** index).toLocaleString("zh-CN", { maximumFractionDigits: 1 })} ${["B", "KiB", "MiB", "GiB", "TiB"][index]}`;
}

export function formatDate(value?: string): string {
  return value
    ? new Date(value).toLocaleString("zh-CN", { hour12: false })
    : "—";
}

const zonePlanLabels = new Map([
  ["free", "Free"],
  ["free website", "Free"],
  ["pro", "Pro"],
  ["pro website", "Pro"],
  ["business", "Business"],
  ["business website", "Business"],
  ["enterprise", "Enterprise"],
  ["enterprise website", "Enterprise"],
]);

export function formatZonePlan(name?: string): string {
  const value = name?.trim();
  return value ? (zonePlanLabels.get(value.toLowerCase()) ?? value) : "—";
}

export function formatStorageClass(value?: string): string {
  if (value === "InfrequentAccess") return "低频存储";
  return !value || value === "Standard" ? "标准存储" : value;
}

export function r2ObjectUrl(domain: string, key: string): string {
  return `https://${domain}/${key.split("/").map(encodeURIComponent).join("/")}`;
}
