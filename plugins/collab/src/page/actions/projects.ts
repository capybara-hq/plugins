import type { UiActionResult, UiOrgActionArgs } from "@capybara-hq/plugin-sdk";
import { requireRole } from "../../domain/access.js";
import { addMember, createProject, removeMember, setFunction } from "../../domain/projects.js";
import type { ProjectRole } from "../../store/types.js";
import { type ActionDeps, ActionPayloadError, payloadFields } from "../../ui/actions.js";
import {
  agentUsable,
  ID_MAX,
  nullableString,
  objectOf,
  optString,
  PROJECT_QUERIES,
  REFUSALS,
  ROLES,
  refusing,
  refusingProject,
  reqString,
  text,
  writing,
} from "./shared.js";

/** `project.create`: the clicking person owns the new project. */
export async function projectCreate(
  deps: ActionDeps,
  args: UiOrgActionArgs,
): Promise<UiActionResult> {
  const p = objectOf(args.payload);
  const key = reqString(p, "key", 10);
  const name = reqString(p, "name", 200);
  const description = optString(p, "description", 10_000);
  if (args.role === "guest") return { toast: REFUSALS.forbidden };
  return refusing(
    async () => {
      // Success answers only `invalidate` (a toast means refusal); the client knows the key.
      await createProject(
        deps.db,
        args.orgId,
        { accountId: args.accountId },
        { key, name, ...(description !== undefined ? { description } : {}) },
      );
      return { invalidate: ["projects.list"] };
    },
    {
      invalid_input: text(
        "项目标识须为 2–10 位大写字母或数字、以字母开头且未被使用，名称不能为空。",
        "The key must be 2–10 upper-case letters or digits, start with a letter and be unused; the name must not be empty.",
      ),
    },
  );
}

/** `member.add` (project owners): an active org member joins the project, or changes role. */
export async function memberAdd(deps: ActionDeps, args: UiOrgActionArgs): Promise<UiActionResult> {
  const p = objectOf(args.payload);
  const { projectId, accountId } = payloadFields(p, { projectId: "uuid", accountId: "id" });
  const role = p.role;
  if (typeof role !== "string" || !ROLES.includes(role as ProjectRole)) {
    throw new ActionPayloadError("role must be owner, member or guest");
  }
  const functionLabel = nullableString(p, "functionLabel", 50);
  return refusingProject(async () => {
    await requireRole(deps.db, args.orgId, args.accountId, projectId, "owner");
    const [person] = await deps.ctx.people.get({ orgId: args.orgId, accountIds: [accountId] });
    // Without the reviewed active field the kernel omits `active`; only an explicit false refuses.
    if (!person || person.active === false) {
      return {
        toast: text(
          "只能添加组织中的在职成员。",
          "Only active members of the organization can be added.",
        ),
      };
    }
    await writing(deps, args.orgId, (hooks) =>
      addMember(
        deps.db,
        args.orgId,
        { accountId: args.accountId },
        projectId,
        accountId,
        { role: role as ProjectRole, ...(functionLabel !== undefined ? { functionLabel } : {}) },
        hooks,
      ),
    );
    return { invalidate: [...PROJECT_QUERIES] };
  });
}

/** `member.remove` (project owners): their open items go back to the project owner. */
export async function memberRemove(
  deps: ActionDeps,
  args: UiOrgActionArgs,
): Promise<UiActionResult> {
  const { projectId, accountId } = payloadFields(args.payload, {
    projectId: "uuid",
    accountId: "id",
  });
  return refusingProject(async () => {
    await writing(deps, args.orgId, (hooks) =>
      removeMember(deps.db, args.orgId, { accountId: args.accountId }, projectId, accountId, hooks),
    );
    return { invalidate: [...PROJECT_QUERIES] };
  });
}

/**
 * `member.function`: the function label (project owners) and the default agent (owners, or the
 * member for themselves), which must be one the member may use.
 */
export async function memberFunction(
  deps: ActionDeps,
  args: UiOrgActionArgs,
): Promise<UiActionResult> {
  const p = objectOf(args.payload);
  const { projectId, accountId } = payloadFields(p, { projectId: "uuid", accountId: "id" });
  const functionLabel = nullableString(p, "functionLabel", 50);
  const defaultAgentId = nullableString(p, "defaultAgentId", ID_MAX);
  return refusingProject(
    async () => {
      const self = accountId === args.accountId;
      const need = functionLabel !== undefined || !self ? "owner" : "write";
      await requireRole(deps.db, args.orgId, args.accountId, projectId, need);
      if (defaultAgentId && !(await agentUsable(deps, args.orgId, accountId, defaultAgentId))) {
        return {
          toast: text(
            "这位成员不能使用这个智能体，请选择他可用的智能体。",
            "This member cannot use that agent. Pick one of the agents they may use.",
          ),
        };
      }
      await writing(deps, args.orgId, (hooks) =>
        setFunction(
          deps.db,
          args.orgId,
          { accountId: args.accountId },
          projectId,
          accountId,
          {
            ...(functionLabel !== undefined ? { functionLabel } : {}),
            ...(defaultAgentId !== undefined ? { defaultAgentId } : {}),
          },
          hooks,
        ),
      );
      return { invalidate: [...PROJECT_QUERIES] };
    },
    {
      invalid_input: text("请修改职能或默认智能体。", "Change the function or the default agent."),
    },
  );
}
