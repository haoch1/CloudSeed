import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import express from "express";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Cloudflare, ApiError } from "../server/cloudflare.js";
import { verifyPassword } from "../server/security.js";
import { Store } from "../server/store.js";
import {
  cachedS3Client,
  destroyS3Clients,
  evictS3Clients,
} from "../server/r2.js";
import { compressMiddleware } from "../server/compress.js";
import { createApp } from "../server/app.js";
import { bootstrapAdmin } from "../server/auth.js";
import { evictZoneCache } from "../server/dns.js";
import { formatBytes, formatStorageClass } from "../src/api.js";
import { SkeletonLine, TableSkeleton } from "../src/Skeleton.js";
import { accountId, zoneId, recordId, createFixtures } from "./fixtures.js";

test("Cloudflare 客户端优雅处理非 JSON 响应、超时与网络异常", async () => {
  const htmlGateway = new Cloudflare(
    "test",
    async () =>
      new Response("<html>502 Bad Gateway</html>", {
        status: 502,
        headers: { "Content-Type": "text/html" },
      }),
  );
  await assert.rejects(
    htmlGateway.call("/zones"),
    (error: unknown) =>
      error instanceof ApiError &&
      error.status === 502 &&
      error.message.includes("非 JSON"),
  );

  const timeoutClient = new Cloudflare("test", async () => {
    const error = new Error("The operation timed out");
    error.name = "TimeoutError";
    throw error;
  });
  await assert.rejects(
    timeoutClient.call("/zones"),
    (error: unknown) =>
      error instanceof ApiError &&
      error.status === 504 &&
      error.message.includes("超时"),
  );

  const networkClient = new Cloudflare("test", async () => {
    throw new TypeError("fetch failed");
  });
  await assert.rejects(
    networkClient.call("/zones"),
    (error: unknown) =>
      error instanceof ApiError &&
      error.status === 502 &&
      error.message.includes("无法连接"),
  );
});

test("verifyPassword 对格式异常的哈希安全返回 false", () => {
  assert.equal(verifyPassword("password-123456", ""), false);
  assert.equal(verifyPassword("password-123456", "no-colon-here"), false);
  assert.equal(verifyPassword("password-123456", ":only-hash"), false);
});

