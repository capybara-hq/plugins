export const KEY_PROP = {
  type: "string",
  description: 'The item key, e.g. "CAP-12" (from item_search or item_get).',
} as const;

export const VERSION_PROP = {
  type: "integer",
  minimum: 1,
  description:
    "The item version you last read (item_get, item_search or the previous write return it). A stale version is refused so you never overwrite someone's change.",
} as const;

export const RESPONSIBLE_PROP = {
  type: "string",
  description:
    'Who is responsible: "me" (your person), an account id, or the exact name of a project member (project_list lists them). Assigning someone other than your person asks your person to confirm first.',
} as const;

export const AGENT_PROP = {
  type: ["string", "null"],
  description:
    "The agent that works on the item for the responsible person: an agent id they may use, or null for no agent. Left out: the person's default agent in the project, if any.",
} as const;
