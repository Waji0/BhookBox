import path from "path";
import dotenv from "dotenv";
import mongoose from "mongoose";
import { MongoCatalogRepository } from "../store/mongoRepository";
import { MemoryCatalogCache } from "../store/memoryStore";
import { RabbitCatalogPublisher } from "../events/rabbitPublisher";
import { CatalogService } from "../services/catalogService";

dotenv.config({ path: path.resolve(__dirname, "..", "..", "..", "..", ".env") });

const SEED_CATALOG = [
  {
    name: "Spice Route Karahi & Biryani",
    description: "Authentic Lahori handi, charcoal tikka, and fragrant Sindhi biryani.",
    addressText: "MM Alam Road, Gulberg III",
    city: "Lahore",
    lat: 31.5123,
    lon: 74.3519,
    cuisines: ["Pakistani", "Biryani", "BBQ"],
    prepTimeMinutes: 25,
    menus: [
      {
        name: "Special Chicken Biryani",
        description: "Fragrant basmati rice slow-cooked with saffron, tender spiced chicken, and raita.",
        category: "Biryani & Rice",
        priceMinor: 65000,
        dietaryTags: ["Halal", "Spicy"],
        modifierGroups: [
          {
            name: "Spice Level",
            required: true,
            minSelect: 1,
            maxSelect: 1,
            options: [
              { name: "Mild", priceDeltaMinor: 0 },
              { name: "Medium", priceDeltaMinor: 0 },
              { name: "Lahori Hot", priceDeltaMinor: 0 },
            ],
          },
          {
            name: "Add-ons",
            required: false,
            minSelect: 0,
            maxSelect: 2,
            options: [
              { name: "Extra Raita", priceDeltaMinor: 8000 },
              { name: "Shami Kabab", priceDeltaMinor: 15000 },
            ],
          },
        ],
      },
      {
        name: "Smoky Mutton Karahi",
        description: "Wok-seared tender mutton simmered with tomatoes, ginger, green chilies, and butter.",
        category: "Karahi",
        priceMinor: 185000,
        dietaryTags: ["Halal", "Spicy", "Gluten-Free"],
      },
      {
        name: "Charcoal Chicken Malai Boti",
        description: "Creamy marinated boneless chicken grilled over live charcoal.",
        category: "BBQ",
        priceMinor: 95000,
        dietaryTags: ["Halal", "High-Protein"],
      },
    ],
  },
  {
    name: "Crust & Ember Artisanal Pizza",
    description: "Wood-fired sourdough Neapolitan pizzas with imported mozzarella.",
    addressText: "Y-Block Commercial, DHA Phase 3",
    city: "Lahore",
    lat: 31.4726,
    lon: 74.3765,
    cuisines: ["Italian", "Pizza"],
    prepTimeMinutes: 20,
    menus: [
      {
        name: "Margherita Classica",
        description: "San Marzano tomato sauce, fresh buffalo mozzarella, and sweet basil on charred crust.",
        category: "Wood-Fired Pizza",
        priceMinor: 120000,
        dietaryTags: ["Veg", "Halal"],
      },
      {
        name: "Spicy Peri-Peri Chicken Pizza",
        description: "Zesty peri-peri chicken, jalapenos, red onions, and smoky garlic drizzle.",
        category: "Wood-Fired Pizza",
        priceMinor: 145000,
        dietaryTags: ["Halal", "Spicy"],
      },
      {
        name: "Truffle Mushroom Pasta",
        description: "Creamy fettuccine tossed with wild mushrooms, parmesan, and black truffle oil.",
        category: "Pasta",
        priceMinor: 110000,
        dietaryTags: ["Veg"],
      },
    ],
  },
  {
    name: "Green Bowl Healthy Kitchen",
    description: "Fresh protein bowls, cold-pressed smoothies, and vegan comfort meals.",
    addressText: "Packages Mall Food Boulevard",
    city: "Lahore",
    lat: 31.4712,
    lon: 74.3549,
    cuisines: ["Healthy", "Salads", "Vegan"],
    prepTimeMinutes: 15,
    menus: [
      {
        name: "Avocado Quinoa Power Bowl",
        description: "Tri-color quinoa, roasted chickpeas, Hass avocado, baby spinach, and tahini dressing.",
        category: "Bowls",
        priceMinor: 85000,
        dietaryTags: ["Vegan", "Veg", "Gluten-Free"],
      },
      {
        name: "Spicy Thai Tofu Curry Soup",
        description: "Warming coconut red curry broth with crispy tofu, noodles, and lime.",
        category: "Soups",
        priceMinor: 72000,
        dietaryTags: ["Vegan", "Veg", "Spicy"],
      },
      {
        name: "Grilled Chicken Caesar Wrap",
        description: "Herb-grilled chicken, crisp romaine, and light parmesan dressing in whole-wheat wrap.",
        category: "Wraps",
        priceMinor: 68000,
        dietaryTags: ["Halal", "High-Protein"],
      },
    ],
  },
  {
    name: "Midnight Smash Burgers",
    description: "Double-seared crispy-edge smash burgers and loaded fries open till 4 AM.",
    addressText: "Clifton Block 5, Sea View Road",
    city: "Karachi",
    lat: 24.8138,
    lon: 67.0301,
    cuisines: ["Burgers", "Fast Food", "American"],
    prepTimeMinutes: 18,
    menus: [
      {
        name: "Double Truffle Smash Burger",
        description: "Two lacy beef patties, aged cheddar, caramelized onions, and truffle aioli on brioche.",
        category: "Burgers",
        priceMinor: 98000,
        dietaryTags: ["Halal"],
      },
      {
        name: "Fiery Nashville Crispy Chicken Burger",
        description: "Cayenne-glazed buttermilk fried chicken with house slaw and pickles.",
        category: "Burgers",
        priceMinor: 82000,
        dietaryTags: ["Halal", "Spicy"],
      },
      {
        name: "Loaded Masala Cheese Fries",
        description: "Crispy skin-on fries drenched in cheddar sauce, jalapenos, and tangy chaat spice.",
        category: "Sides",
        priceMinor: 45000,
        dietaryTags: ["Veg", "Spicy"],
      },
    ],
  },
];

