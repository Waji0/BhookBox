import crypto from "crypto";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from "@bhookbox/shared-utils";
import { createEventEnvelope, ROUTING_KEYS } from "@bhookbox/shared-events";
import { haversineKm, type RiderGeoIndex } from "../geo/riderGeoIndex";
import type { DeliveryLock } from "../lock/deliveryLock";
import type {
  DeliveryEventPublisher,
  DeliveryRepository,
  DeliveryStatus,
  GeoPoint,
  RealtimeEmitter,
} from "../store/types";

const ALLOWED_TRANSITIONS: Record<DeliveryStatus, DeliveryStatus[]> = {
  broadcasted: ["accepted"],
  accepted: ["arrived_at_restaurant"],
  arrived_at_restaurant: ["picked_up"],
  picked_up: ["on_the_way"],
  on_the_way: ["arrived_at_customer"],
  arrived_at_customer: [], // Transition to 'delivered' ONLY via verifyDeliveryOtp!
  delivered: [],
};

function sha256(val: string): string {
  return crypto.createHash("sha256").update(val).digest("hex");
}

export class DeliveryService {
  constructor(
    private readonly repo: DeliveryRepository,
    private readonly geo: RiderGeoIndex,
    private readonly lock: DeliveryLock,
    private readonly publisher: DeliveryEventPublisher,
    private readonly realtime: RealtimeEmitter
  ) {}

  // ---------------- Vehicle KYC ----------------
  async registerVehicle(
    riderId: string,
    input: {
      companyName: string;
      model: string;
      year: string;
      registrationNumber: string;
      numberPlate: string;
    }
  ) {
    const existing = await this.repo.findVehicleByRiderId(riderId);
    if (existing) {
      throw new ConflictError("Vehicle already registered for this rider");
    }
    return this.repo.createVehicle({ riderId, ...input, approve: false });
  }

  async listPendingVehicles() {
    return this.repo.listPendingVehicles();
  }

  async approveVehicle(vehicleId: string, approve: boolean) {
    const updated = await this.repo.approveVehicle(vehicleId, approve);
    if (!updated) throw new NotFoundError("Vehicle not found");
    return updated;
  }

  // ---------------- Rider Shift & Live GPS ----------------
  async setRiderShift(riderId: string, online: boolean, location?: GeoPoint) {
    if (!online) {
      await this.geo.setRiderOffline(riderId);
      return { riderId, status: "offline" };
    }
    if (!location) {
      throw new ValidationError("lat and lon are required when going online");
    }
    await this.geo.setRiderOnline(riderId, location.lat, location.lon);
    return { riderId, status: "available", location };
  }

  async updateRiderLocation(riderId: string, location: GeoPoint) {
    const active = await this.repo.findActiveAssignmentByRider(riderId);
    if (!active) {
      // Idle online rider -> keep Redis GEO fresh for dispatch
      await this.geo.setRiderOnline(riderId, location.lat, location.lon);
      return { recorded: false, activeDeliveryId: null };
    }

    // Active delivery -> archive breadcrumb in MongoDB (90-day TTL) + emit live WS to customer!
    const breadcrumb = await this.repo.appendBreadcrumb({
      deliveryId: active.id,
      riderId,
      lat: location.lat,
      lon: location.lon,
      recordedAt: new Date(),
    });

    const distanceToCustomerKm = haversineKm(
      location.lat,
      location.lon,
      active.dropoffLocation.lat,
      active.dropoffLocation.lon
    );
    const etaMinutes = Math.max(2, Math.ceil((distanceToCustomerKm / 25) * 60));

    this.realtime.emitToOrder(active.orderId, "delivery:location_updated", {
      orderId: active.orderId,
      deliveryId: active.id,
      riderId,
      lat: location.lat,
      lon: location.lon,
      distanceToCustomerKm,
      etaMinutes,
      recordedAt: breadcrumb.recordedAt.toISOString(),
    });

    return { recorded: true, activeDeliveryId: active.id, etaMinutes, distanceToCustomerKm };
  }

