import path from "path";
import dotenv from "dotenv";
import mongoose from "mongoose";
import { MongoReviewRepository } from "../store/mongoStore";

dotenv.config({ path: path.resolve(__dirname, "..", "..", "..", "..", ".env") });

async function seed() {
  const mongoUri =
    process.env.MONGO_URI ??
    "mongodb://bhookbox:bhookbox_dev_pass@127.0.0.1:27018/bhookbox_db?authSource=admin";
  await mongoose.connect(mongoUri);

  const restaurants = await mongoose.connection.db!.collection("restaurants").find({}).toArray();
  const repo = new MongoReviewRepository();

  for (const r of restaurants) {
    const restId = String(r._id);
    const existing = await repo.listByTargetCursor({ targetId: restId, limit: 1 });
    if (existing.length > 0) {
      console.log(`⏭️  Reviews already seeded for ${r.name}`);
      continue;
    }

    await repo.createReview({
      userId: "seed-customer-1",
      userName: "Sara Khan",
      orderId: `seed-order-${restId}-1`,
      targetType: "restaurant",
      targetId: restId,
      rating: 5,
      comment: `Piping hot food from ${r.name}! Super fast delivery and generous portions.`,
    });
    await repo.createReview({
      userId: "seed-customer-2",
      userName: "Usman Tariq",
      orderId: `seed-order-${restId}-2`,
      targetType: "restaurant",
      targetId: restId,
      rating: 4,
      comment: `Great taste and packaging. Will order again from ${r.name}!`,
    });
    console.log(`✅ Seeded 2 sample reviews for ${r.name}`);
  }

  await mongoose.disconnect();
}

seed().catch((err) => {
  console.error("❌ Review seed failed:", err);
  process.exit(1);
});
