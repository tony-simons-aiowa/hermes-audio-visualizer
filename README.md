![Audio Visualizer — Watch your audio move.](docs/banner.png)

# Audio Visualizer for Hermes Desktop

Play something on your Mac and watch the small bars beside your conversation move with it. Each user message adds a bar. Hover over a bar to expand it and its neighbors.

![The rail in a desktop test conversation](docs/rail.png)

*The screenshot shows the plugin in a test conversation with simulated levels.*

## Setup

Use the local macOS version of Hermes Desktop 1.1.1 or later, macOS 14.2 or later, and the Xcode Command Line Tools. Check that `xcrun --find swiftc` finds a compiler. The primary agent must run plugins in process because the isolated plugin host cannot stream WebSockets.

1. Install the package in your local Hermes profile. For a local source checkout, copy the package to the profile’s `plugins/audio-visualizer` folder.
2. Run `hermes plugins enable audio-visualizer` and restart the local gateway if requested. Enable the Desktop plugin in Capabilities as well.
3. In **Settings → Plugins → Audio Visualizer**, turn on **Audio visualizer**. The switch starts off.
4. Open a chat with a docked composer and at least four user messages. Allow system audio recording if macOS asks. The first run builds the Swift helper and can take a moment.

When playback goes quiet, the bars return to their short resting widths. If the rail stays still, check Reduce Motion and the system audio recording permission in macOS System Settings. Toggle the visualizer off and on after changing permissions.

The rail uses the active Hermes theme. It lets clicks through to chat. It cannot jump to a message, show bookmarks or follow the exact visible message while you scroll. In a long conversation it shows the most recent markers that fit. A floating composer, web session, remote gateway or secondary isolated plugin host cannot provide the complete local overlay and capture path.

## What runs on your Mac

- The renderer asks Hermes for the current session history to count user messages when a chat opens or its busy state changes. It keeps the count and session ID in memory. It saves only the on/off preference.
- The backend starts an authenticated local Desktop WebSocket. It rejects browser connections, non-loopback peers and connections without a native grant. There is no third-party network service, telemetry, account, API key, model tool or update mechanism.
- The backend invokes `/usr/bin/swiftc` directly on the included Swift source. It builds a temporary executable once per gateway process and runs it while an eligible overlay is listening. No prebuilt executable is distributed.
- The private Core Audio tap receives system playback from **all applications**, including calls. It never requests the microphone or screen pixels. The helper analyzes 2,048 samples at a time in memory and sends 24 normalized frequency levels. It never stores or uploads audio. No audio samples cross the socket.
- Hiding the window, switching off the feature, enabling Reduce Motion or leaving the last eligible chat closes the stream. The helper stops on disconnect or gateway exit.

## Development

Run these commands from the repository root. Use a Python environment with FastAPI and HTTPX for the tests. The browser fixture uses React and a simulated Desktop SDK.

```sh
python3 -m unittest discover -s tests -v
npm install --prefix work --no-save esbuild playwright react react-dom
CHROME_CHANNEL=chrome node tests/desktop.mjs
```

The Swift self-test uses generated numeric inputs and opens no audio tap. To validate a clean checkout, run `hermes plugins validate . --install-deps --require-sdk` and `hermes plugins doctor . --ci` before adding developer dependencies.
