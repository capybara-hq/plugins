import type { ElementHandle, Locator } from "playwright-core";
import type { ToolOp } from "./protocol.js";

interface FormElement {
  tagName: string;
  type?: string;
  checked?: boolean;
  multiple?: boolean;
  getAttribute(name: string): string | null;
  matches(selector: string): boolean;
  closest(selector: string): FormElement | null;
  isContentEditable: boolean;
  readOnly?: boolean;
  disabled?: boolean;
  options?: ArrayLike<FormElement & { value: string }>;
}

type Fields = Extract<ToolOp, { op: "fill_form" }>["fields"];

interface FormFieldInfo {
  tag: string;
  type: string | undefined;
  checked: boolean | undefined;
  multiple: boolean;
  options: { value: string; disabled: boolean }[];
  checkable: boolean;
  editable: boolean;
  readOnly: boolean | undefined;
  disabled: boolean;
}

function inspectFormElement(handle: ElementHandle): Promise<FormFieldInfo> {
  return handle.evaluate((element) => {
    const el = element as unknown as FormElement;
    const input = el.tagName === "INPUT" ? el : undefined;
    const select = el.tagName === "SELECT" ? el : undefined;
    const role = el.getAttribute("role");
    return {
      tag: el.tagName,
      type: input?.type,
      checked: input?.checked,
      multiple: select?.multiple ?? false,
      options: select?.options
        ? Array.from(select.options, (o) => ({
            value: o.value,
            disabled: o.disabled || o.closest("optgroup")?.disabled === true,
          }))
        : [],
      checkable:
        input?.type === "checkbox" ||
        input?.type === "radio" ||
        role === "checkbox" ||
        role === "radio" ||
        role === "switch",
      editable:
        el.isContentEditable ||
        el.tagName === "TEXTAREA" ||
        (input !== undefined &&
          [
            "text",
            "email",
            "number",
            "password",
            "search",
            "tel",
            "url",
            "date",
            "time",
            "datetime-local",
            "month",
            "range",
            "week",
            "color",
          ].includes(input.type ?? "")),
      readOnly: input?.readOnly || (el.tagName === "TEXTAREA" && el.readOnly),
      disabled: el.matches(":disabled") || el.closest('[aria-disabled="true"]') !== null,
    };
  });
}

function planFieldAction(
  handle: ElementHandle,
  info: FormFieldInfo,
  value: unknown,
  label: string,
  timeout: number,
): () => Promise<unknown> {
  if (info.disabled || info.readOnly) {
    throw new Error(`${label} is disabled or read-only; pass an editable field.`);
  }
  if (info.checkable) {
    if (typeof value !== "boolean") {
      throw new Error(`${label} is checkable; pass true or false.`);
    }
    if (info.type === "radio" && value === false && info.checked) {
      throw new Error(`${label} is a selected radio button; pass true for another option.`);
    }
    return () => handle.setChecked(value, { timeout });
  }
  if (info.tag === "SELECT") {
    const values = typeof value === "string" ? [value] : value;
    const validSelect =
      Array.isArray(values) &&
      (info.multiple || values.length === 1) &&
      values.every(
        (v) => typeof v === "string" && info.options.some((o) => o.value === v && !o.disabled),
      );
    if (!validSelect) {
      throw new Error(`${label} is a select; pass available option values for it.`);
    }
    return () =>
      handle.selectOption(
        values.map((v) => ({ value: v })),
        { timeout },
      );
  }
  if (info.editable) {
    if (typeof value !== "string") {
      throw new Error(`${label} is a text field; pass a string.`);
    }
    if (info.type === "number" && value.trim() !== "" && !Number.isFinite(Number(value))) {
      throw new Error(`${label} is a number field; pass an empty string or a number as text.`);
    }
    return () => handle.fill(value, { timeout });
  }
  throw new Error(
    `${label} is not a supported form field; pass a ref to an input, select, or contenteditable.`,
  );
}

async function executeFieldActions(
  actions: (() => Promise<unknown>)[],
  refs: string[],
): Promise<string> {
  const filled: string[] = [];
  for (const [index, action] of actions.entries()) {
    try {
      await action();
      filled.push(refs[index] ?? "");
    } catch {
      const done = filled.length === 0 ? "No fields were filled." : `Filled ${filled.join(", ")}.`;
      throw new Error(
        `${done} Could not fill field ${index + 1} (${refs[index]}); take a new browser_snapshot and check the field before retrying.`,
      );
    }
  }
  return `Filled ${filled.join(", ")}.`;
}

/** Inspect every field before typing, and retain the exact elements that were checked. */
export async function fillForm(
  fields: Fields,
  locate: (ref: string) => Promise<Locator>,
  timeout: number,
): Promise<string> {
  if (!Array.isArray(fields) || fields.length < 1 || fields.length > 50)
    throw new Error("Pass between 1 and 50 fields to browser_fill_form.");
  const handles: ElementHandle[] = [];
  const actions: (() => Promise<unknown>)[] = [];
  const refs: string[] = [];
  try {
    for (const [index, field] of fields.entries()) {
      if (typeof field?.ref !== "string")
        throw new Error(`Field ${index + 1} has no ref; pass a ref from browser_snapshot.`);
      const locator = await locate(field.ref);
      const handle = await locator.elementHandle({ timeout });
      handles.push(handle);
      refs.push(field.ref);
      const info = await inspectFormElement(handle);
      actions.push(
        planFieldAction(handle, info, field.value, `Field ${index + 1} (${field.ref})`, timeout),
      );
    }
    return await executeFieldActions(actions, refs);
  } finally {
    await Promise.all(handles.map((handle) => handle.dispose().catch(() => undefined)));
  }
}
