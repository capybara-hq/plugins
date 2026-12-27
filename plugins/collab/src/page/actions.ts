import { registerAction } from "../ui/actions.js";
import { decisionAnswer, gateConfirm } from "./actions/decisions.js";
import {
  itemAssign,
  itemComment,
  itemCreate,
  itemMove,
  itemUpdate,
  itemWatch,
} from "./actions/items.js";
import { memberAdd, memberFunction, memberRemove, projectCreate } from "./actions/projects.js";
import { settingsSave } from "./actions/settings.js";

registerAction("project.create", projectCreate);
registerAction("item.create", itemCreate);
registerAction("item.update", itemUpdate);
registerAction("item.move", itemMove);
registerAction("item.assign", itemAssign);
registerAction("item.comment", itemComment);
registerAction("item.watch", itemWatch);
registerAction("gate.confirm", gateConfirm);
registerAction("decision.answer", decisionAnswer);
registerAction("settings.save", settingsSave);
registerAction("member.add", memberAdd);
registerAction("member.remove", memberRemove);
registerAction("member.function", memberFunction);
