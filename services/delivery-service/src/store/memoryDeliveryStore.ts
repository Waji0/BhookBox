import crypto from "crypto";
import type {
  ChatMessageRecord,
  DeliveryAssignmentRecord,
  DeliveryRepository,
  RiderVehicleRecord,
  TripBreadcrumbRecord,
} from "./types";

const ACTIVE_STATUSES = new Set([
  "accepted",
  "arrived_at_restaurant",
  "picked_up",
  "on_the_way",
  "arrived_at_customer",
]);

export class MemoryDeliveryRepository implements DeliveryRepository {
  private vehicles = new Map<string, RiderVehicleRecord>();
  private assignments = new Map<string, DeliveryAssignmentRecord>();
  private breadcrumbs: TripBreadcrumbRecord[] = [];
  private chats: ChatMessageRecord[] = [];

  async createVehicle(
    input: Omit<RiderVehicleRecord, "id" | "createdAt" | "updatedAt">
  ): Promise<RiderVehicleRecord> {
    const now = new Date();
    const rec: RiderVehicleRecord = { ...input, id: crypto.randomUUID(), createdAt: now, updatedAt: now };
    this.vehicles.set(rec.id, rec);
    return { ...rec };
  }

  async findVehicleByRiderId(riderId: string): Promise<RiderVehicleRecord | null> {
    for (const v of this.vehicles.values()) {
      if (v.riderId === riderId) return { ...v };
    }
    return null;
  }

  async listPendingVehicles(): Promise<RiderVehicleRecord[]> {
    return Array.from(this.vehicles.values()).filter((v) => !v.approve);
  }

  async approveVehicle(vehicleId: string, approve: boolean): Promise<RiderVehicleRecord | null> {
    const v = this.vehicles.get(vehicleId);
    if (!v) return null;
    v.approve = approve;
    v.updatedAt = new Date();
    return { ...v };
  }

  async createAssignment(
    input: Omit<DeliveryAssignmentRecord, "id" | "createdAt" | "updatedAt">
  ): Promise<DeliveryAssignmentRecord> {
    const now = new Date();
    const rec: DeliveryAssignmentRecord = { ...input, id: crypto.randomUUID(), createdAt: now, updatedAt: now };
    this.assignments.set(rec.id, rec);
    return { ...rec };
  }

  async findAssignmentById(id: string): Promise<DeliveryAssignmentRecord | null> {
    const a = this.assignments.get(id);
    return a ? { ...a } : null;
  }

  async findAssignmentByOrderId(orderId: string): Promise<DeliveryAssignmentRecord | null> {
    for (const a of this.assignments.values()) {
      if (a.orderId === orderId) return { ...a };
    }
    return null;
  }

  async findActiveAssignmentByRider(riderId: string): Promise<DeliveryAssignmentRecord | null> {
    for (const a of this.assignments.values()) {
      if (a.assignedRiderId === riderId && ACTIVE_STATUSES.has(a.status)) return { ...a };
    }
    return null;
  }

  async listBroadcastedForRider(riderId: string): Promise<DeliveryAssignmentRecord[]> {
    return Array.from(this.assignments.values()).filter(
      (a) => a.status === "broadcasted" && a.broadcastedRiderIds.includes(riderId)
    );
  }

  async listCompletedByRider(riderId: string): Promise<DeliveryAssignmentRecord[]> {
    return Array.from(this.assignments.values()).filter(
      (a) => a.assignedRiderId === riderId && a.status === "delivered"
    );
  }

  async updateAssignment(
    id: string,
    patch: Partial<DeliveryAssignmentRecord>
  ): Promise<DeliveryAssignmentRecord | null> {
    const existing = this.assignments.get(id);
    if (!existing) return null;
    const updated: DeliveryAssignmentRecord = { ...existing, ...patch, updatedAt: new Date() };
    this.assignments.set(id, updated);
    return { ...updated };
  }

  async appendBreadcrumb(input: Omit<TripBreadcrumbRecord, "id">): Promise<TripBreadcrumbRecord> {
    const rec: TripBreadcrumbRecord = { ...input, id: crypto.randomUUID() };
    this.breadcrumbs.push(rec);
    return { ...rec };
  }

  async listBreadcrumbs(deliveryId: string, limit = 50): Promise<TripBreadcrumbRecord[]> {
    return this.breadcrumbs
      .filter((b) => b.deliveryId === deliveryId)
      .slice(-limit);
  }

  async appendChatMessage(input: Omit<ChatMessageRecord, "id" | "createdAt">): Promise<ChatMessageRecord> {
    const rec: ChatMessageRecord = { ...input, id: crypto.randomUUID(), createdAt: new Date() };
    this.chats.push(rec);
    return { ...rec };
  }

  async listChatMessages(orderId: string, limit = 50): Promise<ChatMessageRecord[]> {
    return this.chats.filter((c) => c.orderId === orderId).slice(-limit);
  }
}
