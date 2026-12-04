import { tsImport } from "tsx/esm/api";

export default (await tsImport("./fake-ask.ts", import.meta.url)).default;
