import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { PROTO_PATHS } from "@bhookbox/proto";
import { createLogger } from "@bhookbox/shared-utils";
import type { AuthService } from "../services/authService";

const logger = createLogger("auth-grpc");

export function createAuthGrpcServer(authService: AuthService): grpc.Server {
  const packageDef = protoLoader.loadSync(PROTO_PATHS.AUTH, {
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
  });

  const proto = grpc.loadPackageDefinition(packageDef) as any;
  const server = new grpc.Server();

  server.addService(proto.bhookbox.auth.v1.AuthService.service, {
    VerifyToken: async (
      call: grpc.ServerUnaryCall<{ access_token: string }, any>,
      callback: grpc.sendUnaryData<any>
    ) => {
      try {
        const result = await authService.verifyAccessToken(call.request.access_token);
        if (!result.valid || !result.payload) {
          return callback(null, {
            valid: false,
            user_id: "",
            email: "",
            role: "",
            session_id: "",
            reason: result.reason ?? "INVALID",
          });
        }
        return callback(null, {
          valid: true,
          user_id: result.payload.sub,
          email: result.payload.email,
          role: result.payload.role,
          session_id: result.payload.sid,
          reason: "",
        });
      } catch (err) {
        logger.error("gRPC VerifyToken error", { error: String(err) });
        return callback({ code: grpc.status.INTERNAL, message: "Internal error" });
      }
    },

    GetUserById: async (
      call: grpc.ServerUnaryCall<{ user_id: string }, any>,
      callback: grpc.sendUnaryData<any>
    ) => {
      try {
        const user = await authService.getUserById(call.request.user_id);
        return callback(null, {
          id: user.id,
          full_name: user.fullName,
          email: user.email,
          role: user.role,
          phone: user.phone ?? "",
          is_verified: user.isVerified,
        });
      } catch {
        return callback({ code: grpc.status.NOT_FOUND, message: "User not found" });
      }
    },
  });

  return server;
}

export function startAuthGrpcServer(server: grpc.Server, port: number | string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.bindAsync(`0.0.0.0:${port}`, grpc.ServerCredentials.createInsecure(), (err, boundPort) => {
      if (err) return reject(err);
      logger.info("Auth gRPC server listening", { port: boundPort });
      return resolve(boundPort);
    });
  });
}
