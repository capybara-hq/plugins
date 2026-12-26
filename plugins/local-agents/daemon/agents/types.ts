import type { LocalAgentKind } from "@capybara-hq/plugin-sdk";
import type { ChoiceOption, UsageReport } from "../protocol.js";

export type Executable = string;
interface Command {
  args: readonly string[];
}
export interface LoginProbe extends Command {
  exit: Readonly<Record<number, boolean>>;
  accept?: (stdout: string, stderr: string) => boolean;
}
export interface ModelSource extends Command {
  parse: (stdout: string) => ChoiceOption[];
}
export interface UsageSource extends Command {
  parse: (stdout: string, stderr: string) => UsageReport;
}
export interface OptionRules {
  session?: readonly { optionId: string; minVersion: string; maxVersion: string }[];
  /** When filtering leaves no options, explain mode changes and silently cancel other cases. */
  modeChangeNotice?: boolean;
  persistentPattern?: RegExp;
  dropped?: readonly string[];
  modeChangingPattern?: RegExp;
  questionSet?: (
    call: Record<string, unknown>,
    options: readonly Record<string, unknown>[],
  ) => boolean;
  modeChanging?: readonly string[];
  question?: (toolCall: Record<string, unknown>, option: Record<string, unknown>) => boolean;
}
export interface ErrorRules {
  subscription?: RegExp;
  auth?: RegExp;
  network?: RegExp;
  quota?: RegExp;
  policy?: RegExp;
  rateLimit?: RegExp;
}
/** Static daemon data. Permission modes and native arguments come exclusively from the SDK. */
export interface AcpDescriptor<K extends LocalAgentKind = LocalAgentKind> {
  kind: K;
  label: string;
  binary: string;
  minVersion: string;
  testedUpTo: string;
  version: (output: string) => string | undefined;
  preExecIdentity?: (file: Executable) => "ok" | "legacy" | "unknown";
  agentName?: RegExp;
  acpArgs: readonly string[];
  stripEnv: readonly string[];
  accountEnv?: readonly string[];
  env?: Readonly<Record<string, string>>;
  installSteps?: string;
  login: LoginProbe | null;
  loginSteps: string;
  models?: ModelSource;
  usage?: UsageSource;
  options: OptionRules;
  errors: ErrorRules;
  quirks: readonly string[];
}
