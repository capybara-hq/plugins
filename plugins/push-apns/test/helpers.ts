import { generateKeyPairSync, type KeyObject } from "node:crypto";
import type { ApnsDeployment } from "../src/config.js";

/** A fresh EC P-256 key pair: the private key as a `.p8` PEM (PKCS#8), the public key object. */
export function testSigningKey(): { pem: string; publicKey: KeyObject } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return { pem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(), publicKey };
}

export const KEY_ID = "ABC123DEFG";
export const TEAM_ID = "TEAM123456";

export function testConfig(pem: string, over: Partial<ApnsDeployment> = {}): ApnsDeployment {
  return {
    key: pem,
    keyId: KEY_ID,
    teamId: TEAM_ID,
    bundles: [{ bundleId: "com.example.app", environment: "sandbox" }],
    ...over,
  };
}
