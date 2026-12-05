import type { SonosWebSocketApi } from './websocket';

export type SubscribeCallback<T> = (payload: T) => void;
export type UnsubscribeCallback = () => void;

/**
 * Base helper for namespace handlers.
 */
export class SonosNamespace<TEventPayload> {
  protected listeners = new Map<string, SubscribeCallback<TEventPayload>>();
  public readonly eventType: string;

  constructor(
    protected api: SonosWebSocketApi,
    protected namespace: string,
    eventType: string,
    protected eventKey: string,
  ) {
    this.eventType = eventType;
  }

  protected async handleSubscribe(
    id: string,
    callback: SubscribeCallback<TEventPayload>,
  ): Promise<UnsubscribeCallback> {
    if (this.listeners.has(id)) {
      this.api.logger.error(`Duplicate subscription detected for ${id}`);
    }
    // A listener of its own, so the unsubscribe handed back can tell whether it is still the one
    // listening. The subscription on the socket is one per id: a teardown of an earlier object that
    // came in after a newer one subscribed the same id took the newer one's events away with it.
    const listener: SubscribeCallback<TEventPayload> = (payload) => callback(payload);
    this.listeners.set(id, listener);
    try {
      await this.api.sendCommand(this.namespace, 'subscribe', undefined, { [this.eventKey]: id });
    } catch (err) {
      if (this.listeners.get(id) === listener) this.listeners.delete(id);
      throw err;
    }

    return () => {
      if (this.listeners.get(id) !== listener) return;
      this.listeners.delete(id);
      this.api.sendCommandNoWait(this.namespace, 'unsubscribe', undefined, { [this.eventKey]: id });
    };
  }

  public handleEvent(event: Record<string, unknown>, eventData: TEventPayload): void {
    const id = event[this.eventKey];
    if (typeof id === 'string') {
      const handler = this.listeners.get(id);
      handler?.(eventData);
    }
  }
}
