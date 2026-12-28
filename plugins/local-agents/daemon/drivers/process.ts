// Session CLIs run in private process groups. Probes stay in the daemon group.
// Track descendants too, including those that later leave the group.

export { agentEnv, type Env, findExecutable } from "./process/env.js";
export {
  isoTime,
  olderThan,
  parseVersion,
  percent,
  summarize,
  withTimeout,
} from "./process/format.js";
export { MissingLaunchHelper, selectGroupHelper } from "./process/gate.js";
export { JsonRpcPeer, ProcessExited, RpcError } from "./process/json-rpc.js";
export { reapRecorded } from "./process/reap.js";
export { type RunResult, runCommand, spawnAgent, spawned } from "./process/spawn.js";
export { lastLine, readLines, tail } from "./process/streams.js";
export { type AgentGroup, pidAlive, treePids } from "./process/table.js";
export {
  killAllAgents,
  killTree,
  processRecordForTests,
  recordProcess,
  TRACK_EVERY_MS,
} from "./process/tracking.js";
