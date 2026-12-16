import path from "path";

const PROTO_DIR = path.resolve(__dirname, "..", "protos");

export const PROTO_PATHS = {
  AUTH: path.join(PROTO_DIR, "auth.proto"),
  CATALOG: path.join(PROTO_DIR, "catalog.proto"),
  DELIVERY: path.join(PROTO_DIR, "delivery.proto"),
} as const;
