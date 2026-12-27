# Browser Toolbox

**English** | [简体中文](README.zh-CN.md)

**Browser Toolbox** lets you browse and manage tabs with mouse gestures, super drag, and keyboard
shortcuts. Its built-in tools process text and data in your browser. It is free and ad-free, with no
telemetry or data uploads to a project server.

[Install from the Chrome Web Store](https://chromewebstore.google.com/detail/browser-toolbox/alndedffffmbeaejeemaedkopmhaddfi)
|
[Install from Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/biplcbjlkbfkfddbgcfebjinggapjaon)

## Feature overview

[Keyboard navigation](#keyboard-navigation) · [Mouse gestures](#mouse-gestures) ·
[Tab management and workspaces](#tab-management-and-workspaces) · [Page tools](#page-tools) ·
[Smart selection and full-text search](#smart-selection-and-full-text-search) ·
[Local tools](#local-tools) · [Webpage to Markdown](#webpage-to-markdown) ·
[Startup and new tabs](#browser-startup-and-new-tab-website) ·
[Settings and site rules](#settings-and-configuration)

## Install the development build

Use Chrome or Chromium 117 or later.

1. Download and extract the [GitHub repository](https://github.com/ns3154/browser-toolbox).
2. Open `chrome://extensions` in the address bar.
3. Enable **Developer mode** in the top-right corner.
4. Select **Load unpacked**, then choose the project directory that contains `manifest.json`.
5. Select the extension icon in the browser toolbar, then choose **Open settings**.

Keyboard and mouse input cannot run on browser-managed pages such as `chrome://` pages or the Chrome
Web Store. You can still open **All tools**, Settings, and Help from the extension popup. To use
content features on `file://` pages, enable **Allow access to file URLs** in the extension details.

## Quick start

1. Open a regular web page and press `?` to see Help and the current keyboard actions.
2. Press `:` to open the Command center and search commands, tools, or settings.
3. Select the extension icon and open JSON Formatter or Text Diff from **Quick tools**.
4. Open Settings, enable the modules you want, change bindings, and select **Save**.
5. If a page conflicts with the extension, select **Pause all sites** in the popup and later select
   **Restore this session**. For a lasting change on one site, use **Manage this site** to create a
   Site Rule.

Under **General & theme → Language**, choose English, 简体中文, 繁體中文, 日本語, Español, or
**Follow browser**.

## Keyboard navigation

Browser Toolbox retains Vimium v2.4.2's keyboard workflow and supports custom mappings. Common
defaults:

| Key                   | Action                                                                     |
| --------------------- | -------------------------------------------------------------------------- |
| `?`                   | Open Help                                                                  |
| `:`                   | Open the Command center                                                    |
| `h` / `j` / `k` / `l` | Scroll left / down / up / right                                            |
| `gg` / `G`            | Scroll to the top / bottom                                                 |
| `d` / `u`             | Scroll half a page down / up                                               |
| `f` / `F`             | Open a link in the current tab / a new tab                                 |
| `o` / `O`             | Search or open URLs, bookmarks, and history in the current tab / a new tab |
| `T`                   | Search open tabs by title or URL                                           |
| `H` / `L`             | Go back / forward                                                          |
| `J` / `K`             | Switch to the previous / next tab                                          |
| `t`                   | Open a new tab                                                             |
| `x` / `X`             | Close / restore a tab                                                      |
| `r` / `R`             | Reload / reload without cache                                              |
| `zi` / `zo` / `z0`    | Zoom in / out / reset                                                      |
| `/`, `n` / `N`        | Find text and jump to the next / previous match                            |
| `m` / `'`             | Create / jump to a page mark                                               |
| `yy`                  | Copy the current URL                                                       |
| `Esc`                 | Cancel the current action or leave input mode                              |

Help reflects customized bindings. The **Keyboard** settings accept Vimium-compatible mappings;
keyboard mappings and search engines continue to use Vimium's existing browser-sync behavior. Find
other commands in Help and the Command center.

## Mouse gestures

### Mouse trails

Mouse gestures use the right button and four-direction recognition by default. Hold the right
button, move up, down, left, or right, and release to run an action. Multi-segment gestures use `·`
as a separator. The trigger button, activation and sample distances, turn hysteresis, maximum
segments, duration, trail, and command feedback are configurable.

| Gesture                   | Default action                               |
| ------------------------- | -------------------------------------------- |
| `←`                       | Go back                                      |
| `→`                       | Go forward                                   |
| `↑` / `↓`                 | Page up / page down                          |
| `↓ · →`                   | Close the current tab                        |
| `← · ↑`                   | Restore the most recently closed tab         |
| `→ · ↓` / `→ · ↑`         | Scroll to the bottom / top                   |
| `↑ · ↓` / `↑ · ↓ · ↑`     | Reload / hard reload                         |
| `↑ · ←` / `↑ · →`         | Switch to the previous / next tab            |
| `↓ · → · ↑` / `↑ · → · ↓` | Open a new window / close the current window |
| `→ · ↓ · ← · ↑`           | Open Browser Toolbox settings                |

With right-button menu capture enabled, hold the right button and move to draw a gesture.
If the extension blocks an early menu on a light click (no gesture, at most 320 ms and 6 px
from the starting point), press the right button again within 400 ms of release and within
10 px of the release point. Only the next right press can open the native menu this way.
With HUD and command hints enabled, a brief tip appears once per document on the first eligible click.

### Super drag

Hold the left button while dragging a link, selected text, or an image, move in a configured
direction, and release:

| Target        | Direction | Default action                            |
| ------------- | --------- | ----------------------------------------- |
| Link          | `→` / `←` | Open in a foreground / background new tab |
| Selected text | `→` / `←` | Search in the foreground / background     |
| Selected text | `↓`       | Copy text                                 |
| Image         | `→` / `←` | Open in a foreground / background new tab |
| Image         | `↓`       | Copy the image URL                        |
| Image         | `↓ · →`   | Download the image                        |

Hold `Alt` while dragging to preserve native browser drag behavior. Super drag does not take over
file uploads, editors, password fields, or other protected controls.

### Wheel and rocker gestures

- Hold the right button and scroll up / down to go to the top / bottom of the page.
- Hold the left button and scroll up / down to switch to the previous / next tab.
- Hold the right button and click the left button to go back.
- Hold the left button and click the right button to go forward.

Wheel threshold, cooldown, and continuous tab switching are configurable. Unbound combinations keep
normal click or wheel behavior; mouse gestures take priority when features share a trigger button.

## Command center, popup, and session controls

- **Command center**: press `:` or open it from the extension popup to search browser commands,
  local tools, and settings. Press `Enter` to run a result and `Esc` to close.
- **Action popup**: shows current-site status, current-session switches for the four browsing
  enhancement modules, quick tools, Command center, All tools, Help, and Settings.
- **Session pause**: pause keyboard, mouse, super-drag, and wheel enhancements on all sites for the
  current session. Restoring the session returns to saved settings and Site Rules; temporary
  switches do not overwrite persistent configuration.
- **Manage this site**: from a regular page, open Settings for the current origin or prepare a new
  rule draft; changes take effect only after saving.
- **Restricted pages**: when the browser blocks content scripts, the popup explains why while
  keeping tool, Settings, and Help entry points available.

## Tab management and workspaces

Choose **Manage tabs** in the popup. Select tabs in order to copy links, search their text, convert
them to Markdown, mute them, or move them to a window. Open **More** to pin, unpin, or put tabs to
sleep. A sleeping tab may reload when you return to it.

- **Duplicates** lets you review which copies to keep. Tabs with the same URL can contain different
  unsaved changes. In **Similar pages**, select each tab individually.
- **Close selected** shows the affected tabs and protected items. If the browser has not confirmed
  a closure, the batch pauses. Recheck, skip that tab, or stop the remaining operations.
- **Workspace** saves only the workspace name and selected URLs on this device. The original tabs
  stay open. You can preview and select the addresses to reopen later. Page titles, content, form
  data, scroll positions, and logins are not saved.
- **If a workspace is flagged**, you can still preview and restore the other valid workspaces.
  Check the list before deleting a flagged entry. Deletion is permanent. If the list changes,
  refresh it and review it again.

## Page tools

Open the popup on a supported webpage. **Extract tables** previews HTML tables for a spreadsheet,
Markdown, JSON, SQL, or CSV. **Extract images** filters images already loaded on the page and saves
selected images as PNG files in a ZIP archive. **Highlight words** shows multiple terms in color.
Step through the matches or clear all highlights.

## Smart selection and full-text search

- **Inspect a selection.** Select text on a page, press `:`, type `sel`, and press Enter. Copy the
  text with or without its source, inspect a timestamp, format JSON, or decode text.
- **Search page content.** Press `:`, type `ft`, and press Enter. Choose which tabs to search and
  submit a query. The search runs locally on accessible, loaded pages and leaves sleeping tabs
  alone.
- **Find a selected phrase.** Choose **Search tab text** in Smart selection. Short phrases usually
  start a search in the current window. Multiline text and URLs usually appear in the search box for
  review first.
- **Collect excerpts.** Jump to the original passage to check its context. Return to the results,
  select passages, then choose **Preview excerpts** to copy them, save Markdown, or open a new
  draft.
- **Add to excerpts** collects selections and search results in the same normal window. Reorder,
  combine, split, delete, or annotate them before exporting. The collection clears when the search
  page closes or reloads, or after 10 minutes of inactivity. In the last two minutes, you can
  extend the session or preview and save your excerpts. Check that the file finished downloading.
- **Mark as original** keeps a selection for up to 10 minutes. Keep its tab open and choose
  **Compare with original** on another selection in the same window. You can clear the original.

## Local tools

Open **All tools** from the extension popup or search the Command center. For selected text, choose
a tool from the context menu.

| Tool                                        | Capabilities                                                                                                     |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| JSON formatter                              | Format, validate, and sort JSON. Search keys and values in the tree. Copy a field path, JSONPath, or raw value. |
| QR code                                     | Create a code from text or a URL, or read one from a local image without automatically opening links.           |
| Properties ↔ YAML                           | Convert both ways, with explicit errors for paths, types, nulls, and unsupported syntax                          |
| Text diff                                   | Compare two local texts and copy the result                                                                      |
| Codec transform                             | Unicode, Base64, URL/URI, JSON/XML, binary, octal, decimal, ASCII, Data URL, and compatibility digest operations |
| Time converter                              | ISO time, Unix seconds/milliseconds, timezone display, Windows FILETIME, and world clock                         |
| ID generator                                | UUID v4, ULID-style, Snowflake-style, and NanoID-style IDs; generate 1, 5, or 10 values                          |
| Password generator                          | Generate 12-, 20-, 32-, or 64-character random passwords with optional symbols                                   |
| CSV / TSV converter                         | Convert to Markdown, CSV, TSV, JSON, XML, MySQL `INSERT`, or PHP arrays                                          |
| [Webpage to Markdown](#webpage-to-markdown) | Convert pages or selections, start a blank draft, edit, preview, and export                                      |

In **Quick tools**, select any number of eligible tools for the popup and the native context menu
independently. ID and password generators are available from the popup and Command center.

### Webpage to Markdown

Press `:` on a page, search for `md` and press Enter. Use the context menu for a selection, the tab
list for a batch, or **All tools** for a blank draft. Save your edits before closing the workspace.

- **Preview** displays images already loaded on the source page. If local pixels are unavailable, it
  may request eligible public HTTPS images. Typed or edited image URLs do not trigger requests.
- **Save .md** keeps shareable links without downloading attachments. Other apps may load those
  links when opening the file.
- **Export ZIP** lists hosts and attachments for confirmation. Saved files use relative paths. The
  report identifies missing files and static image copies.

### Document auto-formatting

In **Auto-formatting**, enable JSON, XML, CSS, JavaScript or Java individually. Set the input size
limit, JSON key sorting and default collapse depth. Webpage detection and JSON validation use strict
parsing. The standalone JSON formatter also accepts comments, single quotes and trailing commas.

## Browser-startup and new-tab website

Under **General & theme → Browser startup**, enter an HTTP or HTTPS URL. Each switch works
independently.

- **Open a website when Chrome starts** opens it at most once per profile startup. If Chrome opens
  an external link or restores web pages, those pages take priority.
- **Also open this website in new tabs** redirects new tabs in ordinary windows. Incognito windows
  keep the native new-tab page. Turning the switch off restores the native page and keeps your saved
  URL.

The reference for this behavior is
[newtab-redirect](https://github.com/jimschubert/newtab-redirect).

## Settings and configuration

The Settings page has four groups:

| Group             | Panels                                                               |
| ----------------- | -------------------------------------------------------------------- |
| Basic preferences | General & theme, Search engines                                      |
| Interactions      | Mouse Gestures, Super Drag, Wheel & Rocker, Keyboard, Custom pointer |
| Tools & rendering | Quick tools, Auto-formatting                                         |
| Rules & data      | Site Rules, Privacy notice, Backup & About                           |

### Site Rules and profiles

Site Rules support Glob patterns and explicit regular expressions. Matching uses specificity,
precedence, and configuration order to compute the final state. You can test a URL, inspect the
matching explanation, disable Browser Toolbox on a site, or disable only mouse, super drag, wheel,
and other modules. Built-in profiles include:

- **Balanced**: standard thresholds for everyday browsing.
- **Editor safe**: reduces accidental gestures in editors and design tools.
- **Reading**: reduces input feedback while reading for a long time.
- **Custom profile**: overrides only selected fields and inherits the rest from global settings.

### Import, export, and sync

- Export files contain settings only; they do not contain page content, history, bookmarks,
  temporary session overrides, or remote resources.
- Preview changes before importing. Browser Toolbox settings and compatible Vimium JSON backups are
  supported; unknown fields are reported and incompatible fields are ignored.
- The settings schema migrates forward step by step and fills new defaults for older settings.
- **Sync toolbox settings** applies to Browser Toolbox mouse behavior, tools, and Site Rules.
  Keyboard mappings and search engines keep Vimium's existing sync behavior.
- Chrome sync has per-item and total-size limits. Shorten the configuration or disable toolbox sync
  to keep the settings local if the limit is reached.

## Privacy, permissions, and network behavior

The official extension is free, with no accounts, ads, paid features, telemetry or remote code. It
processes content locally. The browser handles updates and settings sync.

- Web searches go to your chosen engine. Custom suggestion rules may send queries over HTTPS as you
  type.
- Markdown previews and confirmed ZIP downloads can contact resource hosts. Hosts can see the
  request and your IP address. Requests omit cookies, authorization headers and referrers, and
  reject redirects.

[Privacy policy](PRIVACY.md) · [Permissions](docs/permissions.md) ·
[Third-party notices](THIRD_PARTY_NOTICES.md)

## Project status, license, and feedback

This guide covers the [current source](manifest.json). Check the [changelog](CHANGELOG.md) for
changes that may not yet be in the store builds.

New project code follows [GPL-3.0-or-later](LICENSE). Files retained or modified from Vimium keep
their original MIT copyright and license notices. See [`PROJECT_CHARTER.md`](PROJECT_CHARTER.md) for
project boundaries and [`CONTRIBUTING.md`](CONTRIBUTING.md) for contribution guidance.

Report problems or suggest improvements in
[Browser Toolbox issues](https://github.com/ns3154/browser-toolbox/issues). Include the extension
version, browser version, operating system, and steps to reproduce.
