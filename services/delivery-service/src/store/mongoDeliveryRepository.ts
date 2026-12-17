import {
  ChatMessageModel,
  DeliveryAssignmentModel,
  RiderVehicleModel,
  TripBreadcrumbModel,
} from "../models/schemas";
import type {
  ChatMessageRecord,
  DeliveryAssignmentRecord,
  DeliveryRepository,
  RiderVehicleRecord,
  TripBreadcrumbRecord,
} from "./types";

function mapVehicle(doc: any): RiderVehicleRecord {
  return {
    id: String(doc._id),
    riderId: doc.riderId,
    companyName: doc.companyName,
    model: doc.model,
    year: doc.year,
    registrationNumber: doc.registrationNumber,
    numberPlate: doc.numberPlate,
    approve: Boolean(doc.approve),
    createdAt: new Date(doc.createdAt),
    updatedAt: new Date(doc.updatedAt),
  };
}

function mapAssignment(doc: any): DeliveryAssignmentRecord {
  return {
    id: String(doc._id),
    orderId: doc.orderId,
    subOrderId: doc.subOrderId,
    restaurantId: doc.restaurantId,
    restaurantName: doc.restaurantName,
    pickupLocation: doc.pickupLocation,
    dropoffLocation: doc.dropoffLocation,
    broadcastedRiderIds: doc.broadcastedRiderIds ?? [],
    assignedRiderId: doc.assignedRiderId ?? null,
    status: doc.status,
    deliveryOtpHash: doc.deliveryOtpHash ?? null,
    deliveryOtpExpiresAt: doc.deliveryOtpExpiresAt ? new Date(doc.deliveryOtpExpiresAt) : null,
    isOtpVerified: Boolean(doc.isOtpVerified),
    amountToCollectMinor: Number(doc.amountToCollectMinor ?? 0),
    codStatus: doc.codStatus ?? "already_paid",
    riderFeeMinor: Number(doc.riderFeeMinor ?? 15000),
    acceptedAt: doc.acceptedAt ? new Date(doc.acceptedAt) : null,
    deliveredAt: doc.deliveredAt ? new Date(doc.deliveredAt) : null,
    createdAt: new Date(doc.createdAt),
    updatedAt: new Date(doc.updatedAt),
  };
}

export class MongoDeliveryRepository implements DeliveryRepository {
  async createVehicle(
    input: Omit<RiderVehicleRecord, "id" | "createdAt" | "updatedAt">
  ): Promise<RiderVehicleRecord> {
    const doc = await RiderVehicleModel.create(input);
    return mapVehicle(doc.toObject());
  }

  async findVehicleByRiderId(riderId: string): Promise<RiderVehicleRecord | null> {
    const doc = await RiderVehicleModel.findOne({ riderId }).lean();
    return doc ? mapVehicle(doc) : null;
  }

  async listPendingVehicles(): Promise<RiderVehicleRecord[]> {
    const docs = await RiderVehicleModel.find({ approve: false }).sort({ createdAt: -1 }).lean();
    return docs.map(mapVehicle);
  }

  async approveVehicle(vehicleId: string, approve: boolean): Promise<RiderVehicleRecord | null> {
    const doc = await RiderVehicleModel.findByIdAndUpdate(vehicleId, { $set: { approve } }, { new: true }).lean();
    return doc ? mapVehicle(doc) : null;
  }

  async createAssignment(
    input: Omit<DeliveryAssignmentRecord, "id" | "createdAt" | "updatedAt">
  ): Promise<DeliveryAssignmentRecord> {
    const doc = await DeliveryAssignmentModel.create(input);
    return mapAssignment(doc.toObject());
  }

  async findAssignmentById(id: string): Promise<DeliveryAssignmentRecord | null> {
    const doc = await DeliveryAssignmentModel.findById(id).lean();
    return doc ? mapAssignment(doc) : null;
  }

  async findAssignmentByOrderId(orderId: string): Promise<DeliveryAssignmentRecord | null> {
    const doc = await DeliveryAssignmentModel.findOne({ orderId }).sort({ createdAt: -1 }).lean();
    return doc ? mapAssignment(doc) : null;
  }

  async findActiveAssignmentByRider(riderId: string): Promise<DeliveryAssignmentRecord | null> {
    const doc = await DeliveryAssignmentModel.findOne({
      assignedRiderId: riderId,
      status: { $in: ["accepted", "arrived_at_restaurant", "picked_up", "on_the_way", "arrived_at_customer"] },
    }).lean();
    return doc ? mapAssignment(doc) : null;
  }

  async listBroadcastedForRider(riderId: string): Promise<DeliveryAssignmentRecord[]> {
    const docs = await DeliveryAssignmentModel.find({
      status: "broadcasted",
      broadcastedRiderIds: riderId,
    })
      .sort({ createdAt: -1 })
      .lean();
    return docs.map(mapAssignment);
  }

  async listCompletedByRider(riderId: string): Promise<DeliveryAssignmentRecord[]> {
    const docs = await DeliveryAssignmentModel.find({
      assignedRiderId: riderId,
      status: "delivered",
    })
      .sort({ deliveredAt: -1 })
      .lean();
    return docs.map(mapAssignment);
  }

  async updateAssignment(
    id: string,
    patch: Partial<DeliveryAssignmentRecord>
  ): Promise<DeliveryAssignmentRecord | null> {
    const doc = await DeliveryAssignmentModel.findByIdAndUpdate(id, { $set: patch }, { new: true }).lean();
    return doc ? mapAssignment(doc) : null;
  }

  async appendBreadcrumb(input: Omit<TripBreadcrumbRecord, "id">): Promise<TripBreadcrumbRecord> {
    const doc = await TripBreadcrumbModel.create(input);
    const o = doc.toObject();
    return {
      id: String(o._id),
      deliveryId: o.deliveryId,
      riderId: o.riderId,
      lat: o.lat,
      lon: o.lon,
      recordedAt: new Date(o.recordedAt),
    };
  }

  async listBreadcrumbs(deliveryId: string, limit = 50): Promise<TripBreadcrumbRecord[]> {
    const docs = await TripBreadcrumbModel.find({ deliveryId })
      .sort({ recordedAt: 1 })
      .limit(limit)
      .lean();
    return docs.map((o: any) => ({
      id: String(o._id),
      deliveryId: o.deliveryId,
      riderId: o.riderId,
      lat: o.lat,
      lon: o.lon,
      recordedAt: new Date(o.recordedAt),
    }));
  }

  async appendChatMessage(input: Omit<ChatMessageRecord, "id" | "createdAt">): Promise<ChatMessageRecord> {
    const doc = await ChatMessageModel.create(input);
    const o = doc.toObject();
    return {
      id: String(o._id),
      orderId: o.orderId,
      senderId: o.senderId,
      senderRole: o.senderRole,
      message: o.message,
      createdAt: new Date(o.createdAt),
    };
  }

  async listChatMessages(orderId: string, limit = 50): Promise<ChatMessageRecord[]> {
    const docs = await ChatMessageModel.find({ orderId })
      .sort({ createdAt: 1 })
      .limit(limit)
      .lean();
    return docs.map((o: any) => ({
      id: String(o._id),
      orderId: o.orderId,
      senderId: o.senderId,
      senderRole: o.senderRole,
      message: o.message,
      createdAt: new Date(o.createdAt),
    }));
  }
}
