import RedisStore from "rate-limit-redis";
import { redis } from "./ioredis";

let anonymousStoreCount = 0;

export function makeRedisStore(prefix?: string) {
    const resolvedPrefix = prefix ?? `rl:auto${++anonymousStoreCount}:`;
    return new RedisStore({
        prefix: resolvedPrefix,
        sendCommand: (...args: string[]) => (redis.call as any)(...args) as any,
    });
}