async function seed() {
  const mongoUri =
    process.env.MONGO_URI ??
    "mongodb://bhookbox:bhookbox_dev_pass@localhost:27018/bhookbox_db?authSource=admin";
  await mongoose.connect(mongoUri);

  const publisher = new RabbitCatalogPublisher(
    process.env.RABBITMQ_URL ?? "amqp://bhookbox:bhookbox_dev_pass@localhost:5672"
  );
  try {
    await publisher.connect();
  } catch {
    console.warn("⚠️  RabbitMQ not reachable during seed; skipping live CQRS event publish.");
  }

  const repo = new MongoCatalogRepository();
  const catalogService = new CatalogService(repo, new MemoryCatalogCache(), publisher);
  const seedOwnerId = "00000000-0000-0000-0000-000000000001";

  for (const r of SEED_CATALOG) {
    const slug = `${r.name}-${r.city}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const existing = await repo.findRestaurantBySlug(slug);
    if (existing) {
      console.log(`⏭️  Restaurant already seeded: ${r.name}`);
      continue;
    }

    const created = await catalogService.createRestaurant(seedOwnerId, r);
    await catalogService.approveRestaurant(created.id, true);
    console.log(`✅ Seeded & approved restaurant: ${created.name} (${created.city})`);

    for (const m of r.menus) {
      await catalogService.addMenuItem(created.id, { id: seedOwnerId, role: "superAdmin" }, m);
      console.log(`   ↳ Added menu: ${m.name} (${m.priceMinor / 100} PKR)`);
    }
  }

  await publisher.close();
  await mongoose.disconnect();
}

seed().catch((err) => {
  console.error("❌ Catalog seed failed:", err);
  process.exit(1);
});
