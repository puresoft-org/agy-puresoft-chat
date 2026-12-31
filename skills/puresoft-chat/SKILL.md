---
name: puresoft-chat
description: >-
  Open and manage the Puresoft Chat MCP App panel in Google Antigravity, check local shared broker
  and connection status, or guide Personal Key sign-in and settings configuration. Use when the user
  invokes /puresoft-chat or asks to open Puresoft Chat, check chat connection status, configure a
  self-hosted Puresoft Chat server URL, or toggle Windows background notifications.
---

# Puresoft Chat for Google Antigravity

This plugin provides an interactive **Puresoft Chat** MCP App panel in Google Antigravity (both in the right-hand side panel and in the full-page **Plugins** view), backed by a shared local broker process across workspaces.

## Opening the Puresoft Chat Panel

1. Call the `open_chat` MCP tool on server `puresoft-chat_puresoft-chat` with empty arguments `{}` (`call_mcp_tool` with `ServerName: "puresoft-chat_puresoft-chat"`, `ToolName: "open_chat"`, `Arguments: {}`).
2. In the **Antigravity App**, calling `open_chat` automatically opens or focuses the **Puresoft** tab in the side panel beside the conversation.
3. Users can also open the panel manually at any time without invoking the agent:
   - **Side panel**: Click **`+`** in the right-hand side panel header (or **Overview > Plugins**) and select **Puresoft**.
   - **Full-page view**: Open **Plugins** in the left sidebar and launch **Puresoft**.

## Security Rules (Personal Key Sign-In)

- **Never ask the user to paste their Personal Key (`psc_...`) into the AI conversation.**
- Direct the user to generate a Personal Key in the Puresoft Chat client under **设置 → 账号安全**, then paste it directly into the **Personal Key** password field inside the **Puresoft** panel and click **登录**.
- All actual chat messaging, contacts, media uploads, and sticker management run strictly inside the sandboxed MCP App UI through app-only tools (`visibility: ["app"]`).

## Local Settings & Troubleshooting

Configuration and encrypted session data live in the plugin's persistent `PLUGIN_DATA` directory:

- `settings.json`:
  - `"serverUrl"`: Custom HTTPS Puresoft Chat server URL (defaults to `https://kr.puresoft.dpdns.org/chat`). After changing `serverUrl`, restart the MCP server from **Plugins > Installed > Puresoft Chat > MCP > ⋮ > Restart** (or sign out and sign back in).
  - `"notifications"`: Set `"notifications": false` to disable Windows background toast notifications when all Puresoft Chat panels are hidden (`true` by default on Windows for DMs and group `@` mentions).
- `secrets.json`: Stores session tokens encrypted with Windows DPAPI (`dpapi-v1`) and user-only NTFS ACLs on Windows (or `0600` permissions on macOS/Linux).
