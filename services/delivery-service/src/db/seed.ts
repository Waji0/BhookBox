import path from "path";
import dotenv from "dotenv";
import mongoose from "mongoose";
import Redis from "ioredis";
import { MongoDeliveryRepository } from "../store/mongoDeliveryRepository";
import { RedisRiderGeoIndex } from "../geo/riderGeoIndex";

dotenv.config({ path: path.resolve(__dirname, "..", "..", "..", "..", ".env") });

async function seed() {
  const mongoUri =
    process.env.MONGO_URI ??
    "mongodb://bhookbox:bhookbox_dev_pass@127.0.0.1:27018/bhookbox_db?authSource=admin";
  await mongoose.connect(mongoUri);

  const redis = new Redis(process.env.REDIS_URL ?? "redis://127.0.0.1:6379");
  const repo = new MongoDeliveryRepository();
  const geo = new RedisRiderGeoIndex(redis);

  const demoRiders = [
    { id: "rider-lahore-1", lat: 31.513, lon: 74.351, plate: "LED-2026" },
    { id: "rider-lahore-2", lat: 31.509, lon: 74.348, plate: "LEB-4411" },
    { id: "rider-lahore-3", lat: 31.474, lon: 74.375, plate: "LEC-9988" },
  ];

  for (const r of demoRiders) {
    const existing = await repo.findVehicleByRiderId(r.id);
    if (!existing) {
      const created = await repo.createVehicle({
        riderId: r.id,
        companyName: "Honda",
        model: "CD 70",
        year: "2025",
        registrationNumber: `REG-${r.plate}`,
        numberPlate: r.plate,
        approve: true,
      });
      console.log(`✅ Seeded approved vehicle for ${r.id} (${created.numberPlate})`);
    }
    await geo.setRiderOnline(r.id, r.lat, r.lon);
    console.log(`📍 Added ${r.id} to Redis GEO at (${r.lat}, ${r.lon})`);
  }

  await redis.quit();
  await mongoose.disconnect();
}

seed().catch((err) => {
  console.error("❌ Delivery seed failed:", err);
  process.exit(1);
});
