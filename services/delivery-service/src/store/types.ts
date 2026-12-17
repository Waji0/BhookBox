export type DeliveryStatus =
  | "broadcasted"
  | "accepted"
  | "arrived_at_restaurant"
  | "picked_up"
  | "on_the_way"
  | "arrived_at_customer"
  | "delivered";

export interface GeoPoint {
  lat: number;
  lon: number;
}

export interface RiderVehicleRecord {
  id: string;
  riderId: string;
  companyName: string;
  model: string;
  year: string;
  registrationNumber: string;
  numberPlate: string;
  approve: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface DeliveryAssignmentRecord {
  id: string;
  orderId: string;
  subOrderId: string;
  restaurantId: string;
  restaurantName: string;
  pickupLocation: GeoPoint;
  dropoffLocation: GeoPoint;
  broadcastedRiderIds: string[];
  assignedRiderId: string | null;
  status: DeliveryStatus;
  deliveryOtpHash: string | null;
  deliveryOtpExpiresAt: Date | null;
  isOtpVerified: boolean;
  amountToCollectMinor: number;
  codStatus: "already_paid" | "pending" | "collected";
  riderFeeMinor: number;
  acceptedAt: Date | null;
  deliveredAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface TripBreadcrumbRecord {
  id: string;
  deliveryId: string;
  riderId: string;
  lat: number;
  lon: number;
  recordedAt: Date;
}

export interface ChatMessageRecord {
  id: string;
  orderId: string;
  senderId: string;
  senderRole: string;
  message: string;
  createdAt: Date;
}

export interface DeliveryRepository {
  createVehicle(
    input: Omit<RiderVehicleRecord, "id" | "createdAt" | "updatedAt">
  ): Promise<RiderVehicleRecord>;
  findVehicleByRiderId(riderId: string): Promise<RiderVehicleRecord | null>;
  listPendingVehicles(): Promise<RiderVehicleRecord[]>;
  approveVehicle(vehicleId: string, approve: boolean): Promise<RiderVehicleRecord | null>;

  createAssignment(
    input: Omit<DeliveryAssignmentRecord, "id" | "createdAt" | "updatedAt">
  ): Promise<DeliveryAssignmentRecord>;
  findAssignmentById(id: string): Promise<DeliveryAssignmentRecord | null>;
  findAssignmentByOrderId(orderId: string): Promise<DeliveryAssignmentRecord | null>;
  findActiveAssignmentByRider(riderId: string): Promise<DeliveryAssignmentRecord | null>;
  listBroadcastedForRider(riderId: string): Promise<DeliveryAssignmentRecord[]>;
  listCompletedByRider(riderId: string): Promise<DeliveryAssignmentRecord[]>;
  updateAssignment(
    id: string,
    patch: Partial<DeliveryAssignmentRecord>
  ): Promise<DeliveryAssignmentRecord | null>;

  appendBreadcrumb(input: Omit<TripBreadcrumbRecord, "id">): Promise<TripBreadcrumbRecord>;
  listBreadcrumbs(deliveryId: string, limit?: number): Promise<TripBreadcrumbRecord[]>;

  appendChatMessage(input: Omit<ChatMessageRecord, "id" | "createdAt">): Promise<ChatMessageRecord>;
  listChatMessages(orderId: string, limit?: number): Promise<ChatMessageRecord[]>;
}

export interface DeliveryEventPublisher {
  publish(routingKey: string, payload: unknown): Promise<void>;
}

export interface RealtimeEmitter {
  emitToRider(riderId: string, event: string, payload: unknown): void;
  emitToOrder(orderId: string, event: string, payload: unknown): void;
}
