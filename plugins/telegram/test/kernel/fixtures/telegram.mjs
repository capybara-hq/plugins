import { tsImport } from "tsx/esm/api";

export default (await tsImport("../../../src/index.ts", import.meta.url)).default;
