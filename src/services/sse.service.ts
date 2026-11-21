import type { Response } from 'express';
import type { SSEClient } from '../types/sse.types';
import { logger } from '../utils/logger';

const clients: Map<string, SSEClient> = new Map();
let heartbeatInterval: NodeJS.Timeout | null = null;

// Short-lived one-time cache for auth tokens if callback arrives just before SSE connects
interface RecentAuth {
  account: string;
  authToken: string;
  timestamp: number;
}
const recentAuthentications: Map<string, RecentAuth> = new Map();
const AUTH_CACHE_DURATION = 10_000; // 10 seconds
const MAX_SSE_CONNECTIONS = Number.parseInt(process.env.MAX_SSE_CONNECTIONS || '1000', 10);

export type AddClientResult = { ok: true } | { ok: false; status: number; message: string };

function startHeartbeat(): void {
  heartbeatInterval = setInterval(() => {
    const now = new Date();

    clients.forEach((client, sessionId) => {
      try {
        client.response.write(': heartbeat\n\n');
        client.lastHeartbeat = now;
      } catch (error) {
        logger.error(`Heartbeat failed for session ${sessionId}`, { error });
        removeClient(sessionId);
      }
    });
  }, 30000);
}

export function addClient(sessionId: string, res: Response): AddClientResult {
  if (clients.has(sessionId)) {
    logger.warn(`Rejected duplicate SSE connection for session ${sessionId}`);
    return {
      ok: false,
      status: 409,
      message: 'An SSE connection is already active for this session',
    };
  }

  if (clients.size >= MAX_SSE_CONNECTIONS) {
    logger.warn('Rejected SSE connection: max active connections reached', {
      activeConnections: clients.size,
      maxConnections: MAX_SSE_CONNECTIONS,
    });
    return {
      ok: false,
      status: 503,
      message: 'Too many active connections. Please try again later.',
    };
  }

  // CORS headers are managed exclusively by the global Express CORS middleware
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-store');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  clients.set(sessionId, {
    sessionId,
    response: res,
    lastHeartbeat: new Date(),
  });

  // One-time retrieval of a recently completed authentication
  const recentAuth = recentAuthentications.get(sessionId);
  const now = Date.now();

  if (recentAuth) {
    // Always delete immediately so the token can never be read more than once
    recentAuthentications.delete(sessionId);

    if (now - recentAuth.timestamp <= AUTH_CACHE_DURATION) {
      logger.info(`Sending one-time cached auth for session ${sessionId}`);
      const delivered = sendEvent(sessionId, 'authenticated', {
        account: recentAuth.account,
        authToken: recentAuth.authToken,
        timestamp: new Date(recentAuth.timestamp).toISOString(),
      });
      if (delivered) {
        setTimeout(() => removeClient(sessionId), 1000);
      }
    } else {
      sendEvent(sessionId, 'connected', {
        message: 'SSE connection established',
        sessionId,
      });
    }
  } else {
    sendEvent(sessionId, 'connected', {
      message: 'SSE connection established',
      sessionId,
    });
  }

  if (!heartbeatInterval) {
    startHeartbeat();
  }

  res.on('close', () => {
    removeClient(sessionId);
  });

  return { ok: true };
}

export function removeClient(sessionId: string): void {
  const client = clients.get(sessionId);
  if (client) {
    try {
      client.response.end();
    } catch {
      // Ignore already-closed stream errors
    }
    clients.delete(sessionId);
  }

  if (clients.size === 0 && heartbeatInterval) {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
  }
}

export function sendEvent(
  sessionId: string,
  eventType: string,
  data: Record<string, unknown>
): boolean {
  const client = clients.get(sessionId);
  if (!client) {
    return false;
  }

  try {
    const payload = {
      type: eventType,
      ...data,
    };
    const message = `data: ${JSON.stringify(payload)}\n\n`;
    client.response.write(message);
    return true;
  } catch (error) {
    logger.error(`Error sending SSE event to ${sessionId}`, { error });
    removeClient(sessionId);
    return false;
  }
}

export function sendAuthenticatedEvent(
  sessionId: string,
  account: string,
  authToken: string
): boolean {
  const delivered = sendEvent(sessionId, 'authenticated', {
    account,
    authToken,
    timestamp: new Date().toISOString(),
  });

  if (delivered) {
    // Already delivered live — do not retain the token in cache
    recentAuthentications.delete(sessionId);
    setTimeout(() => removeClient(sessionId), 1000);
    return true;
  }

  // Client is not currently connected: cache briefly for a single retrieval
  const cachedAt = Date.now();
  recentAuthentications.set(sessionId, {
    account,
    authToken,
    timestamp: cachedAt,
  });

  setTimeout(() => {
    const cached = recentAuthentications.get(sessionId);
    if (cached && cached.timestamp === cachedAt) {
      recentAuthentications.delete(sessionId);
    }
  }, AUTH_CACHE_DURATION);

  return false;
}

export function sendErrorEvent(sessionId: string, error: string): boolean {
  return sendEvent(sessionId, 'error', {
    error,
    timestamp: new Date().toISOString(),
  });
}

export function isClientConnected(sessionId: string): boolean {
  return clients.has(sessionId);
}

export function getActiveConnections(): number {
  return clients.size;
}

export function broadcastToAll(eventType: string, data: Record<string, unknown>): void {
  const payload = {
    type: eventType,
    ...data,
  };
  const message = `data: ${JSON.stringify(payload)}\n\n`;

  clients.forEach((client, sessionId) => {
    try {
      client.response.write(message);
    } catch (error) {
      logger.error(`Error broadcasting to session ${sessionId}`, { error });
      removeClient(sessionId);
    }
  });

  logger.info(`Broadcasted ${eventType} to ${clients.size} clients`);
}

/**
 * Exposed for automated tests to inspect/reset SSE state cleanly.
 */
export function _resetSSEStateForTests(): void {
  for (const sessionId of Array.from(clients.keys())) {
    removeClient(sessionId);
  }
  recentAuthentications.clear();
}
