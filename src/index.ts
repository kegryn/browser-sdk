/** The data field returned by POST /v1/webrtc/sessions. */
export interface BrowserSession {
  id: string;
  client_secret: string;
  expires_at: string;
  signaling_url: string;
  ice: { ice_servers: RTCIceServer[]; expires_at: string };
}

/** The complete 201 response from POST /v1/webrtc/sessions. */
export interface BrowserSessionResponse {
  success: true;
  data: BrowserSession;
}

export interface BrowserCall {
  readonly id: string;
  readonly closed: Promise<void>;
  readonly remoteStream: MediaStream;
  setMuted(muted: boolean): void;
  getStats(): Promise<RTCStatsReport>;
  hangup(): void;
}

export interface CallOptions {
  signal?: AbortSignal;
  iceTransportPolicy?: RTCIceTransportPolicy;
}

/** Acquire the microphone, exchange one complete SDP offer and wait for admission. */
export async function connect(
  input: BrowserSession | BrowserSessionResponse,
  options: CallOptions = {},
): Promise<BrowserCall> {
  const { signal, iceTransportPolicy } = options;
  signal?.throwIfAborted();
  const candidate =
    input && typeof input === "object" && "success" in input
      ? input.success === true
        ? input.data
        : undefined
      : input;
  if (
    !candidate?.id ||
    !candidate.client_secret ||
    !Array.isArray(candidate.ice?.ice_servers)
  ) {
    throw new Error("Expected a browser session from POST /v1/webrtc/sessions");
  }
  const session = candidate;
  const expires = Date.parse(session.expires_at);
  const iceExpires = Date.parse(session.ice.expires_at);
  if (!(expires > Date.now() && iceExpires > Date.now())) {
    throw new Error(
      "Invalid or expired browser session. Request a fresh session.",
    );
  }
  let url: URL;
  try {
    url = new URL(session.signaling_url);
  } catch {
    throw new Error("Expected a secure signaling URL");
  }
  if (
    url.protocol !== "wss:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Expected a secure signaling URL");
  }
  if (!globalThis.navigator?.mediaDevices?.getUserMedia) {
    throw new Error(
      "Microphone access unavailable. Open the calling page over HTTPS.",
    );
  }

  const pc = new RTCPeerConnection({
    iceServers: session.ice.ice_servers,
    iceTransportPolicy,
  });
  const remoteStream = new MediaStream();
  let mic: MediaStream | undefined;
  let socket: WebSocket | undefined;
  let ended = false;
  let active = false;
  let finish!: () => void;
  const closed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let fail!: (error: unknown) => void;
  const failure = new Promise<never>((_, reject) => {
    fail = reject;
  });
  const abort = () => end(signal?.reason);
  const timeout = setTimeout(
    () => end(new Error("Call setup timed out")),
    45000,
  );

  function end(error: unknown = new Error("Call ended during setup")) {
    if (ended) return;
    ended = true;
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
    for (const track of mic?.getTracks() ?? []) track.stop();
    pc.close();
    socket?.close();
    finish();
    if (!active) fail(error);
  }

  signal?.addEventListener("abort", abort, { once: true });
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "failed" || pc.connectionState === "closed")
      end();
  };
  pc.ontrack = ({ track }) => remoteStream.addTrack(track);

  async function start(): Promise<BrowserCall> {
    mic = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (ended) {
      for (const track of mic.getTracks()) track.stop();
      throw new Error("Call cancelled");
    }
    const track = mic.getAudioTracks()[0];
    track.onended = () => end();
    pc.addTrack(track, mic);
    await pc.setLocalDescription(await pc.createOffer());
    if (pc.iceGatheringState !== "complete") {
      await Promise.race([
        closed,
        new Promise<void>((resolve) => {
          pc.onicegatheringstatechange = () => {
            if (pc.iceGatheringState === "complete") resolve();
          };
        }),
      ]);
    }
    if (ended || Date.now() >= expires)
      throw new Error("Session expired during setup");
    if (!pc.localDescription?.sdp.includes("a=candidate:"))
      throw new Error("No ICE candidates available");

    await Promise.race([
      closed,
      new Promise<void>((resolve) => {
        const ws = new WebSocket(url);
        socket = ws;
        ws.onopen = () => {
          if (!ended)
            ws.send(
              JSON.stringify({
                client_secret: session.client_secret,
                sdp: pc.localDescription?.sdp,
              }),
            );
        };
        ws.onerror = () => end(new Error("Signaling failed"));
        ws.onclose = () => end();
        let answer: Promise<void> | undefined;
        ws.onmessage = async ({ data }) => {
          if (ended) return;
          try {
            const msg = JSON.parse(data);
            if (
              !answer &&
              msg.type === "answer" &&
              typeof msg.sdp === "string"
            ) {
              answer = pc.setRemoteDescription({
                type: "answer",
                sdp: msg.sdp,
              });
              await answer;
            } else if (
              answer &&
              msg.type === "active" &&
              msg.session_id === session.id
            ) {
              // Admission can arrive while the browser is applying the SDP.
              await answer;
              resolve();
            } else {
              end(new Error("Unexpected signaling response"));
            }
          } catch (error) {
            end(error);
          }
        };
      }),
    ]);
    if (ended) throw new Error("Session closed");
    clearTimeout(timeout);
    active = true;
    return {
      id: session.id,
      closed,
      remoteStream,
      setMuted(muted) {
        track.enabled = !muted;
      },
      getStats: () => pc.getStats(),
      hangup: () => end(),
    };
  }
  try {
    return await Promise.race([failure, start()]);
  } catch (error) {
    end(error);
    throw error;
  }
}
