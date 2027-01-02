![Audio Visualizer — Watch your audio move.](docs/banner.png)

# Audio Visualizer for Hermes Desktop

**Works only in chats with Hermes' original `default` profile, even if you've set another agent as your default.** The visualizer stays hidden in secondary and remote chats. Installing the plugin on another agent does not enable audio there.

Play audio on your Mac to animate the right-hand conversation timeline. The visualizer starts with one bar at your first question and grows with the chat. Hover over a Hermes tick to preview a question, click to jump, or focus the timeline and use the arrow keys and Enter.

![Audio Visualizer in Hermes Desktop during system playback](docs/rail.png)

*Hermes Desktop 1.1.1 on macOS, captured during live playback in an isolated test chat. Peak shows 12 bars, including questions above the viewport.*

## Setup

Use the local macOS version of Hermes Desktop 1.1.1 or later, macOS 14.2 or later, and the Xcode Command Line Tools. Check that `xcrun --find swiftc` finds a compiler. The primary agent must run plugins in process because the isolated plugin host cannot stream WebSockets.

1. Install the package in Hermes' original `default` profile on this Mac. For a local source checkout, copy the package to the profile’s `plugins/audio-visualizer` folder.
2. Run `hermes plugins enable audio-visualizer` and restart the local gateway if requested. In **Hermes Market → Installed → Audio Visualizer**, turn on **Desktop**.
3. Click the gear beside the plugin name to open **Settings → Plugins → Audio Visualizer**. Turn on **Audio visualizer**. The switch starts off.
4. In the original `default` profile, open a chat with a docked composer and ask your first question. Allow system audio recording if macOS asks. The first run builds the Swift helper and can take a moment.

The bars appear when the local audio helper is ready. They stay hidden when Reduce Motion is on, the window is hidden or the helper reports an error. Silence is normal. The bars return to their resting widths until playback resumes. A temporary connection loss leaves your preference intact. Returning to a supported chat reconnects the rail.

**Idle sleep.** Once playback starts, Core Audio can keep your Mac awake. After about 30 seconds with no visible signal, the helper releases its tap and arms a fresh one for the next sound. A tap still waiting for its first audio stays idle. An app that keeps its output stream open can immediately reactivate the tap, even if it sounds quiet. To stop the visualizer completely, turn it off or leave the chat.

If the bars stay still during playback, check Reduce Motion and **System Settings → Privacy & Security → Screen & System Audio Recording**. The visualizer reports explicit permission errors. If macOS supplies silence instead, the plugin cannot tell it apart from quiet playback. After granting access, toggle the visualizer off and on. Restart Hermes if macOS asks.

The helper checks for a change to the default output or tap sample rate every 750 ms and rebuilds the tap when either changes. If the new device is unavailable, select a working output and toggle the visualizer off and on.

## How the timeline works

The audio layer sits behind Hermes’ timeline and lets all input pass through. Hermes handles previews, clicks and keyboard navigation. Leave its timeline enabled to keep those controls. The redesigned shell reveals its ticks on hover, focus or scroll. Classic shows them continuously. Disabling the visualizer leaves the built-in timeline unchanged.

The bars represent frequency levels. They grow leftward, one row per question until the rail fills half the chat height. The visible rows then share the full frequency range. Hermes scrolls its own ticks independently, so in very long chats a tick may sit between bars. Follow the tick and its preview to navigate.

- A new bar can appear shortly after its tick while Hermes saves the question. A failed send can leave an unsaved question visible in Desktop. It has no bar until it is saved.
- Compaction can temporarily duplicate Hermes’ ticks in an open chat. The visualizer keeps one bar per question. Reloading Desktop refreshed the tick list in testing.
- If compaction rotates to a new session and the conversation exceeds Hermes’ resume limit (20,000 stored messages by default), the audio layer may be too short. Hermes then returns only the newest segment. This limit does not apply to the default in-place compaction.

## Bar style and colors

In **Settings → Plugins → Audio Visualizer**, choose a **Bar style**. Changes apply immediately. You can configure the appearance with the switch off. The small samples in Settings use fixed levels and never start capture.

| Style | Motion | Colors |
| --- | --- | --- |
| Classic (default) | Square ends that follow each frame | Bars and highlight, inherited from Hermes |
| Pearl | Rounded bars with a softer falloff | Bars |
| Peak | Gradient bars with dots that linger at recent peaks | Gradient start, end and dots |
| Ember | Eight segments that light up in steps | Bars and the two high segments |
| Prism | Vertical bass-to-treble spectrum with a soft neighbor ripple | Low, mid and high bands |
| Thermal | Fast-flaring bars that cool down smoothly with amplitude | Cool, warm and hot levels |
| VFD | Ten fluorescent ticks with a stepped peak-hold rung | Bars and the three peak ticks |
| Beads | Seven circular dots with a smooth cascading leading bead | Dots and the leading bead |

Click a swatch or enter a six-digit hex color such as `#8250FF` and press Enter. Each style remembers its own colors. Custom colors stay the same in light and dark themes. **Reset colors** restores the selected style’s theme-aware defaults.

![Audio Visualizer settings in Hermes Desktop 1.1.1 with Peak selected](docs/settings.png)

## What runs on your Mac

- The renderer checks the focused chat’s owner, session IDs and local connection. It reads the chat’s display transcript in memory, including messages archived by compaction, to count questions. It skips notices such as model changes and background completions. It requests pages of 500 rows one at a time, then follows a cursor for changes on turn transitions and every eight seconds while visible. Switching chats stops the previous read after any in-flight page. Failed reads retry with increasing delays. A reset starts a recount. Only session IDs, counts and cursors are kept in memory between reads. The plugin never logs or saves message text or sends it to the audio helper. Desktop saves the on/off preference, selected bar style and color overrides in plugin storage on this Mac.
- Each eligible Desktop window uses its own authenticated local WebSocket and helper. No audio levels travel over plugin RPC or broadcast events. The backend rejects browser connections, non-loopback peers and connections without a native grant. There is no third-party network service, telemetry, account, API key, model tool or update mechanism.
- The backend invokes `/usr/bin/swiftc` directly on the included Swift source. It builds a temporary executable once per gateway process, rebuilds it after temporary-file cleanup and runs it while an eligible overlay is listening. No prebuilt executable is distributed.
- The private Core Audio tap receives system playback from **all applications**, including calls. It never requests the microphone or screen pixels. The helper analyzes 2,048 samples at a time in memory and sends 24 normalized frequency levels. It never stores or uploads audio. No audio samples cross the socket.
- Hiding the window, switching off the feature, enabling Reduce Motion or leaving the last eligible chat closes the stream. The helper stops on disconnect or gateway exit.

## Development

Run these commands from the repository root. Use a Python environment with FastAPI and HTTPX for the tests. The browser fixture uses React and a simulated Desktop SDK.

```sh
python3 -m unittest discover -s tests -v
npm install --prefix work --no-save esbuild playwright react react-dom
CHROME_CHANNEL=chrome node tests/desktop.mjs
```

The Swift tests use synthetic samples and open no audio tap. To validate a clean checkout, run `hermes plugins validate . --install-deps --require-sdk` and `hermes plugins doctor . --ci` before adding developer dependencies.

## License

[MIT](LICENSE) © 2026 Tony Simons.
