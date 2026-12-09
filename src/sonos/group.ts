import { SonosClient } from './client';
import { EventType } from './constants';
import { FailedCommand } from './errors';
import {
  Container,
  ContainerType,
  Group,
  GroupVolume,
  MetadataStatus,
  MusicService,
  PlaybackActions,
  PlaybackStatus,
  PlayBackState,
  PlayModes,
  SessionStatus,
  Track,
} from './types';
import {
  normalizeContainerType,
  normalizeMusicService,
  PlaybackActionsWrapper,
  PlayModesWrapper,
} from './models';

const DEFAULT_APP_ID = 'com.lox.sonos.playback';
const DEFAULT_APP_CONTEXT = '1';

/** The player no longer has the session: another app took the group over, or it ended. */
function isGoneSession(err: FailedCommand): boolean {
  return err.errorCode === 'ERROR_SESSION_EVICTED' || err.errorCode === 'ERROR_INVALID_OBJECT_ID';
}

export class SonosGroup {
  public activeSessionId: string | null = null;
  private playbackStatus: PlaybackStatus | null = null;
  private playbackMetadata: MetadataStatus | null = null;
  private playbackStatusUpdatedAt = 0;
  private volumeData: GroupVolume | null = null;
  private playModes: PlayModesWrapper = new PlayModesWrapper({});
  private playbackActions: PlaybackActionsWrapper = new PlaybackActionsWrapper({});
  private unsubscribeCallbacks: Array<() => void> = [];
  private setUp = false;
  private initPromise: Promise<void> | null = null;

  constructor(
    private client: SonosClient,
    private data: Group,
  ) {}

