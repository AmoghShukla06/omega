// DeepSeek live smoke. Runs only when DEEPSEEK_API_KEY is set; skipped
// otherwise. The docs runner always skips it, even with the key set, so CI never calls DeepSeek.
//
//   DEEPSEEK_API_KEY=<value> node --import tsx --test examples/docs/integrations/models/live/deepseek.live.test.ts
import { defineVendorSmoke } from "./vendor-smoke.ts";

defineVendorSmoke({
  vendor: "DeepSeek",
  file: "deepseek",
  model: "deepseek:deepseek-flash",
  needs: ["DEEPSEEK_API_KEY"],
  standIn: {"DEEPSEEK_API_KEY": "stand-in"},
  firstUrl: "https://api.deepseek.com/v1/chat/completions",
  structuredOutput: "response_format"
});
