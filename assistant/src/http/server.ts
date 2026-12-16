/**
 * Runs the Hono app on Node's HTTP server, with graceful shutdown on SIGTERM and SIGINT: stop
 * accepting connections, let running turns finish (up to a grace period), then exit.
 */
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import type { ServerType } from '@hono/node-server';
import type { Hono } from 'hono';

export interface StartServerOptions {
  hostname?: string;
  /** How long running requests may take to finish after a shutdown signal. Default 10 s. */
  shutdownGraceMs?: number;
  /** Called once the port is open. */
  onListen?: (info: AddressInfo) => void;
  /** Runs after the server has closed, e.g. to stop the MCP server process. */
  onShutdown?: () => Promise<void> | void;
  /** Install SIGTERM/SIGINT handlers that close and exit. Default true. */
  handleSignals?: boolean;
}

export interface RunningServer {
  server: ServerType;
  /** Stops accepting connections and resolves once open ones are done or the grace ran out. */
  close(): Promise<void>;
}

export function startServer(
  app: Hono,
  port: number,
  options: StartServerOptions = {},
): RunningServer {
  const server = serve({ fetch: app.fetch, port, hostname: options.hostname }, (info) => {
    options.onListen?.(info);
  });
  const graceMs = options.shutdownGraceMs ?? 10_000;
  let closing: Promise<void> | undefined;

  const close = (): Promise<void> => {
    closing ??= new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if ('closeAllConnections' in server) server.closeAllConnections();
        resolve();
      }, graceMs);
      timer.unref();
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
      if ('closeIdleConnections' in server) server.closeIdleConnections();
    }).then(async () => {
      await options.onShutdown?.();
    });
    return closing;
  };

  if (options.handleSignals ?? true) {
    const onSignal = (signal: NodeJS.Signals) => {
      console.error(JSON.stringify({ event: 'shutdown', signal }));
      close().then(
        () => process.exit(0),
        () => process.exit(1),
      );
    };
    process.once('SIGTERM', onSignal);
    process.once('SIGINT', onSignal);
  }

  return { server, close };
}
