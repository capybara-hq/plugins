// Capybara sandbox egress proxy: one per device instance, on an internal network shared only with
// that instance's sandbox; its other leg joins the outbound network.
//
// Thin entry and public re-export facade; implementation modules live under `./proxy/`.
// Dependency-free, Node >= 22. Error text reaches the model (through curl / pip output): English.
import { fileURLToPath } from "node:url";
import { controlMain } from "./proxy/control.mjs";
import { main } from "./proxy/main.mjs";

export { addressClass, deniedList, inDenied, isForbiddenAddress } from "./proxy/address.mjs";
export { CLOSED_CIDRS, METADATA_CIDRS, PRIVATE_CIDRS } from "./proxy/cidrs.mjs";
export { controlRequest, createControlServer } from "./proxy/control.mjs";
export {
  createEncryptedDns,
  dnsAnswers,
  dnsQuery,
  FAKE_IP_DNS,
  FAKE_IP_REFUSAL,
  isFakeIp,
} from "./proxy/dns.mjs";
export { createEgressProxy } from "./proxy/http-proxy.mjs";
export { main } from "./proxy/main.mjs";
export { connectAny, resolveTarget } from "./proxy/resolve.mjs";
export {
  allowDigest,
  allowHostError,
  hostAllowed,
  isFence,
  MODES,
  normalizeHost,
  operationTag,
  parseAllowConfig,
  parsePrivateHost,
  parsePrivateHosts,
  privateAdmits,
  publicNameError,
  REFUSAL_REASONS,
} from "./proxy/rules.mjs";
export { createSocksProxy } from "./proxy/socks-proxy.mjs";
export { createEgressState } from "./proxy/state.mjs";

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv[2] === "control") void controlMain(process.argv.slice(3), process.env);
  else main();
}
