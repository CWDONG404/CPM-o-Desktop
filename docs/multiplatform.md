# Platform support

| Target | Package | Requirements and limits |
| --- | --- | --- |
| macOS · Apple silicon | `darwin-arm64` DMG | Primary desktop target. In-app screen sharing requires macOS 15 or newer. |
| macOS · Intel | `darwin-amd64` DMG | Cross-built on Apple silicon and tested under Rosetta. Face recognition is unavailable. |
| Linux · x86-64 | `linux-amd64` DEB or portable tarball | WebKitGTK 4.1 and glibc ≥ 2.34. A transparent companion window requires a compositor. Screen sharing depends on the WebView. |
| Windows · x64 | `windows-amd64` NSIS installer | Experimental. Requires WebView2. No shell-script dynamic tools. |

The desktop app stores settings and data in `~/.cpm-harness` (Windows: `%USERPROFILE%\.cpm-harness`). The shell uses WKWebView on macOS, WebKitGTK on Linux and WebView2 on Windows.

Local previews on macOS can use ad hoc signing. Developer ID signing and notarization require your own credentials. Linux and Windows packages are unsigned; verify their checksums. Automatic installation of updates is macOS-only and requires a configured update feed.

[Build instructions](../desktop/README.md) · [Third-party components](../THIRD-PARTY.md) · [Installation guide](./user-guide.md)
