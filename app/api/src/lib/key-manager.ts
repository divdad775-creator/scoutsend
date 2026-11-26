import { redis } from "./ioredis";
import { logger } from "./logger";

const BLOCK_TTL_429 = 3_600;
const BLOCK_TTL_AUTH = 86_400;

export interface VaultRedisClient {
  get(key: string): Promise<string | null>;
  setex(key: string, seconds: number, value: string): Promise<unknown>;
}

function inferVendorName(envCsvName: string, serviceName: string): string {
  const upper = envCsvName.toUpperCase();
  if (upper.startsWith("APOLLO_")) return "apollo";
  if (upper.startsWith("HUNTER_")) return "hunter";
  if (upper.startsWith("SERPER_")) return "serper";
  if (upper.startsWith("GOOGLE_PLACES_")) return "google-places";
  if (upper.startsWith("PDL_")) return "pdl";
  return serviceName.split("-")[0]?.toLowerCase() || serviceName.toLowerCase();
}

function inferCapabilityGroup(serviceName: string, explicitCapability?: string): string {
  if (explicitCapability) return explicitCapability.toLowerCase();
  const lower = serviceName.toLowerCase();
  if (
    lower === "apollo" ||
    lower === "apollo-research" ||
    lower === "apollo-search" ||
    lower === "apollo-lookalike" ||
    lower === "apollo-lookalike-people"
  ) {
    return "search";
  }
  if (
    lower === "apollo-provider" ||
    lower === "apollo-enrich" ||
    lower === "apollo-lookalike-enrich"
  ) {
    return "enrich";
  }
  if (lower === "hunter" || lower === "hunter-provider") {
    return "email";
  }
  if (lower.includes("places")) {
    return "places";
  }
  return lower;
}

export class ApiKeyVault {
  private readonly serviceName: string;
  private readonly vendorName: string;
  private readonly defaultCapabilityGroup: string;
  private readonly keys: string[];
  private readonly redisClient: VaultRedisClient;

  constructor(
    serviceName: string,
    envCsvName: string,
    options?: { redisClient?: VaultRedisClient; rawKeysOverride?: string },
  ) {
    this.serviceName = serviceName;
    this.vendorName = inferVendorName(envCsvName, serviceName);
    this.defaultCapabilityGroup = inferCapabilityGroup(serviceName);
    this.redisClient = options?.redisClient ?? redis;

    const singularName = envCsvName.endsWith("S") ? envCsvName.slice(0, -1) : envCsvName;
    const raw =
      options?.rawKeysOverride ??
      process.env[envCsvName] ??
      process.env[singularName] ??
      "";
    this.keys = raw
      .split(",")
      .map((k) => k.trim())
      .filter(Boolean);
  }

  hasConfiguredKeys(): boolean {
    return this.keys.length > 0;
  }

  private async isKeyBlocked(key: string, capability?: string): Promise<boolean> {
    const suffix = key.slice(-8);
    const capGroup = inferCapabilityGroup(this.serviceName, capability);
    const serviceOrCap = capability ?? this.serviceName;

    const keysToCheck = [
      `kv:blocked:${serviceOrCap}:${suffix}`,
      `kv:auth-blocked:${this.vendorName}:${suffix}`,
      `kv:cap-blocked:${this.vendorName}:${capGroup}:${suffix}`,
      `kv:rate-blocked:${this.vendorName}:${capGroup}:${suffix}`,
    ];

    for (const redisKey of keysToCheck) {
      const blocked = await this.redisClient.get(redisKey);
      if (blocked) return true;
    }
    return false;
  }

  async hasAvailableKey(capability?: string): Promise<boolean> {
    if (this.keys.length === 0) return false;
    for (const key of this.keys) {
      if (!(await this.isKeyBlocked(key, capability))) {
        return true;
      }
    }
    return false;
  }

  async acquireKey(capability?: string): Promise<string> {
    if (this.keys.length === 0) {
      throw new Error(`[key-manager] No keys configured for: ${this.serviceName}`);
    }

    for (const key of this.keys) {
      if (!(await this.isKeyBlocked(key, capability))) {
        return key;
      }
    }

    throw new Error(`[key-manager] All keys exhausted for: ${this.serviceName}`);
  }

  async reportFailure(key: string, statusCode: number, capability?: string): Promise<void> {
    const ttl = statusCode === 429 ? BLOCK_TTL_429 : BLOCK_TTL_AUTH;
    const suffix = key.slice(-8);
    const capGroup = inferCapabilityGroup(this.serviceName, capability);
    const serviceOrCap = capability ?? this.serviceName;

    // Always write legacy service-scoped block key
    await this.redisClient.setex(`kv:blocked:${serviceOrCap}:${suffix}`, ttl, "1");

    if (statusCode === 401) {
      // 401 = credential invalid across all capabilities for this vendor
      await this.redisClient.setex(`kv:auth-blocked:${this.vendorName}:${suffix}`, BLOCK_TTL_AUTH, "1");
    } else if (statusCode === 402 || statusCode === 403) {
      // 402/403 = plan entitlement or credit block for this capability group
      await this.redisClient.setex(
        `kv:cap-blocked:${this.vendorName}:${capGroup}:${suffix}`,
        BLOCK_TTL_AUTH,
        "1",
      );
    } else if (statusCode === 429) {
      // 429 = rate limit for this capability group
      await this.redisClient.setex(
        `kv:rate-blocked:${this.vendorName}:${capGroup}:${suffix}`,
        BLOCK_TTL_429,
        "1",
      );
    }

    logger.warn(
      {
        service: this.serviceName,
        vendor: this.vendorName,
        capabilityGroup: capGroup,
        statusCode,
        ttl,
      },
      "[key-manager] Key blocked",
    );
  }
}