  /**
   * Read the group's state and subscribe to its events. Calls while one is running share it.
   *
   * A group whose coordinator changed while it was being read is left as not set up, and can be
   * set up again with another call: see {@link isSetUp}.
   */
  init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.doInit().finally(() => {
        this.initPromise = null;
      });
    }
    return this.initPromise;
  }

  /** Whether the group's state was read and its events are subscribed. */
  get isSetUp(): boolean {
    return this.setUp;
  }

  private async doInit(): Promise<void> {
    if (this.setUp) return;
    try {
      this.volumeData = await this.client.api.groupVolume.getVolume(this.id);
      this.playbackStatus = await this.client.api.playback.getPlaybackStatus(this.id);
      this.playbackStatusUpdatedAt = Date.now();
      this.playbackActions = new PlaybackActionsWrapper(
        this.playbackStatus.availablePlaybackActions ?? {},
      );
      this.playModes = new PlayModesWrapper(this.playbackStatus.playModes ?? {});
      this.playbackMetadata = await this.client.api.playbackMetadata.getMetadataStatus(this.id);
      // One at a time into the list, so a subscription made before a later one failed is still
      // undone with the rest.
      this.unsubscribeCallbacks.push(
        await this.client.api.playback.subscribe(this.id, (data) => this.handlePlaybackStatusUpdate(data)),
      );
      this.unsubscribeCallbacks.push(
        await this.client.api.groupVolume.subscribe(this.id, (data) => this.handleVolumeUpdate(data)),
      );
      this.unsubscribeCallbacks.push(
        await this.client.api.playbackMetadata.subscribe(this.id, (data) => this.handleMetadataUpdate(data)),
      );
      this.setUp = true;
    } catch (err) {
      this.cleanup();
      if (err instanceof FailedCommand && err.errorCode === 'groupCoordinatorChanged') {
        this.volumeData = null;
        this.playbackStatus = null;
        this.playbackActions = new PlaybackActionsWrapper({});
        this.playModes = new PlayModesWrapper({});
        this.playbackMetadata = null;
        return;
      }
      throw err;
    }
    this.client.signalEvent({
      eventType: EventType.GROUP_ADDED,
      objectId: this.id,
      data: this,
    });
  }

  cleanup(): void {
    for (const cb of this.unsubscribeCallbacks) cb();
    this.unsubscribeCallbacks = [];
    this.setUp = false;
  }

  get id(): string {
    return this.data.id;
  }

  get name(): string {
    return this.data.name;
  }

  get coordinatorId(): string {
    return this.data.coordinatorId;
  }

  get playerIds(): string[] {
    return this.data.playerIds;
  }

  get areaIds(): string[] {
    return this.data.areaIds ?? [];
  }

  get playbackState(): PlayBackState {
    return (
      this.playbackStatus?.playbackState ??
      (this.data.playbackState as PlayBackState) ??
      PlayBackState.IDLE
    );
  }

  get playbackMetadataStatus(): MetadataStatus | null {
    return this.playbackMetadata;
  }

  get playbackActionsWrapper(): PlaybackActionsWrapper {
    return this.playbackActions;
  }

  get playModesWrapper(): PlayModesWrapper {
    return this.playModes;
  }

  get positionSeconds(): number {
    if (!this.playbackStatus) return 0;
    if (this.playbackState === PlayBackState.PLAYING) {
      const elapsed = (Date.now() - this.playbackStatusUpdatedAt) / 1000;
      return (this.playbackStatus.positionMillis ?? 0) / 1000 + elapsed;
    }
    return (this.playbackStatus.positionMillis ?? 0) / 1000;
  }

  get isDucking(): boolean {
    return this.playbackStatus?.isDucking ?? false;
  }

  get activeService(): MusicService | string | null {
    return normalizeMusicService(this.playbackMetadata?.container?.id?.serviceId);
  }

  get containerType(): ContainerType | string | null {
    return normalizeContainerType(this.playbackMetadata?.container?.type);
  }

  async play(): Promise<void> {
    await this.client.api.playback.play(this.id);
  }

  async pause(): Promise<void> {
    await this.client.api.playback.pause(this.id);
  }

  /**
   * Stop what the group plays and end our playback session.
   *
   * The session is left rather than suspended, so the player holds none afterwards and the next
   * play starts a fresh one. Without a session of ours, one is made and left at once, which stops
   * whatever plays. A session the player no longer has (another app took the group over, or it
   * ended) counts as stopped. Any other refusal is thrown: this used to report success for a stop
   * that never reached the player, so the speaker played on.
   */
  async stop(): Promise<void> {
    const sessionId = this.activeSessionId;
    this.activeSessionId = null;
    if (!sessionId) {
      await this.stopWithoutSession();
      return;
    }
    try {
      await this.client.api.playbackSession.leaveSession(sessionId);
    } catch (err) {
      if (!(err instanceof FailedCommand)) throw err;
      if (isGoneSession(err)) return;
      // A player that does not know leaveSession still knows suspend.
      await this.client.api.playbackSession.suspend(sessionId);
    }
  }

  private async stopWithoutSession(): Promise<void> {
    const session = await this.client.api.playbackSession.createSession(
      this.id,
      DEFAULT_APP_ID,
      DEFAULT_APP_CONTEXT,
    );
    try {
      await this.client.api.playbackSession.leaveSession(session.sessionId);
    } catch (err) {
      // Making the session already stopped the content; one left behind is replaced by the next
      // play.
      if (!(err instanceof FailedCommand)) throw err;
    }
  }

  async togglePlayPause(): Promise<void> {
    await this.client.api.playback.togglePlayPause(this.id);
  }

  async skipToNextTrack(): Promise<void> {
    await this.client.api.playback.skipToNextTrack(this.id);
  }

  async skipToPreviousTrack(): Promise<void> {
    await this.client.api.playback.skipToPreviousTrack(this.id);
  }

  async setPlayModes(options: PlayModes): Promise<void> {
    await this.client.api.playback.setPlayModes(this.id, options);
  }

  async seek(positionMillis: number): Promise<void> {
    await this.client.api.playback.seek(this.id, positionMillis);
  }

  async seekRelative(deltaMillis: number): Promise<void> {
    await this.client.api.playback.seekRelative(this.id, deltaMillis);
  }

  async loadLineIn(deviceId?: string, playOnCompletion = false): Promise<void> {
    await this.client.api.playback.loadLineIn(this.id, deviceId, playOnCompletion);
  }

  async modifyGroupMembers(playerIdsToAdd: string[], playerIdsToRemove: string[]): Promise<void> {
    await this.client.api.groups.modifyGroupMembers(this.id, playerIdsToAdd, playerIdsToRemove);
  }

  async setGroupMembers(playerIds: string[], areaIds?: string[]): Promise<void> {
    await this.client.api.groups.setGroupMembers(this.id, playerIds, areaIds);
  }

  async createPlaybackSession(
    appId = DEFAULT_APP_ID,
    appContext = DEFAULT_APP_CONTEXT,
    accountId?: string,
    customData?: Record<string, unknown>,
  ): Promise<SessionStatus> {
    const session = await this.client.api.playbackSession.createSession(
      this.id,
      appId,
      appContext,
      accountId,
      customData,
    );
    this.activeSessionId = session.sessionId;
    return session;
  }

  /**
   * Play a single stream URL in a playback session of its own.
   *
   * Every stream gets a new session. Reusing the one held from an earlier play loaded into a
   * session another app or a stop had already ended: refused with "sessionId does not match", or
   * accepted while the player kept the earlier stream and its title.
   */
  async playStreamUrl(url: string, metadata?: Container): Promise<void> {
    const session = await this.createPlaybackSession();
    try {
      await this.client.api.playbackSession.loadStreamUrl(session.sessionId, url, {
        playOnCompletion: true,
        stationMetadata: metadata as unknown as Record<string, unknown> | undefined,
      });
    } catch (err) {
      // A refused load is not played into again; the next play makes a new session.
      if (err instanceof FailedCommand && this.activeSessionId === session.sessionId) {
        this.activeSessionId = null;
      }
      throw err;
    }
  }

  async playCloudQueue(
    queueBaseUrl: string,
    options: {
      httpAuthorization?: string;
      useHttpAuthorizationForMedia?: boolean;
      itemId?: string;
      queueVersion?: string;
      positionMillis?: number;
      trackMetadata?: Track;
    },
  ): Promise<void> {
    await this.ensureSession();
    if (!this.activeSessionId) throw new Error('No active session');
    await this.client.api.playbackSession.loadCloudQueue(this.activeSessionId, queueBaseUrl, {
      ...options,
      playOnCompletion: true,
    });
  }

  updateData(newData: Group): void {
    let changed = false;
    for (const [key, value] of Object.entries(newData)) {
      if ((this.data as any)[key] !== value) {
        (this.data as any)[key] = value;
        changed = true;
      }
    }
    if (changed) {
      this.client.signalEvent({
        eventType: EventType.GROUP_UPDATED,
        objectId: this.id,
        data: this,
      });
    }
  }

  private async ensureSession(): Promise<void> {
    if (!this.activeSessionId) {
      await this.createPlaybackSession();
    }
  }

  private handlePlaybackStatusUpdate(data: PlaybackStatus): void {
    this.playbackStatus = data;
    this.playbackStatusUpdatedAt = Date.now();
    this.playbackActions = new PlaybackActionsWrapper(data.availablePlaybackActions ?? {});
    this.playModes = new PlayModesWrapper(data.playModes ?? {});
    this.client.signalEvent({
      eventType: EventType.GROUP_UPDATED,
      objectId: this.id,
      data: this,
    });
  }

  private handleMetadataUpdate(data: MetadataStatus): void {
    this.playbackMetadata = data;
    this.client.signalEvent({
      eventType: EventType.GROUP_UPDATED,
      objectId: this.id,
      data: this,
    });
  }

  private handleVolumeUpdate(data: GroupVolume): void {
    this.volumeData = data;
    this.client.signalEvent({
      eventType: EventType.GROUP_UPDATED,
      objectId: this.id,
      data: this,
    });
  }
}
