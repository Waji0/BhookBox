import path from "path";
import dotenv from "dotenv";
import { Pool } from "pg";
import { runOrderPaymentMigrations } from "../store/pgOrderRepository";

dotenv.config({ path: path.resolve(__dirname, "..", "..", "..", "..", ".env") });

const SEED_COUPONS = [
  {
    code: "WELCOME100",
    discountType: "FLAT_MINOR",
    discountValue: 10000, // 100.00 PKR off
    minOrderMinor: 30000,
    maxUses: 500,
  },
  {
    code: "BHOOK20",
    discountType: "PERCENT",
    discountValue: 20, // 20% off
    minOrderMinor: 50000,
    maxUses: 200,
  },
  {
    code: "FLASH1",
    discountType: "FLAT_MINOR",
    discountValue: 25000, // 250.00 PKR off — single-use to demo Redis distributed lock!
    minOrderMinor: 20000,
    maxUses: 1,
  },
];

async function seed() {
  const pool = new Pool({
    connectionString:
      process.env.DATABASE_URL ?? "postgresql://bhookbox:bhookbox_dev_pass@localhost:5433/bhookbox_db",
  });
  await runOrderPaymentMigrations(pool);

  for (const c of SEED_COUPONS) {
    await pool.query(
      `INSERT INTO order_svc.coupons (code, discount_type, discount_value, min_order_minor, max_uses)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (code) DO NOTHING`,
      [c.code, c.discountType, c.discountValue, c.minOrderMinor, c.maxUses]
    );
    console.log(`✅ Seeded coupon: ${c.code} (${c.discountType}=${c.discountValue}, maxUses=${c.maxUses})`);
  }

  await pool.end();
}

seed().catch((err) => {
  console.error("❌ Order coupon seed failed:", err);
  process.exit(1);
});
