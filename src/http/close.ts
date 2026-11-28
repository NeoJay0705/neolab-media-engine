import type http from "node:http";

/** Fixed grace before remaining HTTP connections are destroyed at shutdown (design §6.2 step 4). */
export const HTTP_CLOSE_GRACE_MS = 1000;

/**
 * Stops accepting, closes idle connections (also those that become idle while closing), and destroys everything that
 * is still open after the grace (`onGrace` runs then, for sockets the server does not track, e.g. a TLS handshake in
 * progress). Resolves when the server is closed.
 */
export function closeHttpServer(server: http.Server, graceMs: number = HTTP_CLOSE_GRACE_MS, onGrace?: () => void): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) return resolve();
    const poll = setInterval(() => server.closeIdleConnections(), 50);
    const grace = setTimeout(() => {
      server.closeAllConnections();
      onGrace?.();
    }, graceMs);
    server.close(() => {
      clearInterval(poll);
      clearTimeout(grace);
      resolve();
    });
    server.closeIdleConnections();
  });
}
