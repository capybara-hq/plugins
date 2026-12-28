// Median file durations of at least two seconds on main (milliseconds). See tools/ci/README.md.
const durations: Record<string, number> = {
  "plugins/bailian/test/image.test.ts": 3400,
  "plugins/browser/test/daemon/auth-fetch.test.ts": 7499,
  "plugins/browser/test/daemon/auth.test.ts": 6900,
  "plugins/browser/test/daemon/bundle.test.ts": 2264,
  "plugins/browser/test/daemon/conversation-deleted.test.ts": 6929,
  "plugins/browser/test/daemon/crash.test.ts": 4768,
  "plugins/browser/test/daemon/cursor.test.ts": 10884,
  "plugins/browser/test/daemon/devtools.test.ts": 19721,
  "plugins/browser/test/daemon/dialogs.test.ts": 9736,
  "plugins/browser/test/daemon/frames.test.ts": 3091,
  "plugins/browser/test/daemon/input.test.ts": 21887,
  "plugins/browser/test/daemon/launch.test.ts": 7704,
  "plugins/browser/test/daemon/loopback.test.ts": 20999,
  "plugins/browser/test/daemon/ownership.test.ts": 21566,
  "plugins/browser/test/daemon/permissions.test.ts": 6910,
  "plugins/browser/test/daemon/private-network.test.ts": 15094,
  "plugins/browser/test/daemon/profile.test.ts": 4310,
  "plugins/browser/test/daemon/redirect.test.ts": 12201,
  "plugins/browser/test/daemon/tools.test.ts": 3485,
  "plugins/browser/test/daemon/unreachable.test.ts": 7826,
  "plugins/browser/test/daemon/viewer-tree.test.ts": 15750,
  "plugins/browser/test/daemon/viewer.test.ts": 8975,
  "plugins/browser/test/daemon/viewport.test.ts": 3359,
  "plugins/browser/test/daemon/watches.test.ts": 11193,
  "plugins/browser/test/daemon/workspace.test.ts": 5722,
  "plugins/browser/test/panel/panel.test.ts": 10808,
  "plugins/collab/test/domain/decisions.test.ts": 7315,
  "plugins/collab/test/domain/items.test.ts": 4304,
  "plugins/collab/test/domain/projects.test.ts": 3645,
  "plugins/collab/test/domain/watchers.test.ts": 3572,
  "plugins/collab/test/domain/workflow.test.ts": 5350,
  "plugins/collab/test/emit.dual.test.ts": 27633,
  "plugins/collab/test/events/effects.test.ts": 4326,
  "plugins/collab/test/events/source.test.ts": 3256,
  "plugins/collab/test/kernel.http.test.ts": 17470,
  "plugins/collab/test/migration.test.ts": 17536,
  "plugins/collab/test/notices/lifecycle.test.ts": 4357,
  "plugins/collab/test/notices/notify.test.ts": 4988,
  "plugins/collab/test/pack.test.ts": 9900,
  "plugins/collab/test/page/addressing.test.ts": 4361,
  "plugins/collab/test/page/archive.test.ts": 3473,
  "plugins/collab/test/page/facts.test.ts": 5159,
  "plugins/collab/test/page/limits.test.ts": 5730,
  "plugins/collab/test/page/notices.test.ts": 4969,
  "plugins/collab/test/page/page.test.ts": 5288,
  "plugins/collab/test/tools/tools.test.ts": 11553,
  "plugins/connector-mcp/test/claude-template.test.ts": 19734,
  "plugins/connector-mcp/test/kernel/mcp-e2e.test.ts": 19175,
  "plugins/connector-openapi/test/kernel/openapi-e2e.test.ts": 17481,
  "plugins/deepseek/test/kernel.http.test.ts": 6323,
  "plugins/device-docker/test/agent-contract.test.ts": 332679,
  "plugins/device-docker/test/sandbox-proxy-acl.test.ts": 5056,
  "plugins/device-local/test/kernel.test.ts": 5241,
  "plugins/device-local/test/rls-upgrade.test.ts": 2048,
  "plugins/example-board/test/board-events.dual.test.ts": 17833,
  "plugins/example-board/test/board.http.test.ts": 8254,
  "plugins/example-counter/test/counter.test.ts": 111647,
  "plugins/file-preview/test/build.test.ts": 22175,
  "plugins/file-preview/test/code.test.ts": 7762,
  "plugins/file-preview/test/docx.test.ts": 3253,
  "plugins/file-preview/test/kernel.http.test.ts": 5917,
  "plugins/file-preview/test/sheet-worker-env.test.ts": 2524,
  "plugins/file-preview/test/sheet.test.ts": 11377,
  "plugins/file-preview/test/verify-archive.test.ts": 2037,
  "plugins/google/test/isolation.test.ts": 6104,
  "plugins/google/test/kernel/connect.test.ts": 14911,
  "plugins/google/test/kernel/login.test.ts": 4720,
  "plugins/jina/test/kernel.http.test.ts": 7339,
  "plugins/lark/test/channel.test.ts": 9635,
  "plugins/lark/test/directory.test.ts": 3527,
  "plugins/lark/test/kernel/lark-gateway.dual.test.ts": 27094,
  "plugins/lark/test/kernel/lark-identity.dual.test.ts": 18647,
  "plugins/lark/test/kernel/lark.dual.test.ts": 24184,
  "plugins/lark/test/kernel/m4-segment2-lark.dual.test.ts": 38295,
  "plugins/local-agents/test/daemon/drivers/acp.test.ts": 86150,
  "plugins/local-agents/test/daemon/drivers/agy.test.ts": 4379,
  "plugins/local-agents/test/daemon/drivers/claude.test.ts": 4454,
  "plugins/local-agents/test/daemon/drivers/codex.test.ts": 7878,
  "plugins/local-agents/test/daemon/drivers/detect.test.ts": 9806,
  "plugins/local-agents/test/daemon/drivers/kimi.test.ts": 8130,
  "plugins/local-agents/test/daemon/drivers/launch-modes.test.ts": 3312,
  "plugins/local-agents/test/daemon/drivers/modes.test.ts": 7356,
  "plugins/local-agents/test/daemon/drivers/qwen.test.ts": 6191,
  "plugins/local-agents/test/daemon/placement.test.ts": 5619,
  "plugins/local-agents/test/daemon/tree-lifecycle.test.ts": 4592,
  "plugins/local-agents/test/kernel.test.ts": 6025,
  "plugins/memory/test/context.test.ts": 5285,
  "plugins/memory/test/kernel.http.test.ts": 8583,
  "plugins/memory/test/migration.test.ts": 17136,
  "plugins/memory/test/page.test.ts": 5334,
  "plugins/memory/test/search.test.ts": 21232,
  "plugins/memory/test/store.test.ts": 5904,
  "plugins/memory/test/tools.test.ts": 4211,
  "plugins/push-apns/test/kernel.http.test.ts": 4106,
  "plugins/push-fcm/test/kernel.http.test.ts": 6078,
  "plugins/push-jpush/test/isolation.test.ts": 4741,
  "plugins/push-jpush/test/kernel.http.test.ts": 5074,
  "plugins/slack/test/channel.test.ts": 3138,
  "plugins/slack/test/directory.test.ts": 2848,
  "plugins/slack/test/kernel/m4-segment2-slack.dual.test.ts": 40157,
  "plugins/slack/test/kernel/m7-segment1.dual.test.ts": 31436,
  "plugins/slack/test/kernel/slack-identity.dual.test.ts": 16875,
  "plugins/slack/test/kernel/slack-webhook.dual.test.ts": 22495,
  "plugins/slack/test/kernel/slack.dual.test.ts": 26753,
  "plugins/slack/test/sender-profile.test.ts": 2279,
  "plugins/telegram/test/kernel/telegram-takeover.dual.test.ts": 34571,
  "plugins/telegram/test/kernel/telegram-webhook.dual.test.ts": 12917,
  "plugins/telegram/test/kernel/telegram.dual.test.ts": 20879,
  "plugins/telegram/test/poll.test.ts": 2603,
  "plugins/theme-cyberpunk/test/pack.test.ts": 7521,
  "plugins/todo/test/kernel.http.test.ts": 8521,
  "plugins/todo/test/todo.test.ts": 16913,
  "tools/worktree/test/branch-safety.test.ts": 2729,
};

interface FileSpec {
  project: string;
  path: string;
}

// The Node project runs many files concurrently. Its observed wall time is about half
// their summed durations. Docker's single dominant file and isolated serial tests
// each cost their full duration. Use fixed estimates so every runner agrees.
function weight(file: FileSpec) {
  return (durations[file.path] ?? 500) * (file.project === "node" ? 1 : 2);
}

/** Assign longest files first, breaking equal loads by shard index. Preserve each spec. */
export function balance<T extends FileSpec>(files: T[], count: number): T[][] {
  const shards = Array.from({ length: count }, () => ({ files: [] as T[], load: 0 }));
  const ordered = [...files].sort(
    (a, b) => weight(b) - weight(a) || compare(a.project, b.project) || compare(a.path, b.path),
  );
  for (const file of ordered) {
    const target = shards.reduce((best, next) => (next.load < best.load ? next : best));
    target.files.push(file);
    target.load += weight(file);
  }
  return shards.map((shard) => shard.files);
}

function compare(a: string, b: string) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
