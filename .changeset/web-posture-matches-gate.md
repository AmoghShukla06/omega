---
"@omega/cli": patch
---

Fixed: the Safety tab of `omega web` and `GET /api/posture` name the commands the server really runs. They said low and moderate risk commands run without asking, but moderate ones are refused. They now also say when the directory has reduced trust and no command runs at all. What runs has not changed.