  // ---------------- Dispatch (RabbitMQ order.ready_for_pickup) ----------------
  async dispatchForReadyOrder(input: {
    orderId: string;
    subOrderId: string;
    restaurantId: string;
    restaurantName: string;
    pickupLocation: GeoPoint;
    dropoffLocation: GeoPoint;
    isCod?: boolean;
    amountToCollectMinor?: number;
  }) {
    const nearby = await this.geo.findNearbyRiders(
      input.pickupLocation.lat,
      input.pickupLocation.lon,
      5,
      10
    );

    const candidateIds = nearby.map((r) => r.riderId);
    const distanceKm = haversineKm(
      input.pickupLocation.lat,
      input.pickupLocation.lon,
      input.dropoffLocation.lat,
      input.dropoffLocation.lon
    );
    const riderFeeMinor = Math.max(12000, Math.round(8000 + distanceKm * 2500));

    const assignment = await this.repo.createAssignment({
      orderId: input.orderId,
      subOrderId: input.subOrderId,
      restaurantId: input.restaurantId,
      restaurantName: input.restaurantName,
      pickupLocation: input.pickupLocation,
      dropoffLocation: input.dropoffLocation,
      broadcastedRiderIds: candidateIds,
      assignedRiderId: null,
      status: "broadcasted",
      deliveryOtpHash: null,
      deliveryOtpExpiresAt: null,
      isOtpVerified: false,
      amountToCollectMinor: input.isCod ? input.amountToCollectMinor ?? 0 : 0,
      codStatus: input.isCod ? "pending" : "already_paid",
      riderFeeMinor,
      acceptedAt: null,
      deliveredAt: null,
    });

    // Real-time WebSocket job broadcast to all nearby available riders
    for (const riderId of candidateIds) {
      this.realtime.emitToRider(riderId, "delivery:job_offer", {
        assignmentId: assignment.id,
        orderId: assignment.orderId,
        restaurantName: assignment.restaurantName,
        pickupLocation: assignment.pickupLocation,
        dropoffLocation: assignment.dropoffLocation,
        riderFeeMinor: assignment.riderFeeMinor,
        distanceKm,
      });
    }

    return { assignment, broadcastedCount: candidateIds.length };
  }

  /**
   * Atomic Claim under Redis Distributed Lock (`bb:lock:delivery:<assignmentId>`):
   * Eliminates ForkSquare v1's read-then-write race condition when multiple riders accept simultaneously.
   */
  async acceptAssignment(assignmentId: string, riderId: string) {
    return this.lock.withLock(`bb:lock:delivery:${assignmentId}`, 5000, async () => {
      const assignment = await this.repo.findAssignmentById(assignmentId);
      if (!assignment) throw new NotFoundError("Delivery assignment not found");

      if (assignment.status !== "broadcasted" || assignment.assignedRiderId) {
        throw new ConflictError("Delivery assignment has already been accepted by another rider");
      }

      const active = await this.repo.findActiveAssignmentByRider(riderId);
      if (active) {
        throw new ConflictError("You already have an active delivery assignment");
      }

      const updated = await this.repo.updateAssignment(assignmentId, {
        assignedRiderId: riderId,
        status: "accepted",
        acceptedAt: new Date(),
      });

      // Remove busy rider from Redis GEO available pool
      await this.geo.setRiderOffline(riderId);

      await this.publisher.publish(
        ROUTING_KEYS.DELIVERY_ASSIGNED,
        createEventEnvelope({
          eventType: ROUTING_KEYS.DELIVERY_ASSIGNED,
          producer: "delivery-service",
          data: { assignmentId, orderId: assignment.orderId, riderId },
        })
      );

      this.realtime.emitToOrder(assignment.orderId, "delivery:status_changed", {
        orderId: assignment.orderId,
        deliveryId: assignmentId,
        status: "accepted",
        riderId,
      });

      return updated!;
    });
  }

  async updateDeliveryStatus(assignmentId: string, riderId: string, nextStatus: DeliveryStatus) {
    const assignment = await this.repo.findAssignmentById(assignmentId);
    if (!assignment) throw new NotFoundError("Delivery assignment not found");
    if (assignment.assignedRiderId !== riderId) {
      throw new ForbiddenError("This delivery is not assigned to you");
    }

    const allowed = ALLOWED_TRANSITIONS[assignment.status] ?? [];
    if (!allowed.includes(nextStatus)) {
      throw new ValidationError(
        `Invalid delivery transition from '${assignment.status}' to '${nextStatus}'`
      );
    }

    const patch: Partial<typeof assignment> = { status: nextStatus };
    let devDeliveryOtp: string | undefined;

    // Generate 6-digit Delivery OTP upon pickup!
    if (nextStatus === "picked_up") {
      const otp = crypto.randomInt(100000, 999999).toString();
      patch.deliveryOtpHash = sha256(otp);
      patch.deliveryOtpExpiresAt = new Date(Date.now() + 30 * 60 * 1000);
      if (process.env.NODE_ENV !== "production") devDeliveryOtp = otp;

      this.realtime.emitToOrder(assignment.orderId, "delivery:otp_generated", {
        orderId: assignment.orderId,
        deliveryId: assignmentId,
        otp,
      });
    }

    const updated = await this.repo.updateAssignment(assignmentId, patch);

    this.realtime.emitToOrder(assignment.orderId, "delivery:status_changed", {
      orderId: assignment.orderId,
      deliveryId: assignmentId,
      status: nextStatus,
      riderId,
    });

    return { assignment: updated!, ...(devDeliveryOtp ? { devDeliveryOtp } : {}) };
  }

