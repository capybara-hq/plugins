import { platformOnly, secret, ui } from "@capybara-hq/plugin-sdk";
import { z } from "zod";

/** JPush's REST host (https://docs.jiguang.cn/jpush/server/push/server_overview). */
export const JPUSH_API = "https://api.jpush.cn";

const label = (en: string, zh: string) => ({ label: { en, zh } });
/** An Android application id (package name). */
const ANDROID_APPLICATION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** The notify levels OPPO accepts for `oppo.notifyLevel`. */
// capybara:allow-module-state read-only constant, never mutated
const OPPO_NOTIFY_LEVELS: readonly number[] = Object.freeze([1, 2, 16]);
const optionalText = (max: number) => z.string().trim().min(1).max(max).optional();

/**
 * The platform deployment config, as JPush names things. `appKey` and `masterSecret` come from the
 * JPush console (app settings); `applicationIds` lists the Android application ids of the app
 * builds that integrate this JPush app (`apps()` returns them).
 *
 * The vendor objects are optional and only carry what the deployer obtained from each vendor for
 * the service (non-marketing) classification of notifications (README, "Vendor channels"):
 * Xiaomi's private-message channel and template, OPPO's channel / category / notify level, vivo's
 * category and template, Huawei's category (needs Huawei's self-classification entitlement).
 * Templates must declare the variables `title` and `body`.
 */
export const JPushDeployment = platformOnly(
  z.object({
    appKey: ui(z.string().trim().min(1).max(64), label("AppKey", "AppKey")).meta({
      purpose: {
        zh: "告诉极光要验证凭据并发送推送的应用。",
        en: "Identifies the app to JPush when checking credentials and sending notifications.",
      },
    }),
    masterSecret: ui(
      secret(z.string().trim().min(1).max(256)),
      label("Master Secret", "Master Secret"),
    ).meta({
      purpose: {
        zh: "与 AppKey 一起向极光验证平台的推送请求。",
        en: "Authenticates the platform's push requests to JPush together with the AppKey.",
      },
    }),
    applicationIds: ui(
      z
        .array(
          z
            .string()
            .min(1)
            .max(255)
            // A refinement, not `.regex`: the isolated runtime's config subset has no `pattern`.
            .refine((id) => ANDROID_APPLICATION_ID.test(id), "must be an Android application id"),
        )
        .min(1),
      label("Android application ids", "Android 应用 ID（包名）"),
    ).meta({
      purpose: {
        zh: "限定该极光应用密钥可为哪些 Android 应用发送平台通知。",
        en: "Lists the Android apps that may receive platform notifications through this JPush app key.",
      },
    }),
    xiaomi: ui(
      z
        .object({
          channelId: ui(optionalText(64), label("Channel id", "通道 ID")).meta({
            purpose: {
              zh: "指定小米设备接收平台通知的消息通道。",
              en: "Selects the notification channel on Xiaomi devices.",
            },
          }),
          templateId: ui(optionalText(128), label("Template id", "模板 ID")).meta({
            purpose: {
              zh: "为小米设备的推送选用已配置的通知模板。",
              en: "Selects a configured notification template for Xiaomi devices.",
            },
          }),
        })
        .optional(),
      label("Xiaomi", "小米"),
    ),
    oppo: ui(
      z
        .object({
          channelId: ui(optionalText(64), label("Channel id", "通道 ID")).meta({
            purpose: {
              zh: "指定 OPPO 设备接收平台通知的消息通道。",
              en: "Selects the notification channel on OPPO devices.",
            },
          }),
          category: ui(optionalText(64), label("Category", "消息分类")).meta({
            purpose: {
              zh: "向 OPPO 指明平台通知所属的消息分类。",
              en: "Tells OPPO which message category applies to platform notifications.",
            },
          }),
          notifyLevel: ui(
            // An integer range plus a refinement, not a union of literals: the isolated runtime's
            // config subset has no `anyOf` / `const` and no numeric `enum`.
            z
              .number()
              .int()
              .min(1)
              .max(16)
              .refine((level) => OPPO_NOTIFY_LEVELS.includes(level), "must be 1, 2 or 16")
              .optional(),
            label("Notify level", "提醒等级"),
          ).meta({
            purpose: {
              zh: "指定 OPPO 设备按何种提醒等级展示平台通知。",
              en: "Selects the alert level OPPO devices use when presenting platform notifications.",
            },
          }),
        })
        .refine((o) => o.notifyLevel === undefined || o.category !== undefined, {
          message: "oppo.notifyLevel needs oppo.category",
        })
        .optional(),
      label("OPPO", "OPPO"),
    ),
    vivo: ui(
      z
        .object({
          category: ui(optionalText(64), label("Category", "消息分类")).meta({
            purpose: {
              zh: "向 vivo 指明平台通知所属的消息分类。",
              en: "Tells vivo which message category applies to platform notifications.",
            },
          }),
          templateId: ui(optionalText(128), label("Template id", "模板 ID")).meta({
            purpose: {
              zh: "为 vivo 设备的推送选用已配置的通知模板。",
              en: "Selects a configured notification template for vivo devices.",
            },
          }),
        })
        .optional(),
      label("vivo", "vivo"),
    ),
    huawei: ui(
      z
        .object({
          category: ui(optionalText(64), label("Category", "消息分类")).meta({
            purpose: {
              zh: "向华为指明平台通知所属的消息分类。",
              en: "Tells Huawei which message category applies to platform notifications.",
            },
          }),
        })
        .optional(),
      label("Huawei", "华为"),
    ),
  }),
);
export type JPushDeploymentConfig = z.infer<typeof JPushDeployment>;
