import { generateKeyPairSync } from "node:crypto";

/** A PEM private key for service account fixtures (no request is ever made with it). */
export function otherPrivateKey(): string {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}

/** A service account key file as Firebase hands it out, with a fresh private key. */
export function serviceAccountJson(projectId = "acme-push"): string {
  return JSON.stringify({
    type: "service_account",
    project_id: projectId,
    private_key: otherPrivateKey(),
    client_email: `push@${projectId}.iam.gserviceaccount.com`,
  });
}
