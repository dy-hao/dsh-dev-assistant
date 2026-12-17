# Third-Party Notices

This project is an independent open-source plugin. It is not an official DeepSeek
product and is not affiliated with, sponsored by, or endorsed by DeepSeek.
「小助 / Dev Assistant」is a neutral project name, not a DeepSeek or TRAE
trademark. TRAE and other third-party trademarks belong to their respective owners.

The plugin has **no npm runtime dependencies** and does not bundle DeepSeek
Harness packages. At runtime it only uses services and component APIs exposed by
the host DSH installation. The notice below covers the small amount of code
that was adapted from a DeepSeek Harness package when implementing the embedded
conversation bridge.

## DeepSeek Harness — `@deepseek-ai/dsh-client-ui-subagent`

- Version compared during the audit: `0.2.1-rc.2` (DSH Desktop 2.0.18 installation).
- Package license: MIT, Copyright (c) 2026 DeepSeek.
- Adapted portions in this repository: `client.js`
  - `FixedChatConversationView` (around lines 2268–2270), adapted from
    `FixedChatConversationView` in
    `@deepseek-ai/dsh-client-ui-subagent/lib/client.js` (around lines 782–785).
  - `NativeLeaderChatContent` (around lines 2293–2320), adapted from
    `ConversationSlotPanel` in the same file (around lines 786–799). The
    adaptation keeps the same `shellPhase` / `settling` / `hero` state logic and
    the `conversation.content` embedded occurrence, adds null-safety, and uses
    this plugin's own hyperscript and localized loading UI. It is not a verbatim
    copy of the bundle.
- Purpose: render the host's native conversation inside the plugin's main panel,
  side view, and right-bar workbench. No other DeepSeek Harness source files
  were found to be copied in the 0.3.0 token-level provenance scan.

DeepSeek Harness MIT license text:

```text
MIT License

Copyright (c) 2026 DeepSeek

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Other assets

- `icon.svg` and the robot glyph embedded in `client.js` / `host/meta.js` are
  original geometric drawings made for this project. No third-party icon file
  or dataset was used; the 0.3.0 audit searched the local DSH installation and
  workspace for matching fragments and found none.
- DSH slot names, service names, tool-definition shapes, and CSS custom
  properties (`--dsw-*`) are public integration interfaces. Using them is
  interoperability, not copying of implementation code.
