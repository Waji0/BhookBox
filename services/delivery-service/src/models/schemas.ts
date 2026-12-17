import mongoose, { Schema } from "mongoose";

const riderVehicleSchema = new Schema(
  {
    riderId: { type: String, required: true, unique: true, index: true },
    companyName: { type: String, required: true },
    model: { type: String, required: true },
    year: { type: String, required: true },
    registrationNumber: { type: String, required: true },
    numberPlate: { type: String, required: true },
    approve: { type: Boolean, default: false },
  },
  { timestamps: true, collection: "rider_vehicles" }
);

export const RiderVehicleModel =
  mongoose.models.RiderVehicle || mongoose.model("RiderVehicle", riderVehicleSchema);

const deliveryAssignmentSchema = new Schema(
  {
    orderId: { type: String, required: true, index: true },
    subOrderId: { type: String, required: true, index: true },
    restaurantId: { type: String, required: true },
    restaurantName: { type: String, required: true },
    pickupLocation: { lat: Number, lon: Number },
    dropoffLocation: { lat: Number, lon: Number },
    broadcastedRiderIds: { type: [String], default: [] },
    assignedRiderId: { type: String, default: null, index: true },
    status: {
      type: String,
      enum: [
        "broadcasted",
        "accepted",
        "arrived_at_restaurant",
        "picked_up",
        "on_the_way",
        "arrived_at_customer",
        "delivered",
      ],
      default: "broadcasted",
      index: true,
    },
    deliveryOtpHash: { type: String, default: null },
    deliveryOtpExpiresAt: { type: Date, default: null },
    isOtpVerified: { type: Boolean, default: false },
    amountToCollectMinor: { type: Number, default: 0 },
    codStatus: { type: String, enum: ["already_paid", "pending", "collected"], default: "already_paid" },
    riderFeeMinor: { type: Number, default: 15000 },
    acceptedAt: { type: Date, default: null },
    deliveredAt: { type: Date, default: null },
  },
  { timestamps: true, collection: "delivery_assignments" }
);

export const DeliveryAssignmentModel =
  mongoose.models.DeliveryAssignment || mongoose.model("DeliveryAssignment", deliveryAssignmentSchema);

const tripBreadcrumbSchema = new Schema(
  {
    deliveryId: { type: String, required: true, index: true },
    riderId: { type: String, required: true },
    lat: { type: Number, required: true },
    lon: { type: Number, required: true },
    recordedAt: { type: Date, default: Date.now },
  },
  { collection: "trip_breadcrumbs" }
);
tripBreadcrumbSchema.index({ deliveryId: 1, recordedAt: 1 });
tripBreadcrumbSchema.index({ recordedAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 90 });

export const TripBreadcrumbModel =
  mongoose.models.TripBreadcrumb || mongoose.model("TripBreadcrumb", tripBreadcrumbSchema);

const chatMessageSchema = new Schema(
  {
    orderId: { type: String, required: true, index: true },
    senderId: { type: String, required: true },
    senderRole: { type: String, required: true },
    message: { type: String, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: "chat_messages" }
);
chatMessageSchema.index({ orderId: 1, createdAt: -1 });

export const ChatMessageModel =
  mongoose.models.ChatMessage || mongoose.model("ChatMessage", chatMessageSchema);
