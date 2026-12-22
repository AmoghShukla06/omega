---
"@omega/cli": patch
---

Fixed: two commands that change the model registry (`models.json` or `models.yaml`) at the same time both keep their change. One could write the file as it was before the other, which lost a model or brought back a provider that had just been removed. `omega providers discover` saves nothing for a provider that was changed or removed while its models were being read.
