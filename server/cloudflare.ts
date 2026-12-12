import { z } from "zod";
import type { Account } from "../shared/types.js";
import type { Credentials } from "./store.js";

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

interface CloudflareResponse<T> {
  success: boolean;
  result: T;
  errors?: { message: string; code?: number }[];
  result_info?: { total_pages?: number; page?: number; cursor?: string };
}
export type ManagedAccount = Account & { credentials: Credentials };

export class Cloudflare {
  constructor(
    private token: string,
    private transport: typeof fetch = fetch,
  ) {}

  async call<T>(
    path: string,
    options: { method?: string; body?: unknown; jurisdiction?: string } = {},
  ): Promise<{ result: T; info?: CloudflareResponse<T>["result_info"] }> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
    };
    if (options.body !== undefined)
      headers["Content-Type"] = "application/json";
    if (options.jurisdiction && options.jurisdiction !== "default")
      headers["cf-r2-jurisdiction"] = options.jurisdiction;
    let response: Response;
    let text: string;
    const signal = AbortSignal.timeout(30_000);
    try {
      response = await this.transport(
        `https://api.cloudflare.com/client/v4${path}`,
        {
          method: options.method ?? "GET",
          headers,
          body:
            options.body === undefined
              ? undefined
              : JSON.stringify(options.body),
          signal,
        },
      );
      text = await response.text();
    } catch (error) {
      if (
        signal.aborted ||
        (error instanceof Error &&
          (error.name === "TimeoutError" || error.name === "AbortError"))
      ) {
        throw new ApiError(504, "请求 Cloudflare 超时，请稍后重试");
      }
      throw new ApiError(502, "无法连接 Cloudflare API，请检查网络");
    }
    const status = response.status === 401 || response.status === 403
      ? 403
      : response.status === 429 ? 429 : 502;
    if (!text && response.ok && (options.method === "DELETE" || options.method === "PUT"))
      return { result: undefined as T };
    let data: CloudflareResponse<T>;
    try {
      data = JSON.parse(text) as CloudflareResponse<T>;
    } catch {
      throw new ApiError(
        status,
        `Cloudflare 返回了非 JSON 响应 (${response.status})`,
      );
    }
    if (!data || typeof data !== "object" || Array.isArray(data))
      throw new ApiError(status, "Cloudflare 响应格式异常");
    if (!response.ok || data.success === false) {
      const errors = Array.isArray(data.errors)
        ? data.errors.filter((error) => typeof error?.message === "string")
        : [];
      const message =
        errors
          .map(
            (error) =>
              `${error.message}${error.code ? ` (${error.code})` : ""}`,
          )
          .join("；") || `Cloudflare 请求失败 (${response.status})`;
      throw new ApiError(status, message, errors);
    }
    if (data.success !== true || (!options.method && data.result == null))
      throw new ApiError(502, "Cloudflare 响应缺少有效结果");
    return { result: data.result, info: data.result_info };
  }

  async list<T>(path: string): Promise<T[]> {
    const result: T[] = [];
    for (let page = 1; page <= 1000; page++) {
      const separator = path.includes("?") ? "&" : "?";
      const response = await this.call<T[]>(
        `${path}${separator}page=${page}&per_page=50`,
      );
      if (!Array.isArray(response.result))
        throw new ApiError(502, "Cloudflare 返回的列表格式异常");
      result.push(...response.result);
      if (page >= (response.info?.total_pages ?? 1)) return result;
    }
    throw new ApiError(502, "分页超过处理上限，请缩小查询范围");
  }
}

export const cfId = z
  .string()
  .regex(/^[a-f0-9]{32}$/i, "请输入 32 位 Cloudflare ID");
export const jurisdictionSchema = z.enum(["default", "eu", "fedramp", "us"]);
export const dnsSchema = z
  .object({
    type: z.enum([
      "A",
      "AAAA",
      "CNAME",
      "MX",
      "TXT",
      "NS",
      "SRV",
      "CAA",
      "PTR",
      "HTTPS",
      "SVCB",
      "CERT",
      "DNSKEY",
      "DS",
      "LOC",
      "NAPTR",
      "SMIMEA",
      "SSHFP",
      "TLSA",
      "URI",
    ]),
    name: z.string().trim().min(1).max(253),
    content: z.string().max(65535).optional(),
    ttl: z
      .number()
      .int()
      .refine(
        (value) => value === 1 || (value >= 30 && value <= 86400),
        "TTL 应为自动或 30–86400 秒",
      ),
    proxied: z.boolean().optional(),
    priority: z.number().int().min(0).max(65535).optional(),
    comment: z.string().max(500).optional(),
    tags: z.array(z.string().max(500)).max(100).optional(),
    data: z.record(z.string(), z.unknown()).optional(),
  })
  .superRefine((record, context) => {
    if (!record.content && !record.data)
      context.addIssue({ code: "custom", message: "填写记录内容或结构化数据" });
    if (record.proxied && !["A", "AAAA", "CNAME"].includes(record.type))
      context.addIssue({ code: "custom", message: "该记录类型不支持代理" });
  });

export function accountClient(account: ManagedAccount): Cloudflare {
  return new Cloudflare(account.credentials.token);
}
export function bucketPath(account: ManagedAccount, bucket: string): string {
  return `/accounts/${account.accountId}/r2/buckets/${encodeURIComponent(bucket)}`;
}
