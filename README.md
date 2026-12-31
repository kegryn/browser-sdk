# @kegryn/browser

Connect a microphone to a Kegryn voice agent from an HTTPS page. The SDK targets ES2022 browsers and has no runtime dependencies.

## Install from source

From the repository root, use Bun 1.4.5 and npm.

```sh
bun install --frozen-lockfile
bun run build
npm pack
```

Install the archive in your application with `npm install /path/to/archive.tgz`,
using the filename printed by `npm pack`.

## First call

Implement `POST /api/voice-session` in your application. Authenticate the caller, check access to the requested agent and create a session with `POST /v1/webrtc/sessions` using `calls:write` and `webrtc:write`. Set the exact HTTPS origin of your calling page. Return the successful JSON response with `Cache-Control: no-store`. Keep the organization token on the server. Never persist or log the temporary client secret.

Add these elements before your bundled script.

```html
<button id="start">Call agent</button>
<button id="hangup" disabled>Hang up</button>
<audio id="voice" controls></audio>
<p id="status" role="status"></p>
```

```ts
import { connect } from "@kegryn/browser";

const start = document.querySelector<HTMLButtonElement>("#start")!;
const hangup = document.querySelector<HTMLButtonElement>("#hangup")!;
const audio = document.querySelector<HTMLAudioElement>("#voice")!;
const status = document.querySelector<HTMLElement>("#status")!;

start.onclick = async () => {
  const controller = new AbortController();
  const { signal } = controller;
  start.disabled = true;
  hangup.disabled = false;
  hangup.onclick = () => controller.abort();
  status.textContent = "Connecting…";
  try {
    const response = await fetch("/api/voice-session", {
      method: "POST",
      signal,
    });
    if (!response.ok) throw new Error("Session unavailable");
    const call = await connect(await response.json(), { signal });
    audio.srcObject = call.remoteStream;
    status.textContent = "Connected";
    await audio.play().catch(() => {
      status.textContent = "Press Play to hear the agent.";
    });
    await call.closed;
    status.textContent = "Call ended";
  } catch (error) {
    status.textContent = signal.aborted ? "Call cancelled" : String(error);
  } finally {
    controller.abort();
    audio.srcObject = null;
    start.disabled = false;
    hangup.disabled = true;
  }
};
```

`connect` accepts either the full successful session response or its `data` field. Request a fresh session for each attempt. Abort during setup or call `call.hangup()` after connection. Use `call.setMuted(true)` to mute the microphone and `call.getStats()` to inspect WebRTC statistics.

## Development

From this package directory run `bun run typecheck`, `bun test` and `bun run build`. The build emits ESM and CommonJS with TypeScript declarations for each.
