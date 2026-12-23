import { Agent, fetch } from 'undici';

import { combineSignals } from './api/upnp/abort';
import { LOCAL_API_TOKEN, SONOS_API_PORT } from './constants';
import { DiscoveryInfo } from './types';

export interface DiscoveryOptions {
  dispatcher?: Agent;
  /** The TLS port of the local API (default 1443). Every zone of an Amp Multi has its own. */
  port?: number;
  signal?: AbortSignal;
}

export async function getDiscoveryInfo(
  playerIp: string,
  options?: DiscoveryOptions,
): Promise<DiscoveryInfo> {
  const dispatcher = options?.dispatcher ?? new Agent({ connect: { rejectUnauthorized: false } });
  const resp = await fetch(`https://${playerIp}:${options?.port ?? SONOS_API_PORT}/api/v1/players/local/info`, {
    method: 'GET',
    headers: { 'X-Sonos-Api-Key': LOCAL_API_TOKEN },
    dispatcher,
    signal: options?.signal,
  });
  if (!resp.ok) {
    throw new Error(`Sonos discovery failed (${resp.status} ${resp.statusText})`);
  }
  const data = (await resp.json()) as DiscoveryInfo;
  return data;
}

/** Where the zones of an Amp Multi serve their local API: one address, a port per zone. */
const ZONE_API_PORTS = [1443, 1444, 1445, 1446];

export interface FindPlayerApiPortOptions {
  dispatcher?: Agent;
  /** The ports to ask (default 1443 to 1446). */
  ports?: number[];
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * The port on which `host` serves the local API of the player with this id, or null when none
 * does. An Amp Multi has up to four players on one address, and only their own port reaches them:
 * the default one answers for the first zone, whichever zone was meant.
 */
export async function findPlayerApiPort(
  host: string,
  playerId: string,
  options: FindPlayerApiPortOptions = {},
): Promise<number | null> {
  const dispatcher = options.dispatcher ?? new Agent({ connect: { rejectUnauthorized: false } });
  const timeoutMs = options.timeoutMs ?? 1_500;
  const found = await Promise.all(
    (options.ports ?? ZONE_API_PORTS).map(async (port) => {
      try {
        const info = await getDiscoveryInfo(host, {
          dispatcher,
          port,
          signal: combineSignals(options.signal, AbortSignal.timeout(timeoutMs)),
        });
        return info.playerId === playerId ? port : null;
      } catch {
        // Nothing there, or too slow: not the port of this player.
        return null;
      }
    }),
  );
  return found.find((port) => port !== null) ?? null;
}
