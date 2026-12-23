// xAI live smoke. Runs only when XAI_API_KEY is set; skipped
// otherwise. The docs runner always skips it, even with the key set, so CI never calls xAI.
//
//   XAI_API_KEY=<value> node --import tsx --test examples/docs/integrations/models/live/xai.live.test.ts
import { defineVendorSmoke } from "./vendor-smoke.ts";

defineVendorSmoke({
  vendor: "xAI",
  file: "xai",
  model: "xai:grok-4.3",
  needs: ["XAI_API_KEY"],
  standIn: {"XAI_API_KEY": "stand-in"},
  firstUrl: "https://api.x.ai/v1/chat/completions",
  structuredOutput: "response_format"
});
