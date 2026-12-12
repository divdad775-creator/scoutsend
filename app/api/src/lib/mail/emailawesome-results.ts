import type { Redis } from "ioredis";

const CHANNEL = "emailawesome:results";
const RESULT_TTL_SECONDS = 3600;

const resultKey = (id: string): string => `emailawesome:result:${id}`;

export interface EmailAwesomeCallback {
  id: string;
  email: string;
  status: string;
}

type Waiter = (callback: EmailAwesomeCallback) => void;

export function parseEmailAwesomeCallback(raw: unknown): EmailAwesomeCallback | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.id !== "string" || record.id.length === 0) return null;
  if (typeof record.email_address !== "string") return null;
  if (typeof record.email_address_status !== "string") return null;
  return { id: record.id, email: record.email_address, status: record.email_address_status };
}

// Reads the shape that publish() stores ({ id, email, status}), not the raw webhook body.
export function parseStored(value: string): EmailAwesomeCallback | null {
  try {
    const record = JSON.parse(value) as Record<string, unknown> | null;
    if (typeof record !== "object" || record === null) return null;
    if (typeof record.id !== "string" || record.id.length === 0) return null;
    if (typeof record.email !== "string" || typeof record.status !== "string") return null;
    return { id: record.id, email: record.email, status: record.status };
  } catch {
    return null;
  }
}

export class EmailAwesomeResultStore {
  private subscribing: Promise<void> | null = null;
  private readonly waiters = new Map<string, Set<Waiter>>();

  private async connection(): Promise<Redis> {
    const { redis } = await import("../ioredis");
    return redis;
  }

  async publish(callback: EmailAwesomeCallback): Promise<void> {
    const client = await this.connection();
    const serialized = JSON.stringify(callback);
    await client.set(resultKey(callback.id), serialized, "EX", RESULT_TTL_SECONDS);
    await client.publish(CHANNEL, serialized);
  }

  async wait(id: string, timeoutMs: number): Promise<EmailAwesomeCallback | null> {
    await this.ensureSubscribed();

    return new Promise<EmailAwesomeCallback | null>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;

      const finish = (value: EmailAwesomeCallback | null): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        this.removeWaiter(id, waiter);
        resolve(value);
      };

      const waiter: Waiter = (callback) => finish(callback);

      this.addWaiter(id, waiter);
      timer = setTimeout(() => finish(null), timeoutMs);

      this.read(id)
        .then((existing) => {
          if (existing) finish(existing);
        })
        .catch(() => undefined);
    });
  }

  private async read(id: string): Promise<EmailAwesomeCallback | null> {
    const stored = await (await this.connection()).get(resultKey(id));
    return stored ? parseStored(stored) : null;
  }

  private addWaiter(id: string, waiter: Waiter): void {
    const set = this.waiters.get(id) ?? new Set<Waiter>();
    set.add(waiter);
    this.waiters.set(id, set);
  }

  private removeWaiter(id: string, waiter: Waiter): void {
    const set = this.waiters.get(id);
    if (!set) return;
    set.delete(waiter);
    if (set.size === 0) this.waiters.delete(id);
  }

  private dispatch(message: string): void {
    const callback = parseStored(message);
    if (!callback) return;
    const set = this.waiters.get(callback.id);
    if (!set) return;
    for (const waiter of [...set]) waiter(callback);
  }

  private ensureSubscribed(): Promise<void> {
    if (this.subscribing) return this.subscribing;

    const pending = this.connection().then((client) => {
      const subscriber = client.duplicate();
      subscriber.on("error", () => undefined);
      subscriber.on("message", (_channel: string, message: string) => this.dispatch(message));
      return subscriber.subscribe(CHANNEL).then(
        () => undefined,
        (error: unknown) => {
          subscriber.disconnect();
          throw error;
        },
      );
    });

    this.subscribing = pending;
    pending.catch(() => {
      if (this.subscribing === pending) this.subscribing = null;
    });
    return pending;
  }
}

let store: EmailAwesomeResultStore | null = null;

export function getEmailAwesomeResults(): EmailAwesomeResultStore {
  if (!store) store = new EmailAwesomeResultStore();
  return store;
}
