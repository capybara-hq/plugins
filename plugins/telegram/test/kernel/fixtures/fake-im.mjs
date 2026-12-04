import { fakeExtensionEntry } from "@capybara-hq/testing";
import { tsImport } from "tsx/esm/api";

export default (await tsImport(fakeExtensionEntry("fake-im"), import.meta.url)).default;
