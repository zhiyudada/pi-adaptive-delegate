import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAdaptiveDelegate } from "./index.js";

/** B-group entry using the same tools, policy, execution and budgets as gated mode. */
export default function freeDelegate(pi: ExtensionAPI): void {
  createAdaptiveDelegate({ delegateMode: "free" })(pi);
}
