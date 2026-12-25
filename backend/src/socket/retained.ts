export interface RetainedEntry {
  payload: unknown;
  /** Server timestamp when this value was first received. */
  receivedAt: number;
}

export class RetainedStore {
  private byTopic = new Map<string, RetainedEntry>();

  set(topic: string, payload: unknown, receivedAt = Date.now()): void {
    this.byTopic.set(topic, { payload, receivedAt });
  }

  get(topic: string): unknown {
    return this.byTopic.get(topic)?.payload;
  }

  getEntry(topic: string): RetainedEntry | undefined {
    return this.byTopic.get(topic);
  }

  clear(): void {
    this.byTopic.clear();
  }
}
