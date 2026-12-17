import type Redis from "ioredis";

export interface NearbyRider {
  riderId: string;
  distanceKm: number;
  lat: number;
  lon: number;
}

export interface RiderGeoIndex {
  setRiderOnline(riderId: string, lat: number, lon: number): Promise<void>;
  setRiderOffline(riderId: string): Promise<void>;
  getRiderLocation(riderId: string): Promise<{ lat: number; lon: number } | null>;
  findNearbyRiders(lat: number, lon: number, radiusKm: number, limit?: number): Promise<NearbyRider[]>;
}

const GEO_KEY = "bb:geo:riders:available";

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Number((2 * R * Math.asin(Math.sqrt(a))).toFixed(2));
}

/**
 * Production Redis GEO Engine (`GEOADD` / `GEOSEARCH` / `GEOPOS` / `ZREM`).
 * Replaces ForkSquare v1's slow MongoDB `$near` collection scans with sub-millisecond in-memory geospatial queries.
 */
export class RedisRiderGeoIndex implements RiderGeoIndex {
  constructor(private readonly redis: Redis) {}

  async setRiderOnline(riderId: string, lat: number, lon: number): Promise<void> {
    await this.redis.geoadd(GEO_KEY, lon, lat, riderId);
  }

  async setRiderOffline(riderId: string): Promise<void> {
    await this.redis.zrem(GEO_KEY, riderId);
  }

  async getRiderLocation(riderId: string): Promise<{ lat: number; lon: number } | null> {
    const res = await this.redis.geopos(GEO_KEY, riderId);
    const coords = res?.[0];
    if (!coords) return null;
    return { lon: Number(coords[0]), lat: Number(coords[1]) };
  }

  async findNearbyRiders(
    lat: number,
    lon: number,
    radiusKm: number,
    limit = 10
  ): Promise<NearbyRider[]> {
    const raw = (await this.redis.call(
      "GEOSEARCH",
      GEO_KEY,
      "FROMLONLAT",
      String(lon),
      String(lat),
      "BYRADIUS",
      String(radiusKm),
      "km",
      "ASC",
      "COUNT",
      String(limit),
      "WITHDIST",
      "WITHCOORD"
    )) as Array<[string, string, [string, string]]>;

    return (raw ?? []).map(([riderId, distStr, [rLon, rLat]]) => ({
      riderId,
      distanceKm: Number(Number(distStr).toFixed(2)),
      lon: Number(rLon),
      lat: Number(rLat),
    }));
  }
}

/**
 * Deterministic in-memory Geo index for fast unit/integration tests.
 */
export class MemoryRiderGeoIndex implements RiderGeoIndex {
  private riders = new Map<string, { lat: number; lon: number }>();

  async setRiderOnline(riderId: string, lat: number, lon: number): Promise<void> {
    this.riders.set(riderId, { lat, lon });
  }

  async setRiderOffline(riderId: string): Promise<void> {
    this.riders.delete(riderId);
  }

  async getRiderLocation(riderId: string): Promise<{ lat: number; lon: number } | null> {
    return this.riders.get(riderId) ?? null;
  }

  async findNearbyRiders(
    lat: number,
    lon: number,
    radiusKm: number,
    limit = 10
  ): Promise<NearbyRider[]> {
    const matches: NearbyRider[] = [];
    for (const [riderId, pos] of this.riders.entries()) {
      const distanceKm = haversineKm(lat, lon, pos.lat, pos.lon);
      if (distanceKm <= radiusKm) {
        matches.push({ riderId, distanceKm, lat: pos.lat, lon: pos.lon });
      }
    }
    matches.sort((a, b) => a.distanceKm - b.distanceKm);
    return matches.slice(0, limit);
  }
}
