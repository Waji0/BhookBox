import crypto from "crypto";

export interface KeyPairBundle {
  kid: string;
  privateKeyPem: string;
  publicKeyPem: string;
  jwks: {
    keys: Array<Record<string, unknown>>;
  };
}

/**
 * Loads RS256 keypair from env (JWT_PRIVATE_KEY / JWT_PUBLIC_KEY) or generates
 * a fresh 2048-bit RSA keypair for local development & tests.
 * Also exports standard JWKS JSON so the API Gateway can verify JWTs offline.
 */
export function createKeyPairBundle(): KeyPairBundle {
  let privateKeyPem = process.env.JWT_PRIVATE_KEY?.replace(/\\n/g, "\n");
  let publicKeyPem = process.env.JWT_PUBLIC_KEY?.replace(/\\n/g, "\n");

  if (!privateKeyPem || !publicKeyPem) {
    const generated = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    privateKeyPem = generated.privateKey;
    publicKeyPem = generated.publicKey;
  }

  const publicKeyObj = crypto.createPublicKey(publicKeyPem);
  const jwk = publicKeyObj.export({ format: "jwk" }) as Record<string, unknown>;
  const kid = crypto
    .createHash("sha256")
    .update(publicKeyPem)
    .digest("base64url")
    .slice(0, 16);

  return {
    kid,
    privateKeyPem,
    publicKeyPem,
    jwks: {
      keys: [
        {
          ...jwk,
          kid,
          alg: "RS256",
          use: "sig",
        },
      ],
    },
  };
}
