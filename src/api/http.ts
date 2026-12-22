import type { NextFunction, Request, Response } from "express";
import { authenticate, bearerFrom, User } from "../domain/auth.js";
import { ToolError } from "../domain/errors.js";

export interface AuthedRequest extends Request { user: User; token: string; tokenKind: string }

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  const token = bearerFrom(req.headers.authorization);
  const a = authenticate(token);
  if (!a || !token) return void res.status(401).json({ error: { code: "UNAUTHORIZED", message: "Log in first." } });
  Object.assign(req, { user: a.user, token, tokenKind: a.kind });
  next();
}

/** Wrap a handler so thrown ToolErrors become JSON errors with the right status. */
export const h = (fn: (req: any, res: Response) => unknown | Promise<unknown>) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    const out = await fn(req, res);
    if (out !== undefined && !res.headersSent) res.json(out);
  } catch (e) { next(e); }
};

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof ToolError) return void res.status(err.status).json({ error: err.toJSON() });
  if ((err as any)?.type === "entity.parse.failed") return void res.status(400).json({ error: { code: "BAD_JSON", message: "Invalid JSON body." } });
  console.error("unhandled", err);
  res.status(500).json({ error: { code: "INTERNAL", message: "Something went wrong on our side." } });
}

/** Tiny fixed-window rate limiter (per IP + bucket). Enough to blunt brute force; swap for Redis when scaling out. */
export function rateLimit(bucket: string, max: number, windowMs = 60_000, keyFn?: (req: Request) => string) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const key = `${bucket}:${keyFn ? keyFn(req) : req.ip}`;
    const now = Date.now();
    const e = hits.get(key);
    if (!e || e.reset < now) hits.set(key, { n: 1, reset: now + windowMs });
    else if (++e.n > max) {
      res.set("Retry-After", String(Math.ceil((e.reset - now) / 1000)));
      return void res.status(429).json({ error: { code: "RATE_LIMITED", message: "Too many requests, slow down." } });
    }
    if (hits.size > 5000) for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
    next();
  };
}
