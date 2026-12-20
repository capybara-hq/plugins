# 检查方舟推理接入点发现

选择地域并填写推理 API 密钥，即可通过 `/models` 列出模型。

如需发现 `ep-` 推理接入点，请填写仅具有方舟只读权限（例如 `ArkReadOnlyAccess`）的 IAM 子用户的
Access Key ID 和 Secret Access Key。两种执行模式都由内核为 `ListEndpoints` 请求签名。
检查只查询第一页。

- `management_credentials_invalid` — 请更换管理密钥，填写同一 IAM 子用户的一对有效 Access Key ID 和 Secret Access Key。无需更改推理 API 密钥。
- `management_access_denied` — 请为 IAM 子用户授予所选地域的方舟只读权限，例如使用 `ArkReadOnlyAccess` 策略。

修改后请重新运行检查。

::check ark-endpoints 检查 ListEndpoints 访问权限
