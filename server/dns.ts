import { Router, type Response } from "express";
import { z } from "zod";
import {
  accountClient,
  ApiError,
  cfId,
  Cloudflare,
  dnsSchema,
  type ManagedAccount,
} from "./cloudflare.js";
import { hashToken } from "./security.js";
import type { Store } from "./store.js";
import type { DnsRecord, Zone } from "../shared/types.js";
import {
  describeDnsBatch,
  describeDnsUpdate,
  dnsRecordResource,
  type DnsBatchResult,
} from "../shared/audit.js";

const cf = (response: Response) => response.locals.cf as Cloudflare;
const zoneCacheTtlMs = 60_000;
const maxZoneCacheEntries = 500;
const zoneOwnershipCache = new Map<
  string,
  { zoneName: string; expiresAt: number }
>();

function zoneCacheKey(account: ManagedAccount, zoneId: string): string {
  return `${account.accountId}:${hashToken(account.credentials.token)}:${zoneId}`;
}

function rememberZone(
  account: ManagedAccount,
  zoneId: string,
  zoneName: string,
  now = Date.now(),
): void {
  const key = zoneCacheKey(account, zoneId);
  zoneOwnershipCache.delete(key);
  if (zoneOwnershipCache.size >= maxZoneCacheEntries) {
    const oldestKey = zoneOwnershipCache.keys().next().value;
    if (oldestKey !== undefined) zoneOwnershipCache.delete(oldestKey);
  }
  zoneOwnershipCache.set(key, { zoneName, expiresAt: now + zoneCacheTtlMs });
}

export function evictZoneCache(accountId?: string): void {
  if (!accountId) {
    zoneOwnershipCache.clear();
    return;
  }
  const prefix = `${accountId}:`;
  for (const key of zoneOwnershipCache.keys()) {
    if (key.startsWith(prefix)) zoneOwnershipCache.delete(key);
  }
}

export function dnsRoutes(store: Store): Router {
  const router = Router({ mergeParams: true });
  router.use((request, response, next) => {
    const account = store.getAccount(String(request.params.account));
    if (!account) return next(new ApiError(404, "账号不存在"));
    response.locals.account = account;
    response.locals.cf = accountClient(account);
    next();
  });
  router.get("/zones", async (_request, response) => {
    const account = response.locals.account as ManagedAccount;
    const zones = await cf(response).list<Zone & { account?: { id: string } }>(
      `/zones?account.id=${account.accountId}`,
    );
    const now = Date.now();
    for (const zone of zones) {
      if (zone.id && zone.name && zone.account?.id === account.accountId) {
        rememberZone(account, zone.id, zone.name, now);
      }
    }
    response.json(zones);
  });
  // 验证 Zone 归属，限制令牌可访问多个账号时的跨账号误操作
  router.use("/zones/:zone", async (request, response, next) => {
    const zoneId = cfId.parse(request.params.zone);
    const account = response.locals.account as ManagedAccount;
    const key = zoneCacheKey(account, zoneId);
    const now = Date.now();
    const cached = zoneOwnershipCache.get(key);
    if (cached && cached.expiresAt > now) {
      zoneOwnershipCache.delete(key);
      zoneOwnershipCache.set(key, cached);
      response.locals.zoneId = zoneId;
      response.locals.zoneName = cached.zoneName;
      next();
      return;
    }
    if (cached) zoneOwnershipCache.delete(key);
    const { result } = await cf(response).call<
      Zone & { account: { id: string } }
    >(`/zones/${zoneId}`);
    if (result.account.id !== account.accountId)
      throw new ApiError(403, "域名不属于当前账号");
    rememberZone(account, zoneId, result.name, Date.now());
    response.locals.zoneId = zoneId;
    response.locals.zoneName = result.name;
    next();
  });
  router.get("/zones/:zone/records", async (_request, response) => {
    response.json(
      await cf(response).list<DnsRecord>(
        `/zones/${response.locals.zoneId}/dns_records`,
      ),
    );
  });
  router.post("/zones/:zone/records", async (request, response) => {
    const input = dnsSchema.parse(request.body);
    response.locals.auditAttempt = {
      action: "新增 DNS 记录",
      resource: dnsRecordResource(input, response.locals.zoneName),
    };
    const { result } = await cf(response).call<DnsRecord>(
      `/zones/${response.locals.zoneId}/dns_records`,
      {
        method: "POST",
        body: input,
      },
    );
    store.audit(
      "新增 DNS 记录",
      response.locals.account.name,
      dnsRecordResource(result, `${input.name} (${input.type})`),
    );
    response.status(201).json(result);
  });
  router.patch("/zones/:zone/records/:record", async (request, response) => {
    const record = cfId.parse(request.params.record);
    const input = z
      .object(dnsSchema.shape)
      .partial()
      .superRefine((value, context) => {
        if (
          value.type &&
          value.proxied &&
          !["A", "AAAA", "CNAME"].includes(value.type)
        )
          context.addIssue({ code: "custom", message: "该记录类型不支持代理" });
      })
      .parse(request.body);
    if (!Object.keys(input).length)
      throw new ApiError(400, "未提供要修改的字段");
    response.locals.auditAttempt = describeDnsUpdate(
      input,
      response.locals.zoneName,
      record,
    );
    const { result } = await cf(response).call<DnsRecord>(
      `/zones/${response.locals.zoneId}/dns_records/${record}`,
      { method: "PATCH", body: input },
    );
    const audit = describeDnsUpdate(
      input,
      response.locals.zoneName,
      record,
      result,
    );
    store.audit(audit.action, response.locals.account.name, audit.resource);
    response.json(result);
  });
  router.delete("/zones/:zone/records/:record", async (request, response) => {
    const record = cfId.parse(request.params.record);
    response.locals.auditAttempt = {
      action: "删除 DNS 记录",
      resource: `${response.locals.zoneName} / ${record}`,
    };
    await cf(response).call(
      `/zones/${response.locals.zoneId}/dns_records/${record}`,
      { method: "DELETE" },
    );
    store.audit(
      "删除 DNS 记录",
      response.locals.account.name,
      `${response.locals.zoneName} / ${record}`,
    );
    response.json({ ok: true });
  });
  router.post("/zones/:zone/batch", async (request, response) => {
    const input = z
      .object({
        deletes: z
          .array(z.object({ id: cfId }))
          .max(200)
          .optional(),
        patches: z
          .array(z.object({ id: cfId, proxied: z.boolean() }))
          .max(200)
          .optional(),
        posts: z.array(dnsSchema).max(200).optional(),
      })
      .parse(request.body);
    const count =
      (input.deletes?.length ?? 0) +
      (input.patches?.length ?? 0) +
      (input.posts?.length ?? 0);
    if (count < 1 || count > 200)
      throw new ApiError(400, "每批操作 1–200 条记录");
    response.locals.auditAttempt = describeDnsBatch(
      input,
      response.locals.zoneName,
    );
    const { result } = await cf(response).call<DnsBatchResult>(
      `/zones/${response.locals.zoneId}/dns_records/batch`,
      { method: "POST", body: input },
    );
    const audit = describeDnsBatch(input, response.locals.zoneName, result);
    store.audit(
      audit.action,
      response.locals.account.name,
      audit.resource,
      "success",
      audit.detail,
    );
    response.json(result);
  });
  return router;
}
