import type { RedisLike } from "./probe-guard";

/** In-memory Redis subset with a controllable clock. Test-only. */
export class FakeRedis implements RedisLike {
  readonly store = new Map<string, { v: string; exp: number | null }>();
  constructor(public now: () => number = Date.now) {}

  private live(k: string) {
    const e = this.store.get(k);
    if (!e) return null;
    if (e.exp !== null && e.exp <= this.now()) {
      this.store.delete(k);
      return null;
    }
    return e;
  }
  async get(k: string) { return this.live(k)?.v ?? null; }
  async set(k: string, v: string, _mode: "EX", seconds: number) {
    this.store.set(k, { v, exp: this.now() + seconds * 1000 });
    return "OK";
  }
  async incr(k: string) {
    const e = this.live(k);
    const n = (e ? Number(e.v) : 0) + 1;
    this.store.set(k, { v: String(n), exp: e?.exp ?? null });
    return n;
  }
  async expire(k: string, seconds: number) {
    const e = this.live(k);
    if (e) e.exp = this.now() + seconds * 1000;
    return e ? 1 : 0;
  }
  async mget(...ks: string[]) { return ks.map((k) => this.live(k)?.v ?? null); }
  async ttl(k: string) {
    const e = this.live(k);
    if (!e) return -2;
    return e.exp === null ? -1 : Math.ceil((e.exp - this.now()) / 1000);
  }
}
