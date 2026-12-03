import type {
  ExtensionContext,
  InboxPost,
  StagedEffectOptions,
  SubjectConversation,
  UiActionResult,
  UiOrgActionArgs,
} from "@capybara-hq/plugin-sdk";
import { type CollabDb, collabDb } from "../../src/store/db.js";
import { dispatchAction } from "../../src/ui/actions.js";
import { recordEvent } from "../domain/setup.js";

/** A stand-in ctx for notices and run state: real database, recording kernel calls. */
export function noticeCtx(db: CollabDb, agents: Record<string, { id: string; name: string }[]>) {
  const posts: InboxPost[] = [];
  const openKeys = new Set<string>();
  const effectKeys: (string | undefined)[] = [];
  const controls: { beforePost?: (post: InboxPost) => void | Promise<void> } = {};
  const invalidations: { orgId?: string; contribution: string }[] = [];
  /** The subject conversations `bySubject` returns, by item id. */
  const conversations = new Map<string, SubjectConversation[]>();
  // The kernel returns an existing open item for the same recipient and dedupe key.
  async function recordPost(p: InboxPost, options: StagedEffectOptions) {
    if (!options.tx) throw new Error("Expected an inbox effect in the mutation transaction");
    await controls.beforePost?.(p);
    effectKeys.push(options.idempotencyKey);
    const key = `${p.orgId}/${p.accountId}/${p.dedupeKey}`;
    if (!p.dedupeKey || !openKeys.has(key)) posts.push(p);
    if (p.dedupeKey) openKeys.add(key);
    return { status: "staged" as const, idempotencyKey: options.idempotencyKey };
  }
  const ctx = {
    db,
    log: { info() {}, warn() {}, error() {} },
    inbox: {
      post: recordPost,
      async resolve() {},
    },
    agents: {
      usableBy: async ({ accountId }: { orgId: string; accountId: string }) =>
        (agents[accountId] ?? []).map((a) => ({ ...a, avatar: null })),
    },
    people: { get: async () => [], search: async () => [] },
    conversations: {
      bySubject: async ({ subject }: { orgId: string; subject: { kind: string; id: string } }) =>
        conversations.get(subject.id) ?? [],
    },
    ui: {
      async invalidate(t: { orgId?: string; contribution: string }) {
        invalidations.push(t);
      },
    },
    triggers: {
      emit: recordEvent,
      causeOf: async () => "handle",
    },
    queue: { define() {}, add: async () => {} },
  } as unknown as ExtensionContext;
  return {
    ctx,
    db: collabDb(db, ctx),
    posts,
    effectKeys,
    controls,
    recordPost,
    invalidations,
    conversations,
    /** Clicks an inbox action's UI action as `accountId`. */
    click(orgId: string, accountId: string, post: InboxPost, id: string): Promise<UiActionResult> {
      const action = post.actions?.find((a) => a.id === id);
      if (!action) throw new Error(`no action ${id}`);
      return dispatchAction({ ctx, db: collabDb(db, ctx) }, {
        scope: "org",
        orgId,
        accountId,
        role: "member",
        actionId: action.uiAction.actionId,
        payload: action.uiAction.payload,
      } as UiOrgActionArgs);
    },
  };
}
