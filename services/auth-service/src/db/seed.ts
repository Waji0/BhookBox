import path from "path";
import dotenv from "dotenv";
import bcrypt from "bcryptjs";
import { Pool } from "pg";
import { PgAuthRepository, runAuthMigrations } from "../store/pgRepository";

dotenv.config({ path: path.resolve(__dirname, "..", "..", "..", "..", ".env") });

const SEED_USERS = [
  {
    fullName: "Amina Tariq (SuperAdmin)",
    email: "admin@bhookbox.dev",
    password: "Admin@1234",
    phone: "+923001111111",
    role: "superAdmin" as const,
  },
  {
    fullName: "Bilal Ahmed (Spice Route Owner)",
    email: "owner@bhookbox.dev",
    password: "Owner@1234",
    phone: "+923002222222",
    role: "owner" as const,
  },
  {
    fullName: "Hamza Ali (Delivery Rider)",
    email: "rider@bhookbox.dev",
    password: "Rider@1234",
    phone: "+923003333333",
    role: "rider" as const,
  },
  {
    fullName: "Sara Khan (Customer)",
    email: "customer@bhookbox.dev",
    password: "Customer@1234",
    phone: "+923004444444",
    role: "customer" as const,
  },
];

async function seed() {
  const pool = new Pool({
    connectionString:
      process.env.DATABASE_URL ?? "postgresql://bhookbox:bhookbox_dev_pass@localhost:5433/bhookbox_db",
  });

  await runAuthMigrations(pool);
  const repo = new PgAuthRepository(pool);

  for (const u of SEED_USERS) {
    const existing = await repo.findUserByEmail(u.email);
    if (existing) {
      console.log(`⏭️  Already exists: ${u.email} (${u.role})`);
      continue;
    }
    const passwordHash = await bcrypt.hash(u.password, 10);
    const created = await repo.createUser({
      fullName: u.fullName,
      email: u.email,
      passwordHash,
      phone: u.phone,
      role: u.role,
      isVerified: true,
    });
    console.log(`✅ Seeded ${u.role}: ${u.email} / ${u.password} (id=${created.id})`);

    if (u.role === "customer") {
      await repo.createAddress({
        userId: created.id,
        label: "Home",
        addressText: "House 42, Block H, Gulberg II",
        city: "Lahore",
        country: "Pakistan",
        lat: 31.5105,
        lon: 74.3487,
        isDefault: true,
      });
      await repo.createAddress({
        userId: created.id,
        label: "Office",
        addressText: "Arfa Software Technology Park, Ferozepur Rd",
        city: "Lahore",
        country: "Pakistan",
        lat: 31.4758,
        lon: 74.3426,
        isDefault: false,
      });
      console.log("   ↳ Seeded 2 saved delivery addresses (Home & Office)");
    }
  }

  await pool.end();
}

seed().catch((err) => {
  console.error("❌ Auth seed failed:", err);
  process.exit(1);
});
