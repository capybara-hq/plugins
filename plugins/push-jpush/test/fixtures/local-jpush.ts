import { jpushExtension } from "../../src/index.js";

const base = process.env.CAPYBARA_PUSH_JPUSH_FAKE_BASE;
if (base === undefined) throw new Error("CAPYBARA_PUSH_JPUSH_FAKE_BASE is not set");

export default jpushExtension(base);
