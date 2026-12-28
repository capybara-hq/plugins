import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

export type Env = Record<string, string | undefined>;

/**
 * The environment an agent runs in: the login environment without Capybara's own variables (the
 * daemon's sockets and state directory are not the agent's business: a tool call that could reach
 * the event socket could forge what the conversation shows).
 */
export function agentEnv(env: Env): Env {
  const out: Env = {};
  for (const [k, v] of Object.entries(env)) if (!k.startsWith("CAPYBARA_")) out[k] = v;
  return out;
}

/** The first executable `name` on the environment's PATH (absolute entries only), or undefined. */
export function findExecutable(name: string, env: Env): string | undefined {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir === "" || !isAbsolute(dir)) continue;
    const file = join(dir, name);
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // not here
    }
  }
  return undefined;
}
