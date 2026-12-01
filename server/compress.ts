import type { RequestHandler } from "express";
import type { OutgoingHttpHeader, OutgoingHttpHeaders } from "node:http";
import { constants, createBrotliCompress, createGzip } from "node:zlib";

type Encoding = "br" | "gzip";

const minCompressBytes = 1024;
const compressibleType =
  /^(?:text\/[^;\s]+|application\/(?:json|javascript|xml|xhtml\+xml|wasm|ld\+json)|image\/svg\+xml)(?:\s*;|$)/i;

function negotiateEncoding(
  header: string | string[] | undefined,
): Encoding | undefined {
  if (!header) return undefined;
  const raw = Array.isArray(header) ? header.join(",") : header;
  let brQ = 0;
  let gzipQ = 0;
  let starQ = 0;
  let hasBr = false;
  let hasGzip = false;
  for (const part of raw.split(",")) {
    const [nameRaw, ...params] = part.split(";");
    const name = nameRaw.trim().toLowerCase();
    if (!name) continue;
    let q = 1;
    for (const param of params) {
      const [key, value] = param.split("=");
      if (key?.trim().toLowerCase() === "q" && value !== undefined) {
        const parsed = Number(value.trim());
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (name === "br") {
      hasBr = true;
      brQ = q;
    } else if (name === "gzip") {
      hasGzip = true;
      gzipQ = q;
    } else if (name === "*") {
      starQ = q;
    }
  }
  const effectiveBr = hasBr ? brQ : starQ;
  const effectiveGzip = hasGzip ? gzipQ : starQ;
  if (effectiveBr <= 0 && effectiveGzip <= 0) return undefined;
  return effectiveBr >= effectiveGzip ? "br" : "gzip";
}

function createCompressor(encoding: Encoding) {
  return encoding === "br"
    ? createBrotliCompress({
        params: { [constants.BROTLI_PARAM_QUALITY]: 4 },
      })
    : createGzip({ level: 6 });
}

export function compressMiddleware(): RequestHandler {
  return (request, response, next) => {
    if (request.method === "HEAD" || request.headers.range !== undefined) {
      next();
      return;
    }

    const rawWriteHead = response.writeHead as (
      ...args: unknown[]
    ) => typeof response;
    const rawWrite = response.write as (...args: unknown[]) => boolean;
    const rawEnd = response.end as (...args: unknown[]) => typeof response;
    const rawFlushHeaders = response.flushHeaders;

    let decided = false;
    let ended = false;
    let pausedForSocket = false;
    let pendingEndCallback: (() => void) | undefined;
    let compressor: ReturnType<typeof createCompressor> | undefined;

    const decide = (firstChunkLength?: number) => {
      if (decided) return;
      decided = true;

      const status = response.statusCode;
      if (
        status < 200 ||
        status === 204 ||
        status === 205 ||
        status === 206 ||
        status === 304
      )
        return;
      if (response.getHeader("content-encoding") !== undefined) return;
      const cacheControl = String(response.getHeader("cache-control") ?? "");
      if (/\bno-transform\b/i.test(cacheControl)) return;

      const contentType = String(response.getHeader("content-type") ?? "");
      if (!compressibleType.test(contentType)) return;

      response.vary("Accept-Encoding");

      const encoding = negotiateEncoding(request.headers["accept-encoding"]);
      if (!encoding) return;

      const rawLength = response.getHeader("content-length");
      const knownLength =
        rawLength !== undefined && rawLength !== ""
          ? Number(rawLength)
          : firstChunkLength;
      if (
        knownLength !== undefined &&
        Number.isFinite(knownLength) &&
        knownLength < minCompressBytes
      )
        return;

      response.setHeader("Content-Encoding", encoding);
      response.removeHeader("Content-Length");
      const etag = response.getHeader("etag");
      if (typeof etag === "string" && etag && !etag.startsWith("W/")) {
        response.setHeader("ETag", `W/${etag}`);
      }

      const stream = createCompressor(encoding);
      compressor = stream;

      stream.on("data", (chunk: Buffer) => {
        if (!rawWrite.call(response, chunk)) {
          pausedForSocket = true;
          stream.pause();
        }
      });
      stream.on("end", () => {
        if (pendingEndCallback) rawEnd.call(response, pendingEndCallback);
        else rawEnd.call(response);
      });
      stream.on("drain", () => {
        if (!pausedForSocket) response.emit("drain");
      });
      stream.on("error", () => {
        if (!response.destroyed) response.destroy();
      });

      response.on("drain", () => {
        if (pausedForSocket) {
          pausedForSocket = false;
          stream.resume();
        }
      });
      response.on("close", () => {
        if (!stream.destroyed) stream.destroy();
      });
    };

    response.writeHead = function (
      statusCode: number,
      reasonOrHeaders?: string | OutgoingHttpHeaders | OutgoingHttpHeader[],
      maybeHeaders?: OutgoingHttpHeaders | OutgoingHttpHeader[],
    ) {
      const reason =
        typeof reasonOrHeaders === "string" ? reasonOrHeaders : undefined;
      const headers =
        typeof reasonOrHeaders === "string" ? maybeHeaders : reasonOrHeaders;
      if (headers) {
        if (Array.isArray(headers)) {
          for (let index = 0; index + 1 < headers.length; index += 2) {
            response.setHeader(
              String(headers[index]),
              headers[index + 1] as string | string[],
            );
          }
        } else {
          for (const [key, value] of Object.entries(headers)) {
            if (value !== undefined) response.setHeader(key, value);
          }
        }
      }
      response.statusCode = statusCode;
      decide();
      return reason !== undefined
        ? rawWriteHead.call(response, statusCode, reason)
        : rawWriteHead.call(response, statusCode);
    } as typeof response.writeHead;

    response.write = function (
      this: typeof response,
      chunk: unknown,
      encodingOrCb?: BufferEncoding | ((error?: Error | null) => void),
      cb?: (error?: Error | null) => void,
    ) {
      if (!decided) decide();
      if (compressor) {
        if (ended) return false;
        if (typeof encodingOrCb === "function") {
          return compressor.write(chunk as Uint8Array | string, encodingOrCb);
        }
        if (encodingOrCb !== undefined) {
          return compressor.write(
            chunk as Uint8Array | string,
            encodingOrCb,
            cb,
          );
        }
        return compressor.write(chunk as Uint8Array | string, cb);
      }
      return rawWrite.apply(response, arguments as unknown as unknown[]);
    } as typeof response.write;

    response.end = function (
      chunkOrCb?: unknown,
      encodingOrCb?: BufferEncoding | (() => void),
      cb?: () => void,
    ) {
      let chunk: unknown;
      let encoding: BufferEncoding | undefined;
      let callback: (() => void) | undefined;
      if (typeof chunkOrCb === "function") {
        callback = chunkOrCb as () => void;
      } else {
        chunk = chunkOrCb;
        if (typeof encodingOrCb === "function") {
          callback = encodingOrCb as () => void;
        } else {
          encoding = encodingOrCb;
          if (typeof cb === "function") callback = cb;
        }
      }

      if (!decided) {
        const chunkLength =
          chunk === undefined || chunk === null
            ? 0
            : typeof chunk === "string"
              ? Buffer.byteLength(chunk, encoding)
              : Buffer.byteLength(chunk as Uint8Array);
        decide(chunkLength);
      }

      if (compressor) {
        if (ended) {
          if (callback) response.once("finish", callback);
          return response;
        }
        ended = true;
        pendingEndCallback = callback;
        if (chunk !== undefined && chunk !== null) {
          if (encoding !== undefined) {
            compressor.end(chunk as string, encoding);
          } else {
            compressor.end(chunk as Uint8Array | string);
          }
        } else {
          compressor.end();
        }
        return response;
      }

      return rawEnd.apply(response, arguments as unknown as unknown[]);
    } as typeof response.end;

    response.flushHeaders = function () {
      if (!decided) decide();
      rawFlushHeaders.call(response);
    };

    next();
  };
}
