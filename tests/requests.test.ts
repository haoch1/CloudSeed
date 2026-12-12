import assert from "node:assert/strict";
import { test } from "node:test";
import { Cloudflare } from "../server/cloudflare.js";
import { api, RequestError } from "../src/api.js";
import { uploadFile } from "../src/upload.js";

test("Cloudflare 读取响应体失败时区分超时与连接中断", async () => {
  for (const [name, status] of [["AbortError", 504], ["TypeError", 502]] as const) {
    const client = new Cloudflare("test", async () =>
      new Response(new ReadableStream({
        start(controller) {
          controller.error(new DOMException("interrupted", name));
        },
      })),
    );
    await assert.rejects(client.call("/zones"), { status });
  }
});

test("Cloudflare 列表拒绝畸形成功响应，允许无内容删除", async () => {
  for (const body of ["null", "{}", "[]", '{"success":true,"result":{}}']) {
    const client = new Cloudflare("test", async () => new Response(body));
    await assert.rejects(client.list("/zones"), { status: 502 });
  }
  const client = new Cloudflare("test", async () => new Response(null, { status: 204 }));
  await client.call("/resource", { method: "DELETE" });
});

test("前端遇到 HTML 或空响应不能误报保存成功，取消请求保留原异常", async (t) => {
  const transport = t.mock.method(globalThis, "fetch", async () => new Response("<html>"));
  await assert.rejects(api("/save", { method: "POST" }), { status: 502 });
  transport.mock.mockImplementation(async () => Response.json(null));
  await assert.rejects(api("/accounts"), { status: 502 });
  const controller = new AbortController();
  transport.mock.mockImplementation(async () => new Response(new ReadableStream({
    start(stream) {
      controller.abort();
      stream.error(controller.signal.reason);
    },
  })));
  await assert.rejects(api("/audit", { signal: controller.signal }), { name: "AbortError" });
});

test("R2 分片并发上传只重试丢失的完成响应，按增量汇总进度", async () => {
  const calls: string[] = [];
  const progress: number[] = [];
  const original = Object.getOwnPropertyDescriptor(globalThis, "XMLHttpRequest");
  class FakeXHR {
    upload = { onprogress: (_event: { loaded: number }) => {} };
    status = 200;
    onload = () => {};
    open() {}
    getResponseHeader() { return '"etag"'; }
    send(blob: Blob) {
      calls.push("PUT");
      this.upload.onprogress({ loaded: 1 });
      this.upload.onprogress({ loaded: blob.size });
      this.onload();
    }
  }
  Object.defineProperty(globalThis, "XMLHttpRequest", { value: FakeXHR, configurable: true });
  try {
    let confirmations = 0;
    const request: typeof api = async <T>(path: string, options?: Parameters<typeof api>[1]) => {
      calls.push(path);
      if (path === "/bucket/uploads")
        return { id: "job", multipart: true, partSize: 2 } as T;
      if (path.endsWith("/part")) return { url: "test" } as T;
      assert.ok(path.endsWith("/complete"));
      assert.deepEqual((options?.body as { parts: unknown[] }).parts,
        [1, 2, 3].map((PartNumber) => ({ PartNumber, ETag: '"etag"' })));
      if (++confirmations === 1) throw new RequestError(0, "连接中断");
      return { ok: true } as T;
    };
    await uploadFile("/bucket", new File(["12345"], "file"), "file", true,
      new AbortController().signal, (value) => progress.push(value), request);
    assert.equal(calls.filter((path) => path === "PUT").length, 3);
    assert.equal(confirmations, 2);
    assert.equal(progress.at(-1), 100);
    assert.deepEqual([...new Set(progress)], [20, 40, 60, 80, 99, 100]);
  } finally {
    if (original) Object.defineProperty(globalThis, "XMLHttpRequest", original);
    else Reflect.deleteProperty(globalThis, "XMLHttpRequest");
  }
});
