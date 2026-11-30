// BEACON COMPUTING INITIATIVE
// Developer Seal: CJB-DEV-2026
// Script 58.5 | Private duplex relay | SHA-256: SHA256SUMS
import { timingSafeEqual } from "node:crypto";

const protocol = "bci-duplex-v1";
const tokens = { A: process.env.BCI_PEER_A_TOKEN || "", B: process.env.BCI_PEER_B_TOKEN || "" };
if (tokens.A.length < 32 || tokens.B.length < 32 || tokens.A === tokens.B) {
  throw new Error("Independent peer credentials of at least 32 characters required");
}
const port = Number(process.env.PORT || process.env.BCI_PORT || "10000");
const peers = new Map();
const reserved = new Set();
const FRAME_BYTES = 640; // 16 kHz, mono, signed little-endian PCM, 20 ms.
function equal(a, b) {
  const aa = Buffer.from(a), bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}
function other(role) { return role === "A" ? "B" : "A"; }
function notify(ws, body) {
  if (!ws) return;
  if (ws.send(JSON.stringify(body)) < 0) ws.close(1013, "backpressure");
}
const server = Bun.serve({
  hostname: "0.0.0.0", port,
  fetch(req, server) {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true, service: "BCIWhisper Duplex", protocol, frameBytes: FRAME_BYTES },
        { headers: { "Cache-Control": "no-store" } });
    }
    if (req.method !== "GET" || url.pathname !== "/v1/duplex") return new Response("not found", {status:404});
    const role = req.headers.get("x-bci-peer");
    const auth = req.headers.get("authorization") || "";
    if ((role !== "A" && role !== "B") || !auth.startsWith("Bearer ") || !equal(auth.slice(7), tokens[role])) {
      return new Response("unauthorized", {status:401});
    }
    if (reserved.has(role)) return new Response("peer occupied", {status:409});
    reserved.add(role);
    if (server.upgrade(req, { data: { role, window: Date.now(), frames: 0 } })) return;
    reserved.delete(role);
    return new Response("upgrade required", {status:400});
  },
  websocket: {
    maxPayloadLength: FRAME_BYTES,
    backpressureLimit: FRAME_BYTES * 8,
    closeOnBackpressureLimit: true,
    idleTimeout: 60,
    open(ws) {
      peers.set(ws.data.role, ws);
      const peer = peers.get(other(ws.data.role));
      notify(ws, {type:"ready", protocol, sampleRate:16000, channels:1, frameMs:20, peerConnected:!!peer});
      notify(peer, {type:"peer_connected"});
    },
    message(ws, message) {
      if (typeof message === "string" || message.byteLength !== FRAME_BYTES) {
        ws.close(1008, "invalid frame"); return;
      }
      const now = Date.now();
      if (now - ws.data.window >= 1000) { ws.data.window = now; ws.data.frames = 0; }
      if (++ws.data.frames > 80) { ws.close(1008, "frame rate exceeded"); return; }
      const peer = peers.get(other(ws.data.role));
      // Forward if and only if an authenticated opposite peer is connected.
      if (peer && peer.send(message) < 0) peer.close(1013, "backpressure");
    },
    close(ws) {
      if (peers.get(ws.data.role) !== ws) return;
      peers.delete(ws.data.role);
      reserved.delete(ws.data.role);
      notify(peers.get(other(ws.data.role)), {type:"peer_disconnected"});
    },
  },
});
console.log("BEACON COMPUTING INITIATIVE | CJB-DEV-2026 | duplex relay listening on " + server.port);
