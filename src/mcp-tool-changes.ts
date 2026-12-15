import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import type { Request, Response } from 'express';
import { now } from './auth-store.js';
import { extensionActor } from './extensions.js';

const EVENT = 'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n';
const HEARTBEAT = ': keepalive\n\n';
const MAX_STREAMS = 256;
const PER_MEMBER = 8;

/** Standalone Streamable HTTP GETs carry invalidations; POSTs remain stateless. */
export class McpToolChanges {
  private readonly streams = new Map<Response, number>();
  private readonly members = new Map<string, number>();
  private timer?: NodeJS.Timeout;
  private closed = false;

  private readonly mounted = new Map<Response, () => Promise<unknown>>();

  listen(req: Request, res: Response, refresh?: () => Promise<unknown>): void {
    const subject = req.auth?.extra?.subject;
    const actor = refresh && typeof subject === 'string' ? { subject } : req.auth && extensionActor(req.auth);
    if (!actor || req.method !== 'GET') {
      res.status(405).set('Allow', 'POST').end();
      return;
    }
    if (!req.get('Accept')?.includes('text/event-stream') || !req.accepts('text/event-stream')) {
      res.sendStatus(406);
      return;
    }
    const protocol = req.get('MCP-Protocol-Version');
    if (protocol && !SUPPORTED_PROTOCOL_VERSIONS.includes(protocol)) {
      res.sendStatus(400);
      return;
    }
    const count = this.members.get(actor.subject) ?? 0;
    if (this.closed || this.streams.size >= MAX_STREAMS || count >= PER_MEMBER) {
      res.status(this.closed ? 503 : 429).set('Retry-After', '10').end();
      return;
    }
    const expires = req.auth?.expiresAt;
    if (expires === undefined || expires <= now()) { res.sendStatus(401); return; }

    this.streams.set(res, expires);
    if (refresh) {
      this.mounted.set(res, refresh);
      void refresh();
    }
    this.members.set(actor.subject, count + 1);
    res.once('close', () => {
      this.streams.delete(res);
      this.mounted.delete(res);
      const remaining = this.members.get(actor.subject)! - 1;
      if (remaining) this.members.set(actor.subject, remaining);
      else this.members.delete(actor.subject);
      if (!this.streams.size) {
        clearInterval(this.timer);
        this.timer = undefined;
      }
    });
    this.timer ??= setInterval(() => {
      this.broadcast(HEARTBEAT);
      // Mount caches and in-flight requests are shared across all listeners.
      const refresh = this.mounted.values().next().value;
      if (refresh) void refresh();
    }, 10_000).unref();
    res.status(200).set({ 'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store, no-cache, no-transform', 'X-Accel-Buffering': 'no' });
    // Invalidate on reconnect too. A change could have fallen in the gap and
    // the global kill switch can change the catalog across a restart.
    res.write(EVENT);
  }

  changed(): void { this.broadcast(EVENT); }

  private broadcast(message: string): void {
    const time = now();
    for (const [stream, expires] of this.streams) {
      if (stream.destroyed || stream.writableEnded) continue;
      if (expires <= time) stream.end();
      else if (stream.writableNeedDrain) stream.destroy();
      else stream.write(message);
    }
  }

  close(): void {
    this.closed = true;
    clearInterval(this.timer);
    for (const stream of this.streams.keys()) stream.end();
  }
}
