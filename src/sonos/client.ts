import { SonosWebSocketApi } from './api/websocket';
import { EventType } from './constants';
import { FailedCommand } from './errors';
import { SonosGroup } from './group';
import { SonosPlayer } from './player';
import { getDiscoveryInfo, DiscoveryOptions } from './utils';
import { Group, Groups, SonosEvent } from './types';

/** When to try again to set up a group whose coordinator changed while it was set up. */
const GROUP_SETUP_RETRY_DELAYS_MS = [1_000, 3_000, 10_000];

type Subscriber = {
  cb: (event: SonosEvent) => void;
  eventFilter?: Set<EventType>;
  objectIdFilter?: Set<string>;
};

export interface SonosClientOptions extends DiscoveryOptions {
  logger?: Console;
  heartbeatIntervalMs?: number;
  retryDelayMs?: number;
  retryJitterMs?: number;
  maxReconnects?: number;
}

export class SonosClient {
  public api!: SonosWebSocketApi;
  public playerId!: string;
  public householdId!: string;
  public player: SonosPlayer | null = null;

  private groupMap = new Map<string, SonosGroup>();
  private subscribers: Subscriber[] = [];
  private logger: Console;
  private readonly port?: number;
  private bootstrapPromise: Promise<void> | null = null;
  private connectedPlayerIds = new Set<string>();
  private unsubscribeGroups: (() => void) | null = null;

  constructor(private playerIp: string, options: SonosClientOptions = {}) {
    this.logger = options.logger ?? console;
    this.port = options.port;
  }

  get groups(): SonosGroup[] {
    return Array.from(this.groupMap.values());
  }

  subscribe(
    cb: Subscriber['cb'],
    eventFilter?: EventType | EventType[] | null,
    objectIdFilter?: string | string[] | null,
  ): () => void {
    const eventSet =
      eventFilter == null
        ? undefined
        : Array.isArray(eventFilter)
          ? new Set(eventFilter)
          : new Set([eventFilter]);
    const objectSet =
      objectIdFilter == null
        ? undefined
        : Array.isArray(objectIdFilter)
          ? new Set(objectIdFilter)
          : new Set([objectIdFilter]);
    const sub: Subscriber = {
      cb,
      eventFilter: eventSet,
      objectIdFilter: objectSet,
    };
    this.subscribers.push(sub);
    return () => {
      this.subscribers = this.subscribers.filter((s) => s !== sub);
    };
  }

  signalEvent(event: SonosEvent): void {
    for (const sub of this.subscribers) {
      if (sub.eventFilter && !sub.eventFilter.has(event.eventType)) continue;
      if (sub.objectIdFilter && event.objectId && !sub.objectIdFilter.has(event.objectId)) {
        continue;
      }
      sub.cb(event);
    }
  }

