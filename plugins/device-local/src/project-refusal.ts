import { ProjectPathRefusedError } from "@capybara-hq/plugin-sdk";
import type { DeviceProjectRefusal } from "@capybara-hq/plugin-sdk/device-protocol";

/**
 * The fixed text a person sees for each refusal code of a `project_refused` outcome. The machine
 * is not trusted: its message text never reaches the person, only the code picks the text.
 */
export const PROJECT_REFUSAL_TEXT: Readonly<
  Record<DeviceProjectRefusal, { en: string; zh: string }>
> = Object.freeze({
  "other-connection": Object.freeze({
    en: "This directory belongs to another connection on this computer.",
    zh: "这个目录属于这台电脑上的另一个连接。",
  }),
  denied: Object.freeze({
    en: "This directory holds secrets or the device program's own state.",
    zh: "这个目录存放密钥或设备程序自身的状态。",
  }),
});

/** The provider's refusal of a project directory for a machine's refusal code. */
export function projectRefusalError(refusal: DeviceProjectRefusal): ProjectPathRefusedError {
  const text = PROJECT_REFUSAL_TEXT[refusal];
  return new ProjectPathRefusedError({ en: text.en, zh: text.zh });
}
