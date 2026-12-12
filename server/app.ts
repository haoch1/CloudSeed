import express from "express";
import type { ErrorRequestHandler } from "express";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { z, ZodError } from "zod";
import { Store } from "./store.js";
import { ApiError } from "./cloudflare.js";
import { authRoutes, requireAuth } from "./auth.js";
import { accountRoutes } from "./accounts.js";
import { dnsRoutes } from "./dns.js";
import { cachedS3Client, r2Routes } from "./r2.js";
import { compressMiddleware } from "./compress.js";
import {
  auditActionForRequest,
  type AuditDescription,
} from "../shared/audit.js";

export function createApp(store: Store, r2Client = cachedS3Client) {
  const app = express();
  app.disable("x-powered-by");
  if (process.env.TRUST_PROXY === "true") app.set("trust proxy", 1);
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          connectSrc: ["'self'", "blob:", "https://*.r2.cloudflarestorage.com"],
          imgSrc: [
            "'self'",
            "blob:",
            "data:",
            "https://*.r2.cloudflarestorage.com",
          ],
          mediaSrc: ["'self'", "blob:", "https://*.r2.cloudflarestorage.com"],
          frameSrc: ["'self'", "blob:", "https://*.r2.cloudflarestorage.com"],
          objectSrc: ["'none'"],
          upgradeInsecureRequests: null,
        },
      },
      crossOriginEmbedderPolicy: false,
    }),
  );
  app.use(express.json({ limit: "2mb" }));
  app.use(cookieParser());
  app.use(compressMiddleware());
  app.use("/api", (request, response, next) => {
    response.set("Cache-Control", "no-store");
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) {
      if (request.get("X-CloudSeed-Request") !== "1")
        return next(new ApiError(403, "请求来源校验失败"));
      const origin = request.get("Origin");
      if (origin) {
        let expected: string;
        if (process.env.PUBLIC_URL) {
          try {
            expected = new URL(process.env.PUBLIC_URL).origin;
          } catch {
            return next(new ApiError(500, "PUBLIC_URL 配置格式不正确"));
          }
        } else {
          expected = `${request.protocol}://${request.get("host")}`;
        }
        // Vite 开发代理保留前端 Origin
        const localDev =
          process.env.NODE_ENV !== "production" &&
          ["http://127.0.0.1:5173", "http://localhost:5173"].includes(origin);
        if (origin !== expected && !localDev)
          return next(new ApiError(403, "请求来源与面板地址不匹配"));
      }
    }
    next();
  });
  app.get("/api/health", (_request, response) =>
    response.json({ ok: true, version: "0.1.0" }),
  );
  app.use("/api/auth", authRoutes(store));
  app.use("/api", requireAuth(store));
  app.use("/api/accounts", accountRoutes(store));
  app.use("/api/accounts/:account/dns", dnsRoutes(store));
  app.use("/api/accounts/:account/r2", r2Routes(store, r2Client));
  app.get("/api/audit", (request, response) => {
    const search =
      z.string().trim().max(200).optional().parse(request.query.search) ?? "";
    const requestedPage = Number(request.query.page);
    const page = Number.isFinite(requestedPage)
      ? Math.max(1, Math.min(100000, Math.floor(requestedPage)))
      : 1;
    response.json(store.listAudit(page, search));
  });
  app.use("/api", (_request, _response, next) =>
    next(new ApiError(404, "接口不存在")),
  );
  const dist = resolve("dist");
  if (existsSync(dist)) {
    app.use(
      "/assets",
      express.static(resolve(dist, "assets"), {
        index: false,
        maxAge: "1y",
        immutable: true,
      }),
      (_request, response) => {
        response.set("Cache-Control", "no-store").sendStatus(404);
      },
    );
    app.use(
      express.static(dist, {
        index: false,
        setHeaders: (response) => {
          response.set("Cache-Control", "no-cache");
        },
      }),
    );
    app.get("/{*path}", (_request, response) => {
      response.set("Cache-Control", "no-cache");
      response.sendFile(resolve(dist, "index.html"));
    });
  }
  const errors: ErrorRequestHandler = (error, request, response, _next) => {
    const upstreamStatus = error.$metadata?.httpStatusCode as
      | number
      | undefined;
    const status =
      error instanceof ZodError || error.type === "entity.parse.failed"
        ? 400
        : error.type === "entity.too.large"
          ? 413
          : error instanceof ApiError
            ? error.status
            : upstreamStatus === 404
              ? 404
              : upstreamStatus === 403
                ? 403
                : upstreamStatus === 412
                  ? 409
                  : 500;
    const message =
      error instanceof ZodError
        ? error.issues.map((issue) => issue.message).join("；")
        : error.type === "entity.too.large"
          ? "请求体过大"
          : error instanceof ApiError
            ? error.message
            : upstreamStatus
              ? `R2 ${error.name}，${error.message}`
              : error.type === "entity.parse.failed"
                ? "JSON 格式不正确"
                : "服务处理失败，请查看配置后重试";
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method) && status >= 400) {
      const attempt = response.locals.auditAttempt as
        | Partial<AuditDescription>
        | undefined;
      store.audit(
        attempt?.action ??
          auditActionForRequest(request.method, request.path) ??
          request.method,
        response.locals.account?.name ?? "",
        attempt?.resource ?? request.path,
        "failed",
        [attempt?.detail, message].filter(Boolean).join("；"),
      );
    }
    response.status(status).json({ error: message });
  };
  app.use(errors);
  return app;
}