  async connect(options?: SonosClientOptions): Promise<void> {
    let discovery;
    try {
      discovery = await getDiscoveryInfo(this.playerIp, {
        ...options,
        port: options?.port ?? this.port,
      });
    } catch (err) {
      this.logger.warn?.('Sonos discovery failed', {
        playerIp: this.playerIp,
        message: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
    this.logger.debug?.('Sonos discovery info', {
      playerIp: this.playerIp,
      playerId: discovery.playerId,
      householdId: discovery.householdId,
      websocketUrl: discovery.websocketUrl,
    });
    this.playerId = discovery.playerId;
    this.householdId = discovery.householdId;
    this.api = new SonosWebSocketApi(discovery.websocketUrl, {
      heartbeatIntervalMs: options?.heartbeatIntervalMs,
      retryDelayMs: options?.retryDelayMs,
      retryJitterMs: options?.retryJitterMs,
      maxReconnects: options?.maxReconnects,
    });
    if (options?.logger) this.api.logger = options.logger;
    this.api.onConnect = () => this.handleSocketConnected();
    this.api.onDisconnect = (reason?: string) => this.handleSocketDisconnected(reason);
    await this.api.connect();
  }

  async disconnect(): Promise<void> {
    for (const group of this.groupMap.values()) {
      group.cleanup();
    }
    this.player?.cleanup();
    this.unsubscribeGroups?.();
    this.unsubscribeGroups = null;
    await this.api.disconnect();
  }

  async start(): Promise<void> {
    await this.bootstrap();
    await this.api.startListening();
  }

  private async bootstrap(reconnect = false): Promise<void> {
    if (this.bootstrapPromise) return this.bootstrapPromise;
    this.bootstrapPromise = (async () => {
      if (!this.api || !this.api.connected) {
        await this.connect();
      }
      if (reconnect || this.groupMap.size) {
        for (const group of this.groupMap.values()) group.cleanup();
        this.groupMap.clear();
      }
      // The previous round's player and household subscriptions go too: left behind, every
      // reconnect added another of each ("Duplicate subscription detected").
      this.player?.cleanup();
      this.unsubscribeGroups?.();
      this.unsubscribeGroups = null;
      const groupsData = await this.api.groups.getGroups(this.householdId, true);
      for (const groupData of groupsData.groups) {
        await this.setupGroup(groupData);
      }
      const playerData = groupsData.players.find((p) => p.id === this.playerId);
      if (!playerData) {
        throw new FailedCommand('playerNotFound', 'Local player not returned in groups response');
      }
      this.player = new SonosPlayer(this, playerData);
      await this.player.init();
      this.connectedPlayerIds = new Set(groupsData.players.map((p) => p.id));
      this.unsubscribeGroups = await this.api.groups.subscribe(this.householdId, (data) =>
        this.handleGroupsEvent(data),
      );
      this.signalEvent({ eventType: EventType.CONNECTED, objectId: this.playerId });
    })();
    try {
      await this.bootstrapPromise;
    } finally {
      this.bootstrapPromise = null;
    }
  }

  async createGroup(playerIds: string[], musicContextGroupId?: string): Promise<void> {
    await this.api.groups.createGroup(this.householdId, playerIds, musicContextGroupId);
  }

  private async setupGroup(groupData: Group): Promise<void> {
    const group = new SonosGroup(this, groupData);
    this.groupMap.set(group.id, group);
    await group.init();
    if (this.player) this.player.checkActiveGroup();
    if (!group.isSetUp) this.retryGroupSetup(group);
  }

  /**
   * Try again to set up a group whose coordinator changed while it was being set up.
   *
   * Left as it was, the group stayed in the map with no events: it read as stopped while its
   * speakers played, until a restart. A later groups event does not always come to repair it, so
   * this does not wait for one.
   */
  private retryGroupSetup(group: SonosGroup, attempt = 0): void {
    if (attempt >= GROUP_SETUP_RETRY_DELAYS_MS.length) {
      this.logger.warn?.(`Sonos group ${group.id} could not be set up`);
      return;
    }
    const timer = setTimeout(() => {
      if (this.groupMap.get(group.id) !== group || group.isSetUp) return;
      group
        .init()
        .then(() => {
          if (this.groupMap.get(group.id) !== group) {
            group.cleanup();
            return;
          }
          if (group.isSetUp) {
            this.player?.checkActiveGroup();
            return;
          }
          this.retryGroupSetup(group, attempt + 1);
        })
        .catch((err) => this.logger.error?.(`Failed to set up Sonos group ${group.id}`, err));
    }, GROUP_SETUP_RETRY_DELAYS_MS[attempt]);
    timer.unref?.();
  }

  private handleGroupsEvent(groupsData: Groups): void {
    for (const groupData of groupsData.groups) {
      const existing = this.groupMap.get(groupData.id);
      if (existing) {
        existing.updateData(groupData);
        if (!existing.isSetUp) {
          void existing
            .init()
            .then(() => existing.isSetUp && this.player?.checkActiveGroup())
            .catch((err) => this.logger.error?.(`Failed to set up Sonos group ${existing.id}`, err));
        }
        continue;
      }
      void this.setupGroup(groupData);
    }

    const removedIds = new Set(this.groupMap.keys());
    for (const g of groupsData.groups) removedIds.delete(g.id);
    for (const removedId of removedIds) {
      const group = this.groupMap.get(removedId);
      group?.cleanup();
      this.groupMap.delete(removedId);
      this.signalEvent({
        eventType: EventType.GROUP_REMOVED,
        objectId: removedId,
        data: group,
      });
    }

    const incomingPlayers = new Set(groupsData.players.map((p) => p.id));
    // removals
    for (const prev of Array.from(this.connectedPlayerIds)) {
      if (!incomingPlayers.has(prev)) {
        this.signalEvent({
          eventType: EventType.PLAYER_REMOVED,
          objectId: prev,
          data: prev,
        });
        this.connectedPlayerIds.delete(prev);
      }
    }
    // updates/additions
    for (const playerData of groupsData.players) {
      if (playerData.id === this.playerId && this.player) {
        this.player.updateData(playerData);
      }
      if (!this.connectedPlayerIds.has(playerData.id)) {
        this.connectedPlayerIds.add(playerData.id);
        this.signalEvent({
          eventType: EventType.PLAYER_ADDED,
          objectId: playerData.id,
          data: playerData,
        });
      }
    }

    // Re-resolve the local player's active group after any groups-event change.
    // Without this, the cached activeGroup goes stale when Sonos reshuffles
    // groups (e.g. after pause), causing follow-up commands to be dropped.
    this.player?.checkActiveGroup();
  }

  private async handleSocketConnected(): Promise<void> {
    try {
      await this.bootstrap(true);
    } catch (err) {
      this.logger.error?.('Failed to bootstrap after reconnect', err);
    }
  }

  private handleSocketDisconnected(reason?: string): void {
    this.signalEvent({
      eventType: EventType.DISCONNECTED,
      objectId: this.playerId,
      data: reason,
    });
  }
}
