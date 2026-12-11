# Getting started

This page covers installing Bonnie Browser on Windows, making it the default browser, bringing your data from another browser, using profiles and the keyboard shortcuts.

## Install

Bonnie 1.0.1 is built for Windows 11 x64. The [releases page](https://github.com/brunosiqp/bonnie-browser/releases) has two files:

| File | What it is |
|---|---|
| `Bonnie-Setup-1.0.1-x64.exe` | Installer. One click, installs for the current user, needs no administrator rights. Updates itself from GitHub Releases: a new version is downloaded, verified and installed when Bonnie quits. Uninstalling keeps your browsing data. |
| `Bonnie-Portable-1.0.1-x64.exe` | Portable build. Runs without installing. It does not update itself: it announces a new version and opens the download page, where you download the new file. |

### Updating from 1.0.0

- **Installed version:** nothing to do. Bonnie finds 1.0.1, downloads it and installs it when you quit.
- **Portable build:** download `Bonnie-Portable-1.0.1-x64.exe` and use it in place of the old file.
- **Extensions from the store** are installed again by 1.0.1, because it verifies their signature. This needs a connection, and an extension stays off until its verified copy has arrived.

### Verify the download

Each release carries a `SHA256SUMS.txt` file. Compute the hash of what you downloaded and compare it with the line for that file:

```powershell
Get-FileHash .\Bonnie-Setup-1.0.1-x64.exe -Algorithm SHA256
Get-Content .\SHA256SUMS.txt
```

The two values must be equal. Letter case does not matter.

### The SmartScreen warning

The installer is not code-signed. Windows SmartScreen will show a warning such as "Windows protected your PC" the first time you run it. After you have checked the hash, choose "More info" and then "Run anyway". If the hash does not match, do not run the file.

## Make Bonnie the default browser

1. Open Settings with `Ctrl+,` or from the menu.
2. Under **General**, the row "Default browser" says whether Bonnie is the default.
3. Press **Make Default…**.

Windows does not let an application make itself the default browser. The button registers Bonnie with Windows for the current user and opens the Windows default apps page with Bonnie selected. Confirm the change there. Links opened from other applications then open in the running Bonnie window.

## Import from another browser

### Bookmarks and history from Chrome or Edge

Settings, section **Import**, lists the Chrome and Edge profiles found on the device. Press "Import Bookmarks and History" next to a profile. Bonnie reads the bookmarks file of that profile and a private copy of its history database, so the other browser can stay open.

### Bookmarks from an HTML file

Every major browser can export bookmarks to an HTML file. Open `bonnie://bookmarks` and press "Import HTML…". "Export HTML…" on the same page writes your Bonnie bookmarks to a file.

### Passwords from a CSV file

1. In the other browser, export your passwords to a CSV file.
2. Open `bonnie://passwords` and press "Import CSV…".
3. Delete the CSV file. It holds every password in clear text.

Bonnie never reads the password store of another browser. The CSV file you export yourself is the only way in. Imported passwords are encrypted on the device like the ones Bonnie saves.

## Profiles

A profile is a separate set of history, bookmarks, passwords, cookies and extensions. Each profile opens in its own windows and runs as its own application instance, so data never mixes between profiles.

Settings, section **Profiles**:

- Type a name and press "Add Profile" to create one.
- "Open" starts the windows of another profile.
- "Remove" deletes a profile and everything stored in it. Close the windows of that profile first. The first profile cannot be removed.

Private windows (`Ctrl+Shift+N`) are a different thing: they belong to the current profile but keep cookies and site data in memory only, and discard them when the window closes.

Agent sessions are separate from all of this. They use their own storage and never read the data of a personal profile. See [agent-platform.md](agent-platform.md).

## Keyboard shortcuts

| Action | Shortcut |
|---|---|
| New tab | `Ctrl+T` |
| New window | `Ctrl+N` |
| New private window | `Ctrl+Shift+N` |
| Close tab | `Ctrl+W` or `Ctrl+F4` |
| Reopen closed tab | `Ctrl+Shift+T` |
| Next tab | `Ctrl+Tab` or `Ctrl+PageDown` |
| Previous tab | `Ctrl+Shift+Tab` or `Ctrl+PageUp` |
| Go to tab 1 to 8 | `Ctrl+1` to `Ctrl+8` |
| Go to the last tab | `Ctrl+9` |
| Tab overview | `Ctrl+Shift+\` |
| Focus the address field | `Ctrl+L`, `Ctrl+K`, `Ctrl+E`, `Alt+D` or `F6` |
| Back | `Alt+Left` or `Ctrl+[` |
| Forward | `Alt+Right` or `Ctrl+]` |
| Reload | `Ctrl+R` or `F5` |
| Reload without the cache | `Ctrl+Shift+R` or `Ctrl+F5` |
| Find in page | `Ctrl+F` |
| Print | `Ctrl+P` |
| Zoom in, zoom out, actual size | `Ctrl++`, `Ctrl+-`, `Ctrl+0` |
| Full screen | `F11` (`Esc` leaves full screen) |
| Add or remove a bookmark | `Ctrl+D` |
| Add the page to the reading list | `Ctrl+Shift+D` |
| Show or hide the bookmarks bar | `Ctrl+Shift+B` |
| Show or hide the sidebar | `Ctrl+Shift+L` or `Ctrl+Shift+S` |
| Picture in picture | `Ctrl+Shift+P` |
| Bookmarks page | `Ctrl+Shift+O` |
| History page | `Ctrl+H`, `Ctrl+Y` or `Ctrl+Shift+Delete` |
| Downloads page | `Ctrl+J` |
| Settings | `Ctrl+,` |
| Developer tools | `F12` or `Ctrl+Shift+I` |

Reader view, the share menu, "Save as PDF…" and the passwords, extensions, diagnostics and agent dashboard pages are reached from the toolbar and the menu.

## Where to look when something goes wrong

- `bonnie://diagnostics` shows memory use, processes, the state of the agent platform and the recent log. "Open Log Folder" opens the folder with the log files.
- `bonnie://about` shows the version of Bonnie, Chromium and Electron. Include it in a bug report.
- [limitations.md](limitations.md) lists what version 1 does not do.

## Next steps

- [agent-platform.md](agent-platform.md): what the agent platform is and how sessions work.
- [api.md](api.md), [sdk.md](sdk.md), [mcp.md](mcp.md), [cli.md](cli.md): the ways to drive it.
