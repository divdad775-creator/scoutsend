import RedisStore from "rate-limit-redis";
import { redis } from "./ioredis";

export function makeRedisStore(prefix?: string) {
    return new RedisStore({
        ...(prefix ? { prefix } : {}),
        sendCommand: (...args: string[]) => (redis.call as any)(...args) as any,
    });
}

