---
"@omega/cli": minor
---

Added: more ways to bring web pages, browser sessions and media into a chat.

- `web_fetch` can read pages through Firecrawl: set `fetchProvider` to `firecrawl` in the chat config, or `OMEGA_FETCH_PROVIDER=firecrawl`, with a `FIRECRAWL_API_KEY`. `OMEGA_WEB_FETCH_USER_AGENT` sets the user agent, and `webFetch.allowCidrs` in your own config lets it reach the private address ranges you list.
- The browser can keep its cookies between sessions with `browser.profile` (`/browser profile save` and `/browser profile clear`), or attach to a Chrome that is already running with `browser.cdpEndpoint`. Both are read from your own config only. Files the browser downloads, up to 25 MiB each, are saved in the workspace; `OMEGA_BROWSER_DOWNLOADS=0` turns this off.
- You can attach audio, video and PDF files in the full-screen chat, and paste images on macOS, Linux (`wl-paste` or `xclip`) and Windows. Scanned PDF pages are read with the chat's model, which adds a model call.
- The `create_visualization` tool saves an HTML, SVG or JSON visualization in the workspace. The `video_transcript` tool reads YouTube captions, and transcribes audio URLs when a speech provider is set up.
- Local images in replies are shown inline in iTerm2; other terminals show the image's name and path.
- `OMEGA_SPEECH_OUTPUT=1` reads replies aloud in the full-screen chat, with the speech provider set in `OMEGA_SPEECH_BASE_URL`.