test("Store 索引查询、单次扫描搜索翻页与过期上传清理", () => {
  const root = resolve("../../Temp/cloudseed/tests");
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, "opt-store-"));
  const store = new Store(directory);
  try {
    const first = store.saveAccount({
      name: "账号一",
      accountId: "a".repeat(32),
      credentials: { token: "tok-1" },
    });
    assert.equal(store.hasAccountId("a".repeat(32)), true);
    assert.equal(store.hasAccountId("a".repeat(32), first.id), false);
    assert.equal(store.hasAccountId("b".repeat(32)), false);

    store.audit("上传 R2 对象", "账号一", "bucket/alpha.txt");
    store.audit("上传 R2 对象", "账号一", "bucket/beta.txt");
    const page1 = store.listAudit(1, "alpha");
    assert.equal(page1.total, 1);
    assert.equal(page1.items.length, 1);
    const page2 = store.listAudit(2, "alpha");
    assert.equal(page2.total, 1);
    assert.equal(page2.items.length, 0);

    const oldTs = Date.now() - 10 * 24 * 60 * 60 * 1000;
    const recentTs = Date.now();
    store.db
      .prepare(
        "INSERT INTO uploads(id,account_id,bucket,jurisdiction,object_key,size,created_at) VALUES(?,?,?,?,?,?,?)",
      )
      .run("old-upload", first.id, "b", "default", "old.txt", 10, oldTs);
    store.db
      .prepare(
        "INSERT INTO uploads(id,account_id,bucket,jurisdiction,object_key,size,created_at) VALUES(?,?,?,?,?,?,?)",
      )
      .run("new-upload", first.id, "b", "default", "new.txt", 10, recentTs);

    store.pruneStaleUploads();
    const remaining = store.db
      .prepare("SELECT id FROM uploads")
      .all() as { id: string }[];
    assert.deepEqual(
      remaining.map((row) => row.id),
      ["new-upload"],
    );
  } finally {
    store.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("cachedS3Client 复用相同凭据与区域的客户端实例", () => {
  destroyS3Clients();
  const baseAccount = {
    id: "acc-1",
    name: "测试",
    accountId: "a".repeat(32),
    hasS3: true,
    s3CredentialType: "manual" as const,
    createdAt: new Date().toISOString(),
    credentials: {
      token: "tok",
      accessKeyId: "ak-1",
      secretAccessKey: "sk-1",
    },
  };
  const first = cachedS3Client(baseAccount, "default");
  const second = cachedS3Client(baseAccount, "default");
  const eu = cachedS3Client(baseAccount, "eu");
  const rotated = cachedS3Client(
    {
      ...baseAccount,
      credentials: { ...baseAccount.credentials, secretAccessKey: "sk-2" },
    },
    "default",
  );
  assert.equal(first, second);
  assert.notEqual(first, eu);
  assert.notEqual(first, rotated);
  destroyS3Clients();
});

test("概览和存储桶列表统一显示存储类别，保留未识别的类别", () => {
  assert.equal(formatStorageClass("Standard"), "标准存储");
  assert.equal(formatStorageClass("InfrequentAccess"), "低频存储");
  assert.equal(formatStorageClass(undefined), "标准存储");
  assert.equal(formatStorageClass("Archive"), "Archive");
});

test("formatBytes 安全处理边界与非法数值", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(-100), "0 B");
  assert.equal(formatBytes(Number.NaN), "0 B");
  assert.equal(formatBytes(Number.POSITIVE_INFINITY), "0 B");
  assert.equal(formatBytes(1024), "1 KiB");
});

function rawHttpRequest(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}> {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolveReq({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", rejectReq);
    req.end();
  });
}

