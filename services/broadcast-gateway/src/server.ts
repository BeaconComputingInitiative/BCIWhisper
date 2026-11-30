#!/usr/bin/env bun
// BEACON COMPUTING INITIATIVE
// Developer Seal: CJB-DEV-2026
// Payload SHA-256 (all bytes after this header): 641164159de8b22eaa44eae29356f6f97eda226020d574219fb54b06efc95082
import { Database } from "bun:sqlite";
import { timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

const VERSION = "1.3.0";
const PROTOCOL = "bci-broadcast-v1";
// Configured public label, not a verified machine or network identifier.
const broadcasterName = (Bun.env.BCI_BROADCASTER_NAME || "Chance's computer BCI").trim().slice(0, 100) || "BCIWhisper publisher";
const androidName = (Bun.env.BCI_ANDROID_BROADCASTER_NAME || "Chance's Android BCI").trim().slice(0, 100) || "BCIWhisper Android";
const androidPublisherId = "bciwhisper-android";

const host = Bun.env.BCI_HOST || "127.0.0.1";
const port = Number.parseInt(Bun.env.BCI_PORT || "8766", 10);
const streamId = Bun.env.BCI_STREAM_ID || "bciwhisper-main";
const publisherToken = Bun.env.BCI_PUBLISHER_TOKEN || "";
const adminToken = Bun.env.BCI_ADMIN_TOKEN || "";
const publicBase = Bun.env.BCI_PUBLIC_BASE_URL || `http://${host}:${port}`;
const dbPath = resolve(Bun.env.BCI_DB_PATH || "./data/bci_gateway.db");

if (!publisherToken || !adminToken) {
  console.error("[BCI] FATAL: publisher/admin token missing");
  process.exit(2);
}
if (publisherToken === adminToken) {
  console.error("[BCI] FATAL: publisher/admin tokens must differ");
  process.exit(2);
}

mkdirSync(dirname(dbPath), { recursive: true });
const db = new Database(dbPath, { create: true });
db.run("PRAGMA journal_mode=WAL;");
db.run(`
CREATE TABLE IF NOT EXISTS gateway_events(
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 ts TEXT NOT NULL,
 type TEXT NOT NULL,
 detail TEXT NOT NULL
)`);

const qEvent = db.query(
  "INSERT INTO gateway_events(ts,type,detail) VALUES($ts,$type,$detail)"
);

function event(type: string, detail: unknown) {
  const ts = new Date().toISOString();
  const body = typeof detail === "string" ? detail : JSON.stringify(detail);
  qEvent.run({ $ts: ts, $type: type, $detail: body });
  console.log(`[BCI] ${ts} ${type} ${body}`);
}

function safe(a: string, b: string) {
  const aa = Buffer.from(a);
  const bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}

function bearer(req: Request) {
  const h = req.headers.get("authorization") || "";
  return h.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : "";
}

type PublisherCodec = "mp3" | "pcm_s16le";

type WSData = {
  role: "publisher";
  publisherId: string;
  hello: boolean;
  inputCodec: PublisherCodec | null;
};

const started = Date.now();
let publisher: ServerWebSocket<WSData> | null = null;
let streamLive = false;
let captionText = "";
let captionSequence = 0;
let captionUpdated = 0;
let lastAndroidSequence = -1;
let androidWindowStart = 0;
let androidWindowCount = 0;
let captionSession: string | null = null;
let captionEntries: {sequence:number; updated:number; text:string}[] = [];
function pruneCaptions(now = Date.now()) {
  captionEntries = captionEntries.filter(row => now - row.updated <= 90000).slice(-24);
  if (now - captionUpdated > 90000) captionText = "";
}
setInterval(() => pruneCaptions(), 1000);
let bytesReceived = 0;
let chunksReceived = 0;
let publisherInputCodec: PublisherCodec | null = null;

let metadata = {
  codec: "mp3",
  mimeType: "audio/mpeg",
  sampleRate: 44100,
  channels: 1,
  bitrateKbps: 128,
};

type Listener = {
  id: string;
  controller: ReadableStreamDefaultController<Uint8Array>;
};

const listeners = new Map<string, Listener>();

const buffer: Uint8Array[] = [];
let bufferBytes = 0;
const bufferLimit = 1024 * 1024;

let transcoder: ReturnType<typeof Bun.spawn> | null = null;

function pushBuffer(chunk: Uint8Array) {
  buffer.push(chunk);
  bufferBytes += chunk.byteLength;

  while (bufferBytes > bufferLimit && buffer.length > 1) {
    const old = buffer.shift();
    if (old) bufferBytes -= old.byteLength;
  }
}

function fanout(chunk: Uint8Array) {
  for (const [id, listener] of listeners) {
    try {
      listener.controller.enqueue(chunk);
    } catch {
      listeners.delete(id);
    }
  }
}

function stopTranscoder() {
  const proc = transcoder;
  transcoder = null;

  if (!proc) return;

  try {
    proc.stdin.end();
  } catch {}

  try {
    proc.kill();
  } catch {}
}

function startPcmTranscoder(
  sampleRate: number,
  channels: number,
  bitrateKbps: number
) {
  stopTranscoder();

  const ffmpeg = Bun.which("ffmpeg");
  if (!ffmpeg) {
    throw new Error("ffmpeg is required for pcm_s16le mobile publishing");
  }

  const proc = Bun.spawn(
    [
      ffmpeg,
      "-hide_banner",
      "-loglevel", "error",
      "-f", "s16le",
      "-ar", String(sampleRate),
      "-ac", String(channels),
      "-i", "pipe:0",
      "-vn",
      "-c:a", "libmp3lame",
      "-b:a", `${bitrateKbps}k`,
      "-f", "mp3",
      "pipe:1",
    ],
    {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    }
  );

  transcoder = proc;

  void (async () => {
    const reader = proc.stdout.getReader();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.byteLength) continue;

        if (transcoder !== proc || !publisher) break;
        streamLive = true;
        pushBuffer(value);
        fanout(value);
      }
    } catch (err) {
      event("transcoder_stdout_error", {
        error: String(err),
      });
    }
  })();

  void (async () => {
    const reader = proc.stderr.getReader();
    const decoder = new TextDecoder();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.byteLength) continue;

        const line = decoder.decode(value).trim();
        if (line) {
          event("transcoder_stderr", line);
        }
      }
    } catch {}
  })();

  event("transcoder_started", {
    inputCodec: "pcm_s16le",
    outputCodec: "mp3",
    sampleRate,
    channels,
    bitrateKbps,
  });
}

const playerHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>BCI StreamPlayer | Live Console</title>
<style>
:root{color-scheme:dark;--cyan:#6df4ed;--pink:#ee789d;--muted:#a1b2bf;--line:#253844;--bg:#080e15}*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at 12% 0,#321427 0,transparent 44%),radial-gradient(ellipse at 90% 15%,#10353b 0,transparent 39%),#060a10;color:#e6f0f4;font:15px system-ui,sans-serif;min-height:100vh}main{max-width:1180px;margin:auto;padding:clamp(16px,4vw,48px)}.mono,.eyebrow,.badge,.stamp{font-family:ui-monospace,SFMono-Regular,monospace;letter-spacing:.09em}.eyebrow{font-size:.72rem;color:var(--pink);font-weight:700}header{display:flex;align-items:center;justify-content:space-between;gap:12px;border-bottom:1px solid var(--line);padding-bottom:20px}.brandmark{display:inline-grid;place-items:center;width:38px;height:38px;border:1px solid var(--cyan);color:var(--cyan);border-radius:10px;margin-right:12px;font-weight:bold;box-shadow:0 0 20px #6df4ed26}.brand{display:flex;align-items:center}h1{font-size:clamp(1.9rem,5vw,3.4rem);line-height:1;margin:12px 0;font-weight:750;letter-spacing:-.055em}h2{font-size:1rem;margin:0;letter-spacing:.08em}.muted{color:var(--muted);font-size:.84rem}.badge{display:inline-flex;align-items:center;gap:8px;padding:9px 13px;border:1px solid #425460;border-radius:99px;color:var(--muted);font-size:.74rem;white-space:nowrap}.dot{height:9px;width:9px;border-radius:50%;background:currentColor}.live .badge,.badge.live{color:var(--cyan);border-color:#32776d;background:#0c2c2b}.badge.live .dot{animation:pulse 1.6s ease-in-out infinite}@keyframes pulse{50%{box-shadow:0 0 0 7px #6df4ed25}}.grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.55fr);gap:16px;margin-top:24px}.panel{min-width:0;background:linear-gradient(150deg,#101b25,#0a1018);border:1px solid var(--line);border-radius:18px;padding:22px;box-shadow:0 18px 50px #0004}.row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}.device{font-size:clamp(1.45rem,4vw,2.25rem);font-weight:700;letter-spacing:-.04em;overflow-wrap:anywhere;margin:18px 0 6px}.metrics{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px;margin:20px 0}.metric{background:#080f16;border:1px solid #24323e;border-radius:10px;padding:12px}.metric strong{display:block;font-size:1.15rem;color:var(--cyan);margin-top:7px}.metric span{font-size:.68rem;color:var(--muted);letter-spacing:.08em}.signal{height:38px;display:flex;gap:5px;align-items:center;justify-content:center;background:#080e15;border-radius:8px;margin:14px 0}.signal i{width:5px;height:var(--h);background:#32434b;border-radius:4px}.signal.playing i{background:var(--cyan);animation:signal 1.2s ease-in-out infinite alternate;animation-delay:var(--d)}@keyframes signal{to{transform:scaleY(.35);opacity:.5}}audio{width:100%;margin:8px 0 14px}button{border:1px solid #40616a;background:#12262e;color:var(--cyan);border-radius:8px;padding:10px 14px;font:600 .85rem system-ui;cursor:pointer}button:disabled{opacity:.45;cursor:default}button:focus-visible{outline:2px solid var(--cyan);outline-offset:3px}.feed{height:clamp(270px,49vh,510px);overflow-y:auto;overscroll-behavior:contain;margin:20px 0 10px;border:1px solid #24323e;border-radius:12px;background:#070e15;scrollbar-color:#43616c #080e15}.entry{padding:15px 17px;border-bottom:1px solid #1f303b;display:grid;grid-template-columns:76px minmax(0,1fr);gap:12px;align-items:start}.entry:last-child{border-left:3px solid var(--cyan);background:#102226}.stamp{font-size:.72rem;color:var(--cyan);margin-top:5px}.entry p{margin:0;font-size:clamp(1rem,2vw,1.23rem);line-height:1.5;overflow-wrap:anywhere;white-space:pre-wrap}.empty{padding:26px;color:var(--muted);line-height:1.6}.footer{margin-top:24px;border-top:1px solid var(--line);padding-top:14px;display:flex;justify-content:space-between;gap:14px;flex-wrap:wrap}.accent{color:var(--cyan)}@media(max-width:760px){.grid{grid-template-columns:1fr}.entry{grid-template-columns:1fr;gap:4px}header{align-items:flex-start}}@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;scroll-behavior:auto!important}}
.header-actions{display:flex;align-items:center;justify-content:flex-end;gap:10px;flex-wrap:wrap}.site-link{display:inline-flex;align-items:center;gap:7px;padding:9px 13px;border:1px solid #78435b;border-radius:9px;background:#311626;color:#f8b4cb;font-size:.8rem;font-weight:700;text-decoration:none;white-space:nowrap}.site-link:hover{border-color:var(--pink);background:#482039;color:#fff}.site-link:focus-visible{outline:2px solid var(--cyan);outline-offset:3px}@media(max-width:540px){header{flex-wrap:wrap}.header-actions{justify-content:flex-start}}</style></head><body><main>
<header><div class="brand"><span class="brandmark" aria-hidden="true">BCI</span><div><div class="eyebrow">BEACON COMPUTING INITIATIVE</div><div class="muted">AUDIO INTELLIGENCE / BROADCAST SYSTEM</div></div></div><div class="header-actions"><a class="site-link" href="https://beaconcomputinginitiative.com/" target="_blank" rel="noopener noreferrer">Explore BCI <span aria-hidden="true">↗</span></a><span class="badge" id="status"><span class="dot"></span><span id="status-text">CONNECTING</span></span></div></header>
<div style="margin-top:26px"><div class="eyebrow">CHANNEL 01 / STREAM CONSOLE</div><h1>StreamPlayer<span class="accent">.</span></h1><div class="muted">Live audio &amp; neural transcription</div></div>
<div class="grid"><section class="panel" aria-labelledby="source-title"><div class="eyebrow" id="source-title">01 / BROADCAST SOURCE</div><div class="device" id="device">Waiting for source</div><div id="source-info" class="muted">Connecting to gateway…</div>
<div class="metrics"><div class="metric"><span>LISTENERS</span><strong id="listeners">—</strong></div><div class="metric"><span>FORMAT</span><strong id="format">—</strong></div><div class="metric"><span>SAMPLE RATE</span><strong id="rate">—</strong></div><div class="metric"><span>BITRATE</span><strong id="bitrate">—</strong></div></div><h2>LIVE AUDIO</h2><div id="signal" class="signal" aria-hidden="true"><i style="--h:10px;--d:0s"></i><i style="--h:20px;--d:.3s"></i><i style="--h:30px;--d:.6s"></i><i style="--h:17px;--d:.2s"></i><i style="--h:34px;--d:.7s"></i><i style="--h:23px;--d:.4s"></i><i style="--h:13px;--d:.1s"></i></div><div class="muted" id="audio-state">Playback idle · decorative signal</div><audio id="audio" controls preload="none" src="/live/${streamId}"></audio><button id="reload" disabled>Reconnect audio</button></section>
<section class="panel" aria-labelledby="caption-title"><div class="row"><div><div class="eyebrow">02 / NEURAL TEXT STREAM</div><h2 id="caption-title" style="margin-top:8px">LIVE CAPTION FEED</h2></div><span class="badge" id="caption-status">WAITING</span></div><div class="feed" id="feed" role="log" aria-live="polite" aria-relevant="additions" tabindex="0" aria-label="Rolling live captions"><div class="empty">Waiting for shared captions from the broadcaster.</div></div><div class="row"><span class="muted" id="feed-info">No recent captions</span><button id="follow" aria-pressed="true">Auto-follow: ON</button></div><p class="muted">Recent captions only. Time labels indicate gateway receipt, not exact audio timing. Transcription can be delayed or inaccurate.</p></section></div>
<footer class="footer muted"><span class="mono">DEVELOPER SEAL / CJB-DEV-2026</span><span>Passive audio &amp; caption receiver · No remote microphone control</span></footer></main>
<script>
const el=id=>document.getElementById(id);let session=null,shown=new Map(),following=true;
const feed=el('feed'),audio=el('audio');
function clearFeed(message){shown.clear();feed.replaceChildren();const p=document.createElement('div');p.className='empty';p.textContent=message;feed.append(p);el('feed-info').textContent='No recent captions';}
function setCaptionStatus(value){el('caption-status').textContent=value;el('caption-status').classList.toggle('live',value==='RECEIVING');}
function reset(message,state){session=null;el('status-text').textContent=state;el('status').classList.remove('live');el('device').textContent='No active broadcaster';el('source-info').textContent=message;for(const id of ['listeners','format','rate','bitrate'])el(id).textContent='—';el('reload').disabled=true;clearFeed(message);setCaptionStatus(state);}
function render(rows){const valid=rows.filter(r=>Number.isSafeInteger(r.sequence)&&Number.isFinite(r.updated)&&typeof r.text==='string'&&r.text.trim()).slice(-24);const keys=new Set(valid.map(r=>r.sequence));for(const [key,node] of shown){if(!keys.has(key)){node.remove();shown.delete(key);}}if(!valid.length){if(shown.size===0&&(!feed.firstChild||!feed.firstChild.classList.contains('empty')))clearFeed('Waiting for recent shared speech.');el('feed-info').textContent='No recent captions';return;}const empty=feed.querySelector('.empty');if(empty)empty.remove();let added=false;for(const r of valid){if(shown.has(r.sequence))continue;const item=document.createElement('div');item.className='entry';const time=document.createElement('time');time.className='stamp';time.dateTime=new Date(r.updated).toISOString();time.textContent=new Date(r.updated).toLocaleTimeString([], {hour12:false,hour:'2-digit',minute:'2-digit',second:'2-digit'});const p=document.createElement('p');p.textContent=r.text;item.append(time,p);feed.append(item);shown.set(r.sequence,item);added=true;}el('feed-info').textContent=valid.length+' recent segment(s) · rolling 90 s';if(added&&following)feed.scrollTop=feed.scrollHeight;}
el('follow').addEventListener('click',()=>{following=!following;el('follow').textContent='Auto-follow: '+(following?'ON':'OFF');el('follow').setAttribute('aria-pressed',String(following));if(following)feed.scrollTop=feed.scrollHeight;});
function playback(on){el('signal').classList.toggle('playing',on);el('audio-state').textContent=on?'Playing · decorative signal':'Playback idle · decorative signal';}audio.addEventListener('playing',()=>playback(true));for(const event of ['pause','waiting','ended','error','stalled'])audio.addEventListener(event,()=>playback(false));el('reload').addEventListener('click',()=>{audio.load();audio.play().catch(()=>{el('audio-state').textContent='Playback could not start. Use the audio controls to retry.';});});
async function json(path){const r=await fetch(path,{cache:'no-store',signal:AbortSignal.timeout(5000)});if(!r.ok)throw Error('HTTP '+r.status);return r.json();}
async function tick(){try{const j=await json('/api/v1/status'),s=j.stream;if(!s||!s.live){reset('Waiting for an active broadcast.','OFFLINE');return;}if(session!==s.captionSession){session=s.captionSession;clearFeed('Waiting for recent shared speech.');}el('status-text').textContent='LIVE';el('status').classList.add('live');el('device').textContent=s.broadcasterName||'BCIWhisper publisher';el('source-info').textContent='Authenticated broadcast · configured source label';el('listeners').textContent=s.listeners;el('format').textContent=String(s.codec).toUpperCase();el('rate').textContent=s.sampleRate+' Hz';el('bitrate').textContent=s.bitrateKbps+' kbps';el('reload').disabled=false;try{const c=await json('/api/v1/captions');if(!c.live||c.session!==session||!Array.isArray(c.entries)){clearFeed('Waiting for matching broadcast captions.');setCaptionStatus('WAITING');return;}render(c.entries);setCaptionStatus(c.entries.length?'RECEIVING':'WAITING');}catch{clearFeed('Caption service unavailable. Audio can continue.');setCaptionStatus('UNAVAILABLE');}}catch{reset('Gateway connection interrupted. Retrying…','RECONNECTING');}finally{setTimeout(tick,1000);}}tick();
</script></body></html>`;

const server = Bun.serve<WSData>({
  hostname: host,
  port,
  idleTimeout: 30,

  fetch(req, server) {
    const u = new URL(req.url);

    if (u.pathname === "/health") {
      return Response.json({
        ok: true,
        service: "BCI Broadcast Gateway",
        version: VERSION,
        uptimeSeconds: Math.floor((Date.now() - started) / 1000),
      });
    }

    if (u.pathname === "/api/v1/status") {
      return Response.json({
        service: "BCI Broadcast Gateway",
        version: VERSION,
        stream: {
          id: streamId,
          live: streamLive && !!publisher,
          broadcasterName: streamLive && publisher?.data.hello ? (publisher.data.publisherId === androidPublisherId ? androidName : broadcasterName) : null,
          captionSession: streamLive && publisher ? captionSession : null,
          listeners: listeners.size,
          publisherInputCodec,
          ...metadata,
        },
        playerUrl: `${publicBase.replace(/\/$/, "")}/player`,
      }, {headers:{"Cache-Control":"no-store"}});
    }

    if (u.pathname === "/api/v1/captions" && req.method === "GET") {
      const live = streamLive && !!publisher && !!publisher.data.hello;
      const fresh = live && Date.now() - captionUpdated <= 20000;
      pruneCaptions();
      return Response.json({live, text: fresh ? captionText : "", sequence: captionSequence, updated: fresh ? captionUpdated : 0, session: live ? captionSession : null, entries: live ? captionEntries : []}, {headers:{"Cache-Control":"no-store"}});
    }

    if (u.pathname === "/player") {
      return new Response(playerHtml, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    if (u.pathname === `/live/${streamId}`) {
      if (!streamLive || !publisher) {
        return Response.json(
          { error: "stream_offline" },
          { status: 503 }
        );
      }

      server.timeout(req, 0);
      const id = crypto.randomUUID();

      const rs = new ReadableStream<Uint8Array>({
        start(controller) {
          listeners.set(id, {
            id,
            controller,
          });

          for (const chunk of buffer) {
            controller.enqueue(chunk);
          }

          event("listener_connected", {
            id,
            count: listeners.size,
          });
        },

        cancel() {
          listeners.delete(id);
          event("listener_disconnected", {
            id,
            count: listeners.size,
          });
        },
      });

      return new Response(rs, {
        headers: {
          "Content-Type": metadata.mimeType,
          "Cache-Control": "no-store",
        },
      });
    }

    if (u.pathname === `/api/v1/publish/${streamId}`) {
      if (!safe(bearer(req), publisherToken)) {
        return new Response(
          "unauthorized",
          { status: 401 }
        );
      }

      if (publisher) {
        return new Response(
          "publisher already connected",
          { status: 409 }
        );
      }

      const upgraded = server.upgrade(req, {
        data: {
          role: "publisher",
          publisherId:
            req.headers.get("x-bci-publisher-id") ||
            "bciwhisper-desktop",
          hello: false,
          inputCodec: null,
        },
      });

      return upgraded
        ? undefined
        : new Response(
            "upgrade failed",
            { status: 400 }
          );
    }

    if (u.pathname === "/api/v1/admin/status") {
      if (!safe(bearer(req), adminToken)) {
        return new Response(
          "unauthorized",
          { status: 401 }
        );
      }

      return Response.json({
        server: {
          online: true,
          uptimeSeconds:
            Math.floor((Date.now() - started) / 1000),
        },
        publisher: {
          connected: Boolean(publisher),
          inputCodec: publisherInputCodec,
        },
        stream: {
          live: streamLive,
          bytesReceived,
          chunksReceived,
          bufferBytes,
          listeners: listeners.size,
        },
      });
    }

    return new Response(
      "not found",
      { status: 404 }
    );
  },

  websocket: {
    data: {} as WSData,
    maxPayloadLength: 1024 * 1024,

    open(ws) {
      if (publisher && publisher !== ws) { ws.close(1008, "publisher_already_connected"); return; }
      publisher = ws;
      captionSession = crypto.randomUUID(); captionEntries = [];
      lastAndroidSequence = -1; androidWindowStart = 0; androidWindowCount = 0;
      captionText = ""; captionSequence = 0; captionUpdated = 0;
      publisherInputCodec = null;
      streamLive = false;
      buffer.length = 0;
      bufferBytes = 0;

      event("publisher_connected", {
        publisherId: ws.data.publisherId,
      });
    },

    message(ws, message) {
      if (publisher !== ws) return;
      if (typeof message === "string") {
        let body: any;

        try {
          body = JSON.parse(message);
        } catch {
          ws.close(1003, "invalid_json");
          return;
        }

        if (!body || typeof body !== "object") { ws.close(1003, "invalid_json"); return; }
        // Native Android sends final transcript segments; desktop sends captions.
        // Accept if and only if the current authenticated Android publisher completed hello.
        if (body.type === "transcript") {
          const now = Date.now();
          if (publisher === ws && ws.data.hello && ws.data.publisherId === androidPublisherId &&
              body.final === true && Number.isSafeInteger(body.sequence) && body.sequence >= 0 &&
              body.sequence > lastAndroidSequence && typeof body.text === "string" &&
              body.text.length <= 1000 && body.text.trim()) {
            if (now - androidWindowStart >= 1000) { androidWindowStart = now; androidWindowCount = 0; }
            if (androidWindowCount < 12) {
              androidWindowCount++;
              lastAndroidSequence = body.sequence;
              captionText = body.text.trim();
              captionSequence++;
              captionUpdated = now;
              captionEntries.push({sequence:captionSequence, updated:captionUpdated, text:captionText});
              pruneCaptions(now);
            }
          }
          return;
        }
        if (body.type === "caption") {
          // Accept if and only if the authenticated current publisher completed hello.
          if (publisher === ws && ws.data.hello && typeof body.text === "string" && body.text.length <= 1000 && Date.now() - captionUpdated >= 500) {
            captionText = body.text.trim();
            captionSequence += 1;
            captionUpdated = Date.now();
            if (captionText) {
              captionEntries.push({sequence:captionSequence, updated:captionUpdated, text:captionText});
              pruneCaptions(captionUpdated);
            }
          }
          return;
        }
        if (body.type === "heartbeat") {
          return;
        }

        if (body.type === "hello") {
          if (ws.data.hello) { ws.close(1008, "duplicate_hello"); return; }
          const codec = String(
            body.codec || ""
          ).toLowerCase() as PublisherCodec;

          if (
            body.protocol !== PROTOCOL ||
            (codec !== "mp3" &&
              codec !== "pcm_s16le")
          ) {
            ws.close(
              1008,
              "protocol_or_codec_mismatch"
            );
            return;
          }

          const sampleRate =
            Number(body.sampleRate) || 44100;
          const channels =
            Number(body.channels) || 1;
          const bitrateKbps =
            Number(body.bitrateKbps) || 128;

          if (
            sampleRate < 8000 ||
            sampleRate > 192000 ||
            channels < 1 ||
            channels > 2 ||
            bitrateKbps < 32 ||
            bitrateKbps > 320
          ) {
            ws.close(
              1008,
              "invalid_audio_parameters"
            );
            return;
          }

          ws.data.inputCodec = codec;
          publisherInputCodec = codec;

          metadata = {
            codec: "mp3",
            mimeType: "audio/mpeg",
            sampleRate,
            channels,
            bitrateKbps,
          };

          if (codec === "pcm_s16le") {
            try {
              startPcmTranscoder(
                sampleRate,
                channels,
                bitrateKbps
              );
            } catch (err) {
              event(
                "transcoder_start_failed",
                { error: String(err) }
              );
              ws.close(
                1011,
                "transcoder_unavailable"
              );
              return;
            }
          } else {
            stopTranscoder();
          }

          ws.data.hello = true;

          ws.send(
            JSON.stringify({
              type: "hello_ack",
              protocol: PROTOCOL,
              streamId,
              inputCodec: codec,
              outputCodec: "mp3",
            })
          );

          event("publisher_hello", {
            inputCodec: codec,
            ...metadata,
          });

          return;
        }

        return;
      }

      if (!ws.data.hello) {
        ws.close(
          1008,
          "hello_required"
        );
        return;
      }

      const chunk =
        message instanceof ArrayBuffer
          ? new Uint8Array(
              message.slice(0)
            )
          : Uint8Array.from(message);

      if (!chunk.byteLength) {
        return;
      }

      bytesReceived += chunk.byteLength;
      chunksReceived += 1;

      if (ws.data.inputCodec === "pcm_s16le") {
        const proc = transcoder;

        if (!proc) {
          ws.close(
            1011,
            "transcoder_missing"
          );
          return;
        }

        try {
          proc.stdin.write(chunk);
        } catch (err) {
          event(
            "transcoder_stdin_error",
            { error: String(err) }
          );
          ws.close(
            1011,
            "transcoder_write_failed"
          );
        }

        return;
      }

      streamLive = true;
      pushBuffer(chunk);
      fanout(chunk);
    },

    close(ws, code, reason) {
      if (publisher !== ws) return;
      publisher = null;

      publisherInputCodec = null;
      streamLive = false;
      captionSession = null; captionEntries = [];
      captionText = ""; captionSequence = 0; captionUpdated = 0;
      stopTranscoder();

      for (const [, listener] of listeners) {
        try {
          listener.controller.close();
        } catch {}
      }

      listeners.clear();

      event("publisher_disconnected", {
        code,
        reason: String(reason || ""),
      });
    },
  },
});

console.log("==============================================================================");
console.log("BEACON COMPUTING INITIATIVE");
console.log(`BCI Broadcast Gateway v${VERSION}`);
console.log("Developer's Seal: Chance Joaquin Boone / Beacon Computing Initiative");
console.log("==============================================================================");
console.log(`[BCI] Listening: ${server.url}`);
console.log(`[BCI] Stream ID: ${streamId}`);
console.log(`[BCI] Player: ${publicBase.replace(/\/$/, "")}/player`);

event("gateway_started", {
  host,
  port,
  streamId,
});
