---
"@omega/agent-server": patch
---
Fixed: the Slack, Teams, Telegram, WhatsApp and Gmail channels of `omega serve` reply with the agent's answer when a workflow's output is an agent step's record. The reply was the whole record as JSON, with the run's internal ids. Agents that ran in parallel and joined into one output reply with each answer under its agent's id, in the order of the join. An answer cut at a length limit ends with a line that says so, such as "Cut at the model's output limit." An object a workflow returns on purpose keeps its JSON reply, also a record with a field added. Gmail sends "No answer was written this time. Send your message again to retry." in place of an empty mail.