  /**
   * 6-Digit Delivery OTP Handshake:
   * Rider MUST submit customer's 6-digit OTP to complete delivery.
   */
  async verifyDeliveryOtp(assignmentId: string, riderId: string, otp: string) {
    const assignment = await this.repo.findAssignmentById(assignmentId);
    if (!assignment) throw new NotFoundError("Delivery assignment not found");
    if (assignment.assignedRiderId !== riderId) {
      throw new ForbiddenError("This delivery is not assigned to you");
    }
    if (!assignment.deliveryOtpHash || !assignment.deliveryOtpExpiresAt) {
      throw new ValidationError("Delivery OTP has not been generated yet (order must be picked up first)");
    }
    if (assignment.deliveryOtpExpiresAt.getTime() < Date.now()) {
      throw new ValidationError("Delivery OTP has expired");
    }
    if (sha256(otp.trim()) !== assignment.deliveryOtpHash) {
      throw new ValidationError("Invalid delivery OTP");
    }

    const updated = await this.repo.updateAssignment(assignmentId, {
      status: "delivered",
      isOtpVerified: true,
      codStatus: assignment.codStatus === "pending" ? "collected" : assignment.codStatus,
      deliveredAt: new Date(),
    });

    await this.publisher.publish(
      ROUTING_KEYS.DELIVERY_COMPLETED,
      createEventEnvelope({
        eventType: ROUTING_KEYS.DELIVERY_COMPLETED,
        producer: "delivery-service",
        data: {
          assignmentId,
          orderId: assignment.orderId,
          subOrderId: assignment.subOrderId,
          riderId,
        },
      })
    );

    this.realtime.emitToOrder(assignment.orderId, "delivery:status_changed", {
      orderId: assignment.orderId,
      deliveryId: assignmentId,
      status: "delivered",
      riderId,
    });

    return updated!;
  }

  // ---------------- Queries, Tracking, Dashboard, Chat & ETA ----------------
  async listAvailableAssignments(riderId: string) {
    return this.repo.listBroadcastedForRider(riderId);
  }

  async getRiderDashboard(riderId: string) {
    const [vehicle, activeDelivery, completed] = await Promise.all([
      this.repo.findVehicleByRiderId(riderId),
      this.repo.findActiveAssignmentByRider(riderId),
      this.repo.listCompletedByRider(riderId),
    ]);
    const totalEarningsMinor = completed.reduce((sum, d) => sum + d.riderFeeMinor, 0);
    return {
      vehicle,
      activeDelivery,
      completedCount: completed.length,
      totalEarningsMinor,
    };
  }

  async getOrderTracking(orderId: string) {
    const assignment = await this.repo.findAssignmentByOrderId(orderId);
    if (!assignment) throw new NotFoundError("No delivery found for this order");
    const breadcrumbs = await this.repo.listBreadcrumbs(assignment.id, 50);
    const latest = breadcrumbs[breadcrumbs.length - 1] ?? null;
    return {
      assignment: {
        id: assignment.id,
        orderId: assignment.orderId,
        status: assignment.status,
        assignedRiderId: assignment.assignedRiderId,
        pickupLocation: assignment.pickupLocation,
        dropoffLocation: assignment.dropoffLocation,
        isOtpVerified: assignment.isOtpVerified,
      },
      latestLocation: latest ? { lat: latest.lat, lon: latest.lon, recordedAt: latest.recordedAt } : null,
      breadcrumbs,
    };
  }

  async sendChatMessage(orderId: string, sender: { id: string; role: string }, message: string) {
    const saved = await this.repo.appendChatMessage({
      orderId,
      senderId: sender.id,
      senderRole: sender.role,
      message: message.trim(),
    });
    this.realtime.emitToOrder(orderId, "chat:message", saved);
    return saved;
  }

  async listChatMessages(orderId: string) {
    return this.repo.listChatMessages(orderId, 50);
  }

  async estimateEta(pickup: GeoPoint, dropoff: GeoPoint) {
    const distanceKm = haversineKm(pickup.lat, pickup.lon, dropoff.lat, dropoff.lon);
    const nearby = await this.geo.findNearbyRiders(pickup.lat, pickup.lon, 5, 20);
    const travelMins = Math.ceil((distanceKm / 25) * 60);
    const estimatedMinutes = Math.max(15, 10 + travelMins);
    const deliveryFeeMinor = Math.max(15000, Math.round(10000 + distanceKm * 3000));

    return {
      distanceKm,
      estimatedMinutes,
      deliveryFeeMinor,
      nearbyRidersCount: nearby.length,
    };
  }
}
