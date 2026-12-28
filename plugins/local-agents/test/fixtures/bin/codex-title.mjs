#!/usr/bin/env node
// Synthetic Codex 0.180.0-alpha.5.1 app-server. The initial snapshot is notLoaded,
// the user echo is separate and the terminal summary contains only assistant items.
import { knownSessions, readJsonLines, rememberSession, send } from "./common.mjs";

if (process.argv[2] === "--version") {
  process.stdout.write("codex-cli 0.180.0-alpha.5.1\n");
  process.exit(0);
}
if (process.argv[2] !== "app-server") process.exit(2);

let sequence = 0;
let pending;
let resumed = false;

function start(id, { threadId, input }) {
  const scenario = input[0].text;
  const turnId = `turn_${++sequence}`;
  const binding = { threadId, turnId };
  const turn = {
    id: turnId,
    rootTurnId: turnId,
    items: [],
    itemsView: "notLoaded",
    status: "inProgress",
    error: null,
  };
  send({ id, result: { turn } });
  send({ method: "turn/started", params: { threadId, turn } });
  const user = {
    type: "userMessage",
    id: "user",
    content: scenario === "wrong echo" ? [{ ...input[0], text: `${scenario} ` }] : input,
  };
  const emit = (method, item, scope = binding) => send({ method, params: { ...scope, item } });
  emit("item/started", user);
  emit("item/completed", user);

  const split = scenario === "split" || scenario === "collision";
  const first = {
    type: "agentMessage",
    id: `msg_${sequence}`,
    text: split ? "x".repeat(65535) + "🐾".repeat(16385) : `OK_${sequence}`,
  };
  if (resumed) first.text = "RESUMED";
  const stream = scenario === "stream" || scenario === "partial";
  emit("item/started", stream ? { ...first, text: "" } : first);
  if (stream) {
    for (const delta of scenario === "partial" ? ["OK_"] : ["OK_", "1"]) {
      send({ method: "item/agentMessage/delta", params: { ...binding, itemId: first.id, delta } });
    }
  }
  emit("item/completed", first, scenario === "foreign" ? { ...binding, turnId: "other" } : binding);
  if (scenario === "duplicate") emit("item/completed", first);
  const items = [first];
  if (split || scenario === "reordered") {
    const later = {
      type: "agentMessage",
      id: scenario === "collision" ? "msg_1-1" : "later",
      text: "LATER",
    };
    emit("item/started", later);
    emit("item/completed", later);
    items.push(later);
  }
  if (scenario === "reordered") items.reverse();
  const summary = {
    ...turn,
    status: scenario === "interrupted" ? "interrupted" : "completed",
    itemsView: "summary",
    items: scenario === "malformed" ? null : items,
  };
  const completion = { method: "turn/completed", params: { threadId, turn: summary } };
  if (scenario === "stale") {
    const stale = { ...summary, id: "old", rootTurnId: "old" };
    send({ method: "turn/completed", params: { threadId, turn: stale } });
  }
  // Wait for the actual steer RPC. No second echo that would independently invalidate proof.
  if (scenario === "steer") pending = completion;
  else send(completion);
}

readJsonLines(({ id, method, params }) => {
  const reply = (result) => send({ id, result });
  switch (method) {
    case "initialize":
      return reply({ userAgent: "fake" });
    case "initialized":
      return;
    case "account/read":
      return reply({ account: { type: "chatgpt" } });
    case "model/list":
      return reply({ data: [] });
    case "thread/start":
      rememberSession("thread");
      return reply({ thread: { id: "thread", cwd: params.cwd }, cwd: params.cwd });
    case "thread/resume":
      if (!knownSessions().includes(params.threadId)) throw Error("Unknown thread");
      resumed = true;
      return reply({ thread: { id: params.threadId, cwd: params.cwd }, cwd: params.cwd });
    case "turn/start":
      return start(id, params);
    case "turn/steer":
      send(pending);
      return reply({ turnId: params.expectedTurnId });
    default:
      return send({ id, error: { code: -32601, message: "Unknown method" } });
  }
});
