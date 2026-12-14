import { readFileSync } from "node:fs";

const { version } = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
) as {
  version: string;
};

// Pin the reviewed login-app key independently of the manifest under test.
// Only use this grant with fake credentials and a disposable database.
export function loginAppGrant(entry: string) {
  return {
    entry,
    plugin: "lark",
    version,
    expectedKeys: [
      "permissions.net.credential-exchange:body-field:directory:login-app:bearer:b5946870db9600a9db384bcb8032ed5db82435c665e7d09d92b9363bad10a1cf",
    ],
  };
}