test("compressMiddleware 正确协商 br/gzip、跳过小响应与字体，并转换强 ETag", async () => {
  const root = resolve("../../Temp/cloudseed/tests");
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, "opt-compress-"));
  const staticDir = join(directory, "static");
  mkdirSync(staticDir, { recursive: true });
  const jsSource = `console.log("${"a".repeat(2500)}");`;
  const cssSource = `body{content:"${"b".repeat(2500)}";}`;
  const fontBytes = Buffer.alloc(2500, 7);
  writeFileSync(join(staticDir, "app.js"), jsSource);
  writeFileSync(join(staticDir, "style.css"), cssSource);
  writeFileSync(join(staticDir, "font.woff2"), fontBytes);

  const store = new Store(directory);
  const initial = bootstrapAdmin(store, "admin", "test-password-123")!;
  store.db.exec("BEGIN");
  for (let index = 0; index < 60; index++) {
    store.audit("上传 R2 对象", "测试账号", `assets/file-${index}.txt`);
  }
  store.db.exec("COMMIT");

  const appServer = createApp(store).listen(0, "127.0.0.1");
  await once(appServer, "listening");
  const appPort = (appServer.address() as { port: number }).port;

  const staticApp = express();
  staticApp.use(compressMiddleware());
  staticApp.use(express.static(staticDir));
  const staticServer = staticApp.listen(0, "127.0.0.1");
  await once(staticServer, "listening");
  const staticPort = (staticServer.address() as { port: number }).port;

  try {
    const loginRes = await fetch(`http://127.0.0.1:${appPort}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CloudSeed-Request": "1",
        Origin: `http://127.0.0.1:${appPort}`,
      },
      body: JSON.stringify({ username: "admin", password: initial.password }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0];

    const brRes = await rawHttpRequest(appPort, "/api/audit?page=1", {
      headers: { Cookie: cookie, "Accept-Encoding": "br, gzip" },
    });
    assert.equal(brRes.status, 200);
    assert.equal(brRes.headers["content-encoding"], "br");
    assert.match(String(brRes.headers["vary"]), /Accept-Encoding/i);
    const brJson = JSON.parse(brotliDecompressSync(brRes.body).toString("utf8"));
    assert.equal(brJson.items.length, 50);

    const gzipRes = await rawHttpRequest(appPort, "/api/audit?page=1", {
      headers: { Cookie: cookie, "Accept-Encoding": "gzip" },
    });
    assert.equal(gzipRes.status, 200);
    assert.equal(gzipRes.headers["content-encoding"], "gzip");
    const gzipJson = JSON.parse(gunzipSync(gzipRes.body).toString("utf8"));
    assert.equal(gzipJson.items.length, 50);

    const smallRes = await rawHttpRequest(appPort, "/api/health", {
      headers: { "Accept-Encoding": "br, gzip" },
    });
    assert.equal(smallRes.status, 200);
    assert.equal(smallRes.headers["content-encoding"], undefined);

    const rejectedEncRes = await rawHttpRequest(appPort, "/api/audit?page=1", {
      headers: { Cookie: cookie, "Accept-Encoding": "br;q=0, gzip;q=0" },
    });
    assert.equal(rejectedEncRes.status, 200);
    assert.equal(rejectedEncRes.headers["content-encoding"], undefined);

    const headRes = await rawHttpRequest(appPort, "/api/audit?page=1", {
      method: "HEAD",
      headers: { Cookie: cookie, "Accept-Encoding": "br, gzip" },
    });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers["content-encoding"], undefined);

    const jsRes = await rawHttpRequest(staticPort, "/app.js", {
      headers: { "Accept-Encoding": "br" },
    });
    assert.equal(jsRes.status, 200);
    assert.equal(jsRes.headers["content-encoding"], "br");
    assert.match(String(jsRes.headers["etag"]), /^W\//);
    assert.equal(brotliDecompressSync(jsRes.body).toString("utf8"), jsSource);

    const cssRes = await rawHttpRequest(staticPort, "/style.css", {
      headers: { "Accept-Encoding": "gzip" },
    });
    assert.equal(cssRes.status, 200);
    assert.equal(cssRes.headers["content-encoding"], "gzip");
    assert.match(String(cssRes.headers["etag"]), /^W\//);
    assert.equal(gunzipSync(cssRes.body).toString("utf8"), cssSource);

    const fontRes = await rawHttpRequest(staticPort, "/font.woff2", {
      headers: { "Accept-Encoding": "br, gzip" },
    });
    assert.equal(fontRes.status, 200);
    assert.equal(fontRes.headers["content-encoding"], undefined);
    assert.deepEqual(fontRes.body, fontBytes);
  } finally {
    await Promise.all([
      new Promise<void>((resolveClose) => appServer.close(() => resolveClose())),
      new Promise<void>((resolveClose) =>
        staticServer.close(() => resolveClose()),
      ),
    ]);
    store.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("DNS Zone 归属缓存、R2 校验规则与账号清理", async () => {
  evictZoneCache();
  destroyS3Clients();
  const root = resolve("../../Temp/cloudseed/tests");
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, "opt-routes-"));
  const store = new Store(directory);
  const fixture = createFixtures();
  const originalFetch = globalThis.fetch;
  let zoneDetailCalls = 0;
  let otherZoneDetailCalls = 0;
  const otherZoneId = "e".repeat(32);

  globalThis.fetch = async (input, init) => {
    const pathname = new URL(String(input)).pathname.replace("/client/v4", "");
    if (pathname === `/zones/${zoneId}`) {
      zoneDetailCalls += 1;
    } else if (pathname === `/zones/${otherZoneId}`) {
      otherZoneDetailCalls += 1;
      return new Response(
        JSON.stringify({
          success: true,
          result: {
            id: otherZoneId,
            name: "other.example",
            account: { id: "9".repeat(32) },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return fixture.upstreamFetch(input, init);
  };

  bootstrapAdmin(store, "admin", "test-password-123");
  const server = createApp(store, fixture.r2Client).listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  try {
    const login = await originalFetch(`${origin}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CloudSeed-Request": "1",
        Origin: origin,
      },
      body: JSON.stringify({
        username: "admin",
        password: "test-password-123",
      }),
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    const req = (path: string, method = "GET", body?: unknown) =>
      originalFetch(`${origin}/api${path}`, {
        method,
        headers: {
          "Content-Type": "application/json",
          "X-CloudSeed-Request": "1",
          Origin: origin,
          Cookie: cookie,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });

    const add = await req("/accounts", "POST", {
      name: "主账号",
      accountId,
      token: "tok-main",
    });
    assert.equal(add.status, 201);
    const acc = (await add.json()) as { id: string };

    // 未预热时连续访问同一 Zone 仅查一次上游 /zones/:zoneId
    assert.equal(
      (await req(`/accounts/${acc.id}/dns/zones/${zoneId}/records`)).status,
      200,
    );
    assert.equal(
      (await req(`/accounts/${acc.id}/dns/zones/${zoneId}/records`)).status,
      200,
    );
    assert.equal(
      (
        await req(`/accounts/${acc.id}/dns/zones/${zoneId}/records/${recordId}`, "PATCH", {
          proxied: false,
        })
      ).status,
      200,
    );
    assert.equal(zoneDetailCalls, 1);

    // 通过列表接口预热缓存
    evictZoneCache(accountId);
    assert.equal((await req(`/accounts/${acc.id}/dns/zones`)).status, 200);
    assert.equal(
      (await req(`/accounts/${acc.id}/dns/zones/${zoneId}/records`)).status,
      200,
    );
    assert.equal(zoneDetailCalls, 1);

    // 非本账号域名仍返回 403 且不写入缓存
    assert.equal(
      (await req(`/accounts/${acc.id}/dns/zones/${otherZoneId}/records`))
        .status,
      403,
    );
    assert.equal(
      (await req(`/accounts/${acc.id}/dns/zones/${otherZoneId}/records`))
        .status,
      403,
    );
    assert.equal(otherZoneDetailCalls, 2);

    // R2: 拒绝含换行符的 contentType
    assert.equal(
      (
        await req(`/accounts/${acc.id}/r2/buckets/assets/uploads`, "POST", {
          key: "bad.txt",
          size: 10,
          contentType: "text/plain\r\nX-Injected: 1",
        })
      ).status,
      400,
    );

    // R2: 拒绝重复分片编号
    const multipart = await req(
      `/accounts/${acc.id}/r2/buckets/assets/uploads`,
      "POST",
      {
        key: "big.bin",
        size: 32 * 1024 ** 2 + 10,
        contentType: "application/octet-stream",
      },
    );
    assert.equal(multipart.status, 200);
    const uploadSession = (await multipart.json()) as { id: string };
    assert.equal(
      (
        await req(
          `/accounts/${acc.id}/r2/buckets/assets/uploads/${uploadSession.id}/complete`,
          "POST",
          {
            parts: [
              { PartNumber: 1, ETag: '"a"' },
              { PartNumber: 1, ETag: '"b"' },
            ],
          },
        )
      ).status,
      400,
    );

    // R2: 自定义域名自动规范化为小写（会校验一次 Zone 归属）
    const bindDomain = await req(
      `/accounts/${acc.id}/r2/buckets/assets/domains/custom`,
      "POST",
      {
        domain: "CDN.EXAMPLE.COM",
        zoneId,
      },
    );
    assert.equal(bindDomain.status, 200);
    assert.equal(store.listAudit(1).items[0].resource, "cdn.example.com");
    assert.equal(zoneDetailCalls, 2);

    // 账号更新失效 Zone 缓存
    assert.equal(
      (
        await req(`/accounts/${acc.id}`, "PATCH", {
          name: "主账号-改",
          accountId,
        })
      ).status,
      200,
    );
    assert.equal(
      (await req(`/accounts/${acc.id}/dns/zones/${zoneId}/records`)).status,
      200,
    );
    assert.equal(zoneDetailCalls, 3);

    const updateAccount = (fields: Record<string, string>) =>
      req(`/accounts/${acc.id}`, "PATCH", { name: "主账号-改", accountId, ...fields });
    const keys = { accessKeyId: "manual-id", secretAccessKey: "manual-secret" };
    assert.equal((await updateAccount(keys)).status, 200);
    for (const field of Object.keys(keys)) {
      assert.equal((await updateAccount({ [field]: "incomplete" })).status, 400);
    }
    assert.equal((await updateAccount({ token: "rotated" })).status, 200);
    assert.deepEqual(store.getAccount(acc.id)?.credentials, { token: "rotated", ...keys });
    assert.equal(store.getAccount(acc.id)?.s3CredentialType, "manual");

    // 模拟新请求先完成，旧请求不能在上游验证结束后写回旧 Token。
    let signalValidation!: () => void;
    let resume!: () => void;
    const validating = new Promise<void>((resolve) => { signalValidation = resolve; });
    const paused = new Promise<void>((resolve) => { resume = resolve; });
    const transport = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      signalValidation();
      await paused;
      return transport(input, init);
    };
    const stale = updateAccount({ token: "stale" });
    await validating;
    globalThis.fetch = transport;
    try {
      assert.equal((await updateAccount({ token: "current" })).status, 200);
    } finally {
      resume();
    }
    assert.equal((await stale).status, 409);
    assert.equal(store.getAccount(acc.id)?.credentials.token, "current");

    // evictS3Clients 仅清理指定账号缓存
    const accA = {
      id: "1",
      name: "A",
      accountId: "a".repeat(32),
      hasS3: true,
      s3CredentialType: "manual" as const,
      createdAt: "",
      credentials: { token: "t1", accessKeyId: "ak1", secretAccessKey: "sk1" },
    };
    const accB = {
      id: "2",
      name: "B",
      accountId: "b".repeat(32),
      hasS3: true,
      s3CredentialType: "manual" as const,
      createdAt: "",
      credentials: { token: "t2", accessKeyId: "ak2", secretAccessKey: "sk2" },
    };
    const s3A = cachedS3Client(accA, "default");
    const s3B = cachedS3Client(accB, "default");
    evictS3Clients(accA.accountId);
    assert.notEqual(cachedS3Client(accA, "default"), s3A);
    assert.equal(cachedS3Client(accB, "default"), s3B);

    // 删除账号同时清理 uploads 记录
    const remainingBeforeDelete = store.db
      .prepare("SELECT COUNT(*) AS count FROM uploads WHERE account_id = ?")
      .get(acc.id) as { count: number };
    assert.ok(remainingBeforeDelete.count > 0);
    assert.equal((await req(`/accounts/${acc.id}`, "DELETE")).status, 200);
    const remainingAfterDelete = store.db
      .prepare("SELECT COUNT(*) AS count FROM uploads WHERE account_id = ?")
      .get(acc.id) as { count: number };
    assert.equal(remainingAfterDelete.count, 0);
  } finally {
    evictZoneCache();
    destroyS3Clients();
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    store.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("骨架屏使用独立 cs-skeleton-line 类名，避免与 Kumo 冲突", () => {
  const lineMarkup = renderToStaticMarkup(
    createElement(SkeletonLine, { width: "6rem" }),
  );
  assert.match(lineMarkup, /cs-skeleton-line/);
  assert.doesNotMatch(lineMarkup, /(?:^|[\s"'])skeleton-line(?:[\s"']|$)/);

  const tableMarkup = renderToStaticMarkup(
    createElement(TableSkeleton, { kind: "audit", label: "加载中" }),
  );
  assert.match(tableMarkup, /cs-skeleton-line/);
  assert.doesNotMatch(tableMarkup, /(?:^|[\s"'])skeleton-line(?:[\s"']|$)/);
});
