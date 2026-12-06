var Net = (() => {
  'use strict';
  let current = null;
  const lost = '연결이 끊겼어요. 두 분 모두 다시 입장해 주세요.';
  const fail = '두 휴대폰 사이에 연결이 열리지 않았어요. 같은 Wi-Fi나 한쪽의 핫스팟으로 다시 시도해 주세요.';
  const offline = '대결 서버에 접속하지 못했어요. 인터넷 연결을 바꾼 뒤 다시 시도해 주세요.';
  const options = location.hostname === '127.0.0.1'
    ? {host:'127.0.0.1', port:18769, path:'/', secure:false, config:{iceServers:[]}}
    : {secure:true, config:{iceServers:[{urls:['stun:stun.l.google.com:19302','stun:stun1.l.google.com:19302']}],sdpSemantics:'unified-plan'}};
  const hex = a => Array.from(new Uint8Array(a), x => x.toString(16).padStart(2, '0')).join('');
  const token = () => hex(crypto.getRandomValues(new Uint8Array(16)));
  const bytes = s => new TextEncoder().encode(s);
  const digest = async s => hex(await crypto.subtle.digest('SHA-256', bytes(s)));

  function stop(r, reason) {
    if (current !== r) return;
    current = null;
    clearInterval(r.heartbeat);
    clearTimeout(r.timer);
    try { if (r.live && r.conn?.open) r.conn.send({t:'bye'}); } catch {}
    try { r.conn?.close(); } catch {}
    try { r.peer?.destroy(); } catch {}
    if (reason) r.cb.onClose(reason);
  }

  function leave() {
    if (current) stop(current);
  }

  function send(message) {
    const r = current;
    if (!r?.live || !r.conn?.open) return false;
    r.conn.send({t:'play', message});
    return true;
  }

  function timeout(r) {
    clearTimeout(r.timer);
    r.timer = setTimeout(() => stop(r, fail), 18000);
  }

  function attach(r, c) {
    if (r.conn) {
      c.on('error', () => c.close());
      c.on('open', () => {
        c.send({t:'full'});
        setTimeout(() => c.close(), 500);
      });
      return;
    }
    r.conn = c;
    r.cb.onProgress?.('상대를 찾았어요. 두 휴대폰을 연결하고 있어요.');
    timeout(r);
    const active = () => current === r && r.conn === c;
    const nonce = token();
    let stage = 'hello';
    function ready() {
      if (!active() || r.live) return;
      stage = 'live';
      r.live = true;
      r.seen = Date.now();
      clearTimeout(r.timer);
      r.heartbeat = setInterval(() => {
        if (!active()) return;
        if (!c.open || Date.now() - r.seen > 45000) return stop(r, lost);
        c.send({t:'ping'});
      }, 5000);
      r.cb.onOpen(r.host);
    }
    c.on('open', () => {
      if (active() && !r.host) c.send({t:'hello', nonce});
    });
    c.on('data', async data => {
      if (!active() || !data) return;
      if (r.live) {
        r.seen = Date.now();
        if (data.t === 'bye') stop(r, '상대가 대결을 나갔어요.');
        else if (data.t === 'play') r.cb.onMessage(data.message);
        return;
      }
      if (!r.host && data.t === 'full') return stop(r, '이미 두 명이 대결 중입니다.');
      if (r.host && stage === 'hello' && data.t === 'hello' && /^[a-f0-9]{32}$/.test(data.nonce)) {
        stage = 'proof';
        const proof = await digest('wall-duel|' + r.secret + '|1|' + data.nonce);
        if (active()) c.send({t:'challenge', proof, nonce});
      } else if (!r.host && stage === 'hello' && data.t === 'challenge' && /^[a-f0-9]{32}$/.test(data.nonce)) {
        stage = 'checking';
        const expected = await digest('wall-duel|' + r.secret + '|1|' + nonce);
        if (data.proof !== expected) return stop(r, '초대 링크를 다시 확인해 주세요.');
        const proof = await digest('wall-duel|' + r.secret + '|0|' + data.nonce);
        if (!active()) return;
        stage = 'ack';
        c.send({t:'proof', proof});
      } else if (r.host && stage === 'proof' && data.t === 'proof') {
        stage = 'checking';
        const expected = await digest('wall-duel|' + r.secret + '|0|' + nonce);
        if (!active()) return;
        if (data.proof !== expected) return stop(r, '초대 링크를 다시 확인해 주세요.');
        c.send({t:'ack'});
        ready();
      } else if (!r.host && stage === 'ack' && data.t === 'ack') {
        ready();
      }
    });
    const closed = () => { if (active()) stop(r, r.live ? lost : fail); };
    c.on('close', closed);
    c.on('error', closed);
  }

  function connect(r, host) {
    if (current !== r) return;
    r.host = host;
    let p;
    function retry() {
      if (current !== r || p !== r.peer || r.live || r.conn) return;
      if (r.retried) return stop(r, offline);
      r.retried = true;
      r.peer = null;
      try { p.destroy(); } catch {}
      clearTimeout(r.timer);
      r.cb.onProgress?.('대결 서버에 다시 접속하고 있어요. 잠시만 기다려 주세요.');
      r.timer = setTimeout(() => connect(r, host), 800);
    }
    clearTimeout(r.timer);
    r.timer = setTimeout(retry, 8500);
    try { p = r.peer = new Peer(host ? r.key : 'guest-' + token(), options); }
    catch { return stop(r, offline); }
    const active = () => current === r && p === r.peer;
    p.on('open', () => {
      if (!active() || r.conn) return;
      if (host) {
        clearTimeout(r.timer);
        r.cb.onWait();
      } else {
        let c;
        try { c = p.connect(r.key, {reliable:true, serialization:'json'}); }
        catch { return stop(r, fail); }
        if (!c) return stop(r, fail);
        attach(r, c);
      }
    });
    p.on('connection', c => {
      if (host && active()) attach(r, c);
      else c.close();
    });
    p.on('error', e => {
      if (!active() || r.live) return;
      if (host && e.type === 'unavailable-id') {
        r.peer = null;
        p.destroy();
        r.cb.onProgress?.('기존 방에 입장하고 있어요.');
        connect(r, false);
      } else if (r.conn) stop(r, fail);
      else retry();
    });
    p.on('disconnected', () => {
      if (!active() || r.live) return;
      setTimeout(() => {
        if (active() && !r.live && p.disconnected && !r.conn) retry();
      }, 2000);
    });
  }

  async function join(cb) {
    leave();
    const r = current = {cb, live:false};
    try {
      if (typeof Peer === 'undefined' || !globalThis.crypto?.subtle)
        return stop(r, '최신 브라우저에서 초대 링크를 다시 열어 주세요.');
      if (!/^#[a-f0-9]{32}$/i.test(location.hash)) location.hash = token();
      r.secret = location.hash.slice(1).toLowerCase();
      r.timer = setTimeout(() => stop(r, offline), 6000);
      r.key = 'wall-baduk2-' + (await digest('room|' + r.secret)).slice(0, 32);
      if (current !== r) return;
      connect(r, true);
    } catch {
      stop(r, fail);
    }
  }
  window.addEventListener('pagehide', leave);
  return {join, send, leave};
})();
