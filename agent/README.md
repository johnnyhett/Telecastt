# telecastt-agent

The native **host agent** — the piece that replaces the browser tab and the PowerShell
injector on the PC being shared. Windows first.

| Slice | Status |
| :-- | :-- |
| 1. Monitor enumeration + DXGI Desktop Duplication capture (GPU frames, dirty/move rects) | ✅ Verified: 1080p at 59.9 fps on a 60 Hz display (RX 580), zero dropped frames |
| 1b. Hardware encode (Media Foundation H.264/HEVC → AMF / NVENC / QuickSync) | Planned |
| 2. Native input injection (`SendInput`) straight from the data channel | Planned |
| 3. Virtual displays (IddCx) — one real monitor per secondary | Planned |
| 4. WebRTC integration with the existing mesh | Planned |

## Build

Requires Rust (MSVC toolchain) and Visual Studio's **Desktop development with C++** workload
(it provides `link.exe` and the Windows SDK).

```powershell
cd agent
cargo build --release
```

## Try it

```powershell
# List monitors attached to the desktop
.\target\release\telecastt-agent.exe monitors

# Capture monitor 0 for 10 seconds, report fps / dirty area / acquire latency, save a PNG
.\target\release\telecastt-agent.exe capture --monitor 0 --seconds 10 --snapshot shot.png
```

Desktop Duplication only produces frames when the screen changes, so play a video or drag
a window during the capture to measure throughput.
