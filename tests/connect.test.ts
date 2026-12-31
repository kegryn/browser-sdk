import { expect, test } from "bun:test";
import { connect } from "../src";

const session = {
  id: "session",
  client_secret: "secret",
  signaling_url: "wss://rtc.kegryn.com/v1/webrtc/signaling",
  expires_at: new Date(Date.now() + 60000).toISOString(),
  ice: {
    ice_servers: [],
    expires_at: new Date(Date.now() + 60000).toISOString(),
  },
};

test("rejects unsafe endpoints and expired tickets before requesting media", async () => {
  for (const signaling_url of [
    "ws://host",
    "wss://host?secret=value",
    "wss://name:pass@host",
  ]) {
    await expect(connect({ ...session, signaling_url })).rejects.toThrow(
      "secure signaling",
    );
  }
  await expect(connect({ ...session, expires_at: "invalid" })).rejects.toThrow(
    "expired",
  );
  await expect(
    connect({ ...session, expires_at: new Date(0).toISOString() }),
  ).rejects.toThrow("expired");
});

test("respects cancellation before capture", async () => {
  const signal = AbortSignal.abort(new Error("cancelled"));
  await expect(connect(session, { signal })).rejects.toThrow("cancelled");
});

test("rejects missing session data and expired ICE credentials before capture", async () => {
  await expect(connect({ success: true, data: null } as never)).rejects.toThrow(
    "Expected a browser session",
  );
  await expect(
    connect({
      ...session,
      ice: { ...session.ice, expires_at: new Date(0).toISOString() },
    }),
  ).rejects.toThrow("fresh session");
});

test("waits for both SDP and admission, then releases the microphone on hangup", async () => {
  const originals = new Map<string, PropertyDescriptor | undefined>();
  function install(name: string, value: unknown) {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  let stops = 0;
  const track = { enabled: true, stop: () => stops++ };
  const mic = { getAudioTracks: () => [track], getTracks: () => [track] };
  const answer = Promise.withResolvers<void>();
  const admitted = Promise.withResolvers<void>();
  class Peer {
    localDescription = { sdp: "a=candidate:example" };
    iceGatheringState = "complete";
    addTrack() {}
    createOffer() {}
    setLocalDescription() {}
    setRemoteDescription() {
      return answer.promise;
    }
    close() {}
  }
  class Socket {
    onopen!: () => void;
    onmessage!: (event: { data: string }) => void;
    constructor() {
      queueMicrotask(() => this.onopen());
    }
    send(payload: string) {
      expect(JSON.parse(payload)).toEqual({
        client_secret: session.client_secret,
        sdp: "a=candidate:example",
      });
      this.onmessage({
        data: JSON.stringify({ type: "answer", sdp: "answer" }),
      });
      this.onmessage({
        data: JSON.stringify({ type: "active", session_id: session.id }),
      });
      admitted.resolve();
    }
    close() {}
  }
  try {
    install("navigator", { mediaDevices: { getUserMedia: async () => mic } });
    install("RTCPeerConnection", Peer);
    install("MediaStream", class {});
    install("WebSocket", Socket);
    let connected = false;
    const pending = connect({ success: true, data: session }).then((call) => {
      connected = true;
      return call;
    });
    await admitted.promise;
    await Bun.sleep(0);
    expect(connected).toBe(false);
    answer.resolve();
    const call = await pending;
    expect(call.id).toBe(session.id);
    call.setMuted(true);
    expect(track.enabled).toBe(false);
    call.hangup();
    call.hangup();
    await call.closed;
    expect(stops).toBe(1);
  } finally {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
