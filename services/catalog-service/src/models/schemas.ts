import mongoose, { Schema, Document } from "mongoose";
import type { ModifierGroup } from "../store/types";

export interface IRestaurantDoc extends Document {
  ownerId: string;
  name: string;
  slug: string;
  description: string;
  addressText: string;
  city: string;
  country: string;
  location: { type: "Point"; coordinates: [number, number] };
  cuisines: string[];
  prepTimeMinutes: number;
  isOpen: boolean;
  approve: boolean;
  averageRating: number;
  reviewCount: number;
  imageUrl: string;
  createdAt: Date;
  updatedAt: Date;
}

const restaurantSchema = new Schema<IRestaurantDoc>(
  {
    ownerId: { type: String, required: true, index: true },
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true, unique: true, lowercase: true },
    description: { type: String, default: "" },
    addressText: { type: String, required: true },
    city: { type: String, required: true },
    country: { type: String, required: true, default: "Pakistan" },
    location: {
      type: { type: String, enum: ["Point"], default: "Point" },
      coordinates: { type: [Number], required: true }, // [lon, lat]
    },
    cuisines: { type: [String], required: true },
    prepTimeMinutes: { type: Number, required: true, default: 30 },
    isOpen: { type: Boolean, default: true },
    approve: { type: Boolean, default: false },
    averageRating: { type: Number, default: 0 },
    reviewCount: { type: Number, default: 0 },
    imageUrl: { type: String, default: "" },
  },
  { timestamps: true }
);

restaurantSchema.index({ location: "2dsphere" });
restaurantSchema.index({ city: 1, approve: 1, isOpen: 1 });
restaurantSchema.index({ cuisines: 1 });
restaurantSchema.index({ createdAt: -1, _id: -1 });

export const RestaurantModel =
  mongoose.models.Restaurant || mongoose.model<IRestaurantDoc>("Restaurant", restaurantSchema);

export interface IMenuDoc extends Document {
  restaurantId: string;
  name: string;
  description: string;
  category: string;
  priceMinor: number;
  currency: string;
  dietaryTags: string[];
  modifierGroups: ModifierGroup[];
  available: boolean;
  approve: boolean;
  imageUrl: string;
  createdAt: Date;
  updatedAt: Date;
}

const modifierOptionSchema = new Schema(
  {
    name: { type: String, required: true },
    priceDeltaMinor: { type: Number, required: true, default: 0 },
  },
  { _id: false }
);

const modifierGroupSchema = new Schema(
  {
    name: { type: String, required: true },
    required: { type: Boolean, default: false },
    minSelect: { type: Number, default: 0 },
    maxSelect: { type: Number, default: 1 },
    options: { type: [modifierOptionSchema], default: [] },
  },
  { _id: false }
);

const menuSchema = new Schema<IMenuDoc>(
  {
    restaurantId: { type: String, required: true, index: true },
    name: { type: String, required: true, trim: true },
    description: { type: String, default: "" },
    category: { type: String, required: true },
    priceMinor: { type: Number, required: true, min: 0 },
    currency: { type: String, default: "PKR" },
    dietaryTags: { type: [String], default: [] },
    modifierGroups: { type: [modifierGroupSchema], default: [] },
    available: { type: Boolean, default: true },
    approve: { type: Boolean, default: false },
    imageUrl: { type: String, default: "" },
  },
  { timestamps: true }
);

menuSchema.index({ restaurantId: 1, available: 1, approve: 1 });
menuSchema.index({ category: 1, priceMinor: 1 });

export const MenuModel = mongoose.models.Menu || mongoose.model<IMenuDoc>("Menu", menuSchema);
