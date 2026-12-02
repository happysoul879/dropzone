import React, { useEffect, useRef, useState } from "react";
import { createClient } from "@supabase/supabase-js";
import { Copy, Laptop, Smartphone, Wifi, WifiOff, Send, X, CheckCircle2, Link2, RefreshCw } from "lucide-react";

const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL;
const SUPABASE_KEY = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;
const supabase = SUPABASE_URL && SUPABASE_KEY ? createClient(SUPABASE_URL, SUPABASE_KEY) : null;
const CHUNK_SIZE = 16 * 1024;
const makeCode = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), n => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[n % 32]).join("");
const deviceId = () => {
  let id = sessionStorage.getItem("dropzone-device-id");
  if (!id) { id = crypto.randomUUID(); sessionStorage.setItem("dropzone-device-id", id); }
  return id;
};

export default function DeviceShare() {
  const [roomCode, setRoomCode] = useState("");
  const [entryCode, setEntryCode] = useState("");
  const [deviceName, setDeviceName] = useState(() => /iPhone|Android|Mobile/i.test(navigator.userAgent) ? "My phone" : "My computer");
  const [devices, setDevices] = useState([]);
  const [connected, setConnected] = useState(false);
  const [joining, setJoining] = useState(false);
  const [message, setMessage] = useState("");
  const [incoming, setIncoming] = useState(null);
  const [transfer, setTransfer] = useState(null);
  const [copied, setCopied] = useState(false);
  const [discoverable, setDiscoverable] = useState(false);
  const channelRef = useRef(null);
  const peersRef = useRef(new Map());
  const iceQueue = useRef(new Map());
  const incomingChunks = useRef([]);
  const incomingMeta = useRef(null);
  const pendingOffer = useRef(null);
  const idRef = useRef(deviceId());
  const pickerRef = useRef(null);

  const publish = async (to, signal) => {
    if (!channelRef.current) return;
    await channelRef.current.send({ type: "broadcast", event: "signal", payload: { from: idRef.current, to, signal } });
  };

  const closePeer = (id) => {
    const pc = peersRef.current.get(id);
    if (pc) { pc.close(); peersRef.current.delete(id); }
  };

  const handleDataChannel = (dc, peer) => {
    dc.binaryType = "arraybuffer";
    dc.onmessage = (event) => {
      if (typeof event.data === "string") {
        if (event.data === "__DROPZONE_END__") {
          const meta = incomingMeta.current;
          if (meta) {
            const blob = new Blob(incomingChunks.current, { type: meta.type || "application/octet-stream" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url; a.download = meta.name || "dropzone-file"; a.click();
            setTimeout(() => URL.revokeObjectURL(url), 60000);
            setTransfer({ direction: "received", name: meta.name, progress: 100, done: true });
          }
          incomingChunks.current = []; incomingMeta.current = null;
          return;
        }
        try {
          const data = JSON.parse(event.data);
          if (data.kind === "file") {
            incomingMeta.current = data;
            incomingChunks.current = [];
            setTransfer({ direction: "received", name: data.name, progress: 0, done: false });
          }
        } catch { /* Ignore non-metadata text frames. */ }
      } else {
        incomingChunks.current.push(event.data);
        const received = incomingChunks.current.reduce((sum, part) => sum + part.byteLength, 0);
        if (incomingMeta.current?.size) setTransfer({ direction: "received", name: incomingMeta.current.name, progress: Math.min(99, Math.round(received / incomingMeta.current.size * 100)), done: false });
      }
    };
    dc.onclose = () => setMessage("Device connection closed.");
  };

  const createPeer = async (peerId, initiator) => {
    closePeer(peerId);
    setMessage("Preparing secure connection…");
    const response = await fetch("/api/turn");
    const credentials = await response.json();
    if (!response.ok || !Array.isArray(credentials.iceServers)) {
      throw new Error(credentials.error || "Could not prepare the relay connection.");
    }
    const iceServers = credentials.iceServers.map(server => ({
      ...server,
      urls: Array.isArray(server.urls) ? server.urls.filter(url => !/:(53)(\\?|$)/.test(url)) : server.urls
    }));
    const pc = new RTCPeerConnection({ iceServers, iceCandidatePoolSize: 4 });
    peersRef.current.set(peerId, pc);
    pc.onicecandidate = (event) => {
      if (event.candidate) publish(peerId, { type: "ice", candidate: event.candidate });
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "connected") setMessage("Device connection established (direct or secure relay).");
      if (["failed", "disconnected"].includes(pc.connectionState)) setMessage("Connection interrupted. Try reconnecting both devices.");
    };
    if (initiator) {
      const dc = pc.createDataChannel("dropzone-file", { ordered: true });
      pc.__dropzoneChannel = dc;
      handleDataChannel(dc, peerId);
    } else {
      pc.ondatachannel = (event) => handleDataChannel(event.channel, peerId);
    }
    return pc;
  };

  const handleSignal = async ({ from, to, signal }) => {
    if (to !== idRef.current || !signal) return;
    try {
      if (signal.type === "offer") {
        pendingOffer.current = { from, description: signal.description, file: signal.file };
        setIncoming({ from, file: signal.file });
      } else if (signal.type === "answer") {
        const pc = peersRef.current.get(from);
        if (pc) {
          await pc.setRemoteDescription(signal.description);
          const queued = iceQueue.current.get(from) || [];
          for (const candidate of queued) await pc.addIceCandidate(candidate);
          iceQueue.current.delete(from);
        }
      } else if (signal.type === "ice") {
        const pc = peersRef.current.get(from);
        if (pc && pc.remoteDescription) await pc.addIceCandidate(signal.candidate);
        else iceQueue.current.set(from, [...(iceQueue.current.get(from) || []), signal.candidate]);
      } else if (signal.type === "reject") {
        setMessage("The other device declined the file.");
        closePeer(from);
      }
    } catch (error) {
      setMessage(error.message || "A connection error occurred.");
    }
  };

  const enableDiscovery = async () => {
    if (!supabase) { setMessage("Supabase is not configured. Check the Vercel environment variables."); return; }
    if (channelRef.current) await supabase.removeChannel(channelRef.current);
    setDevices([]);
    setMessage("Turning on automatic discovery…");
    const channel = supabase.channel("dropzone-global-discovery-v1", {
      config: { presence: { key: idRef.current }, broadcast: { self: false } }
    });
    channel
      .on("presence", { event: "sync" }, () => {
        const state = channel.presenceState();
        const list = Object.values(state).flat().filter(item => item.id !== idRef.current);
        setDevices(list);
      })
      .on("broadcast", { event: "signal" }, ({ payload }) => handleSignal(payload))
      .subscribe(async status => {
        if (status === "SUBSCRIBED") {
          channelRef.current = channel;
          await channel.track({ id: idRef.current, name: deviceName.slice(0, 28), kind: /phone|mobile/i.test(deviceName) ? "phone" : "computer", joinedAt: Date.now() });
          setDiscoverable(true);
          setMessage("Automatic discovery is on. Other discoverable DROPZONE devices can now see this device.");
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          setDiscoverable(false);
          setMessage("Could not start automatic discovery. Check your internet and try again.");
        }
      });
  };

  const disableDiscovery = async () => {
    if (channelRef.current && supabase) await supabase.removeChannel(channelRef.current);
    channelRef.current = null;
    setDiscoverable(false);
    setDevices([]);
    setMessage("Automatic discovery is off. Your device is no longer listed.");
  };
  const joinRoom = async (code) => {
    if (!supabase) { setMessage("Supabase is not configured. Check the Vercel environment variables."); return; }
    const normalized = code.replace(/[^A-Z0-9]/gi, "").toUpperCase();
    if (normalized.length !== 12) { setMessage("Enter the complete 12-character room code."); return; }
    setJoining(true); setMessage(""); setDevices([]);
    try {
      if (channelRef.current) await supabase.removeChannel(channelRef.current);
      setDiscoverable(false);
      const channel = supabase.channel("dropzone-room-" + normalized, {
        config: { presence: { key: idRef.current }, broadcast: { self: false } }
      });
      channel
        .on("presence", { event: "sync" }, () => {
          const state = channel.presenceState();
          const list = Object.values(state).flat().filter(item => item.id !== idRef.current);
          setDevices(list);
        })
        .on("broadcast", { event: "signal" }, ({ payload }) => handleSignal(payload))
        .subscribe(async (status) => {
          if (status === "SUBSCRIBED") {
            channelRef.current = channel;
            await channel.track({ id: idRef.current, name: deviceName.slice(0, 28), kind: /phone|mobile/i.test(deviceName) ? "phone" : "computer", joinedAt: Date.now() });
            setRoomCode(normalized); setConnected(true); setJoining(false);
            setMessage("You're in the room. Open DROPZONE on your other device and join with this code.");
          } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
            setJoining(false); setMessage("Couldn't connect to the room. Check your internet and try again.");
          }
        });
    } catch (error) {
      setJoining(false); setMessage(error.message || "Couldn't join this room.");
    }
  };

  const leaveRoom = async () => {
    for (const id of peersRef.current.keys()) closePeer(id);
    if (channelRef.current && supabase) await supabase.removeChannel(channelRef.current);
    channelRef.current = null; setDiscoverable(false); setConnected(false); setRoomCode(""); setDevices([]); setIncoming(null); setTransfer(null); setMessage("You've left the room.");
  };

  const startRoom = () => { const code = makeCode(); setEntryCode(code); joinRoom(code); };
  const copyCode = async () => {
    try { await navigator.clipboard.writeText(roomCode); setCopied(true); setTimeout(() => setCopied(false), 1600); }
    catch { setMessage("Copy is unavailable. You can select the room code and copy it."); }
  };

  const sendFile = async (peer) => {
    const file = pickerRef.current?.files?.[0];
    if (!file) { pickerRef.current?.click(); return; }
    if (file.size > 100 * 1024 * 1024) { setMessage("Device transfers currently support files up to 100 MB."); return; }
    setMessage("Connecting to " + peer.name + "…");
    const pc = await createPeer(peer.id, true);
    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await publish(peer.id, { type: "offer", description: pc.localDescription, file: { name: file.name, size: file.size, type: file.type } });
      setTransfer({ direction: "sending", name: file.name, progress: 0, done: false, peerId: peer.id, file });
    } catch (error) { setMessage(error.message || "Couldn't start the transfer."); closePeer(peer.id); }
  };

  const acceptFile = async () => {
    const offer = pendingOffer.current;
    if (!offer) return;
    setIncoming(null);
    try {
      const pc = await createPeer(offer.from, false);
      await pc.setRemoteDescription(offer.description);
      const queued = iceQueue.current.get(offer.from) || [];
      for (const candidate of queued) await pc.addIceCandidate(candidate);
      iceQueue.current.delete(offer.from);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await publish(offer.from, { type: "answer", description: pc.localDescription });
      setMessage("Accepting " + offer.file.name + "…");
      pendingOffer.current = null;
    } catch (error) { setMessage(error.message || "Couldn't accept the file."); }
  };

  const rejectFile = async () => {
    const offer = pendingOffer.current;
    if (offer) await publish(offer.from, { type: "reject" });
    pendingOffer.current = null; setIncoming(null);
  };

  useEffect(() => {
    if (!transfer?.file || !transfer.peerId) return;
    let cancelled = false;
    const run = async () => {
      const pc = peersRef.current.get(transfer.peerId);
      const dc = pc?.createDataChannel ? pc.getDataChannels?.[0] : null;
      // The outgoing data channel is attached when the peer is created.
      const channel = pc?.__dropzoneChannel;
      if (!channel) return;
      try {
        await new Promise((resolve, reject) => {
          if (channel.readyState === "open") resolve();
          else { channel.onopen = resolve; channel.onerror = () => reject(new Error("Direct connection failed. Your network may require a relay.")); }
          setTimeout(() => reject(new Error("Connection timed out. Try again.")), 25000);
        });
        if (cancelled) return;
        channel.send(JSON.stringify({ kind: "file", name: transfer.file.name, size: transfer.file.size, type: transfer.file.type }));
        let offset = 0;
        while (offset < transfer.file.size && !cancelled) {
          if (channel.bufferedAmount > 1024 * 1024) await new Promise(resolve => {
            channel.bufferedAmountLowThreshold = 256 * 1024;
            channel.onbufferedamountlow = resolve;
          });
          const chunk = transfer.file.slice(offset, offset + CHUNK_SIZE);
          channel.send(await chunk.arrayBuffer());
          offset += chunk.size;
          setTransfer(current => current ? { ...current, progress: Math.round(offset / transfer.file.size * 100) } : current);
        }
        if (!cancelled) {
          channel.send("__DROPZONE_END__");
          setTransfer(current => current ? { ...current, done: true } : current);
          setMessage("File sent successfully.");
        }
      } catch (error) { setMessage(error.message || "Transfer failed."); }
    };
    run();
    return () => { cancelled = true; };
  }, [transfer?.peerId]);

  useEffect(() => () => {
    for (const pc of peersRef.current.values()) pc.close();
    if (channelRef.current && supabase) supabase.removeChannel(channelRef.current);
  }, []);

  return <section className="device-share glass">
    <div className="device-head"><div><p className="eyebrow">DROPZONE DIRECT</p><h2>Send to a nearby device.</h2><p className="device-sub">Pair your phone and computer with one room code. Files travel directly between devices whenever your network allows.</p></div><span className="device-bolt"><Wifi size={20}/></span></div>
    {!connected ? <div className="device-join">
      {!discoverable ? <div className="discovery-optin">
        <div className="discovery-copy"><strong>Find devices automatically</strong><small>Turn this on to appear in the live DROPZONE device list. Only your chosen device name and device type are shared.</small></div>
        <button className="primary device-primary" onClick={enableDiscovery}>Turn on discovery <span>↗</span></button>
      </div> : <div className="discovery-panel">
        <div className="device-list-head"><strong>Available DROPZONE devices</strong><span><i/> LIVE</span></div>
        {devices.length === 0 ? <div className="device-empty"><WifiOff size={21}/><strong>Looking for other devices…</strong><small>Ask the other device to turn on automatic discovery too.</small></div> :
          <div className="device-list">{devices.map(device => <div className="device-item" key={device.id}><span className="device-avatar">{device.kind === "phone" ? <Smartphone size={20}/> : <Laptop size={20}/>}</span><span className="device-item-info"><b>{device.name}</b><small>Discoverable now</small></span><button className="send-device" onClick={() => { if (pickerRef.current) { pickerRef.current.dataset.peer = device.id; pickerRef.current.click(); } }}><Send size={14}/> Send file</button></div>)}</div>}
        <button className="leave-room" onClick={disableDiscovery}><X size={14}/> Turn off discovery</button>
      </div>}
      <div className="device-or"><span/> OR USE A PRIVATE ROOM CODE <span/></div>
      <label className="device-label">YOUR DEVICE NAME</label>
      <input className="device-input" value={deviceName} maxLength={28} onChange={e => setDeviceName(e.target.value)} placeholder="e.g. My laptop"/>
      <button className="primary device-primary" disabled={joining} onClick={startRoom}>{joining ? "Connecting…" : "Create a room"} <span>↗</span></button>
      <div className="device-or"><span/> OR JOIN AN EXISTING ROOM <span/></div>
      <div className="device-join-row"><input className="device-input code-input" value={entryCode} maxLength={12} onChange={e => setEntryCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""))} placeholder="12-character code"/><button className="secondary" disabled={joining || entryCode.length !== 12} onClick={() => joinRoom(entryCode)}>Join</button></div>
      {!supabase && <p className="device-warning">Supabase setup is missing. Add the project URL and publishable key in Vercel.</p>}
    </div> : <div className="device-room">
      <div className="room-code-wrap"><div><span className="device-label">YOUR ROOM CODE</span><strong className="room-code">{roomCode}</strong></div><button className="copy-code" onClick={copyCode}><Copy size={15}/>{copied ? "Copied" : "Copy code"}</button></div>
      <p className="device-sub">Open DROPZONE on your other device and enter this code. Keep this page open while sending.</p>
      <div className="device-list-head"><strong>Devices in this room</strong><span><i/> LIVE</span></div>
      {devices.length === 0 ? <div className="device-empty"><WifiOff size={21}/><strong>Waiting for your other device</strong><small>Join this room from your phone or computer.</small></div> :
        <div className="device-list">{devices.map(device => <div className="device-item" key={device.id}><span className="device-avatar">{device.kind === "phone" ? <Smartphone size={20}/> : <Laptop size={20}/>}</span><span className="device-item-info"><b>{device.name}</b><small>Connected and ready</small></span><button className="send-device" onClick={() => { if (pickerRef.current) { pickerRef.current.dataset.peer = device.id; pickerRef.current.click(); } }}><Send size={14}/> Send file</button></div>)}</div>}
      <input ref={pickerRef} type="file" className="device-file-picker" onChange={e => { const peerId = e.target.dataset.peer; const peer = devices.find(d => d.id === peerId); if (peer && e.target.files?.[0]) sendFile(peer); }}/>
      {transfer && <div className="device-transfer"><div><strong>{transfer.direction === "sending" ? "Sending" : "Receiving"}: {transfer.name}</strong><span>{transfer.done ? "Complete" : transfer.progress + "%"}</span></div><div className="device-progress"><span style={{ width: transfer.progress + "%" }}/></div>{transfer.done && <small><CheckCircle2 size={13}/> Transfer complete</small>}</div>}
      {incoming && <div className="incoming-card"><div><b>Incoming file</b><p>{incoming.file.name} · {(incoming.file.size / 1048576).toFixed(1)} MB</p></div><div className="incoming-actions"><button className="secondary" onClick={rejectFile}>Decline</button><button className="primary" onClick={acceptFile}>Accept file</button></div></div>}
      <button className="leave-room" onClick={leaveRoom}><X size={14}/> Leave room</button>
    </div>}
    {message && <p className="device-message">{message}</p>}
    <p className="device-foot"><Link2 size={13}/> Need a share link instead? Use the temporary link uploader below.</p>
  </section>;
}
