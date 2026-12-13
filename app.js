/* AI 비서실 — 정적 프런트엔드
 * - Google Identity Services 로그인 → POST /api/auth/google → 세션 토큰(sessionStorage)
 * - 비서실 지시 탭: 1회 질문, 25초 폴링, 답변 표시 즉시 ack
 * - 에이전트 채팅방 탭: 28초 피드 동기화(대기 중엔 더 자주), 3인 말풍선, 자동 회의 토글
 * - 401 응답이면 세션 삭제 후 로그아웃 화면으로
 */
(function () {
  "use strict";

  var CONFIG = Object.assign(
    { GOOGLE_CLIENT_ID: "", RELAY_BASE_URL: "" },
    window.AI_OFFICE_CONFIG || {}
  );

  var SESSION_KEY = "aiOffice.session";
  var MODE_KEY = "aiOffice.mode";
  var TURNS_KEY = "aiOffice.turns";
  var DESK_POLL_INTERVAL_MS = 3000;
  var DESK_POLL_LIMIT_MS = 25000;
  var ROOM_SYNC_MS = 28000;
  var ROOM_FAST_SYNC_MS = 6000;
  var ALLOWED_TURNS = [4, 6, 8];

  var state = {
    session: null,
    tab: "desk",
    mode: "single",
    turns: 4,
    feed: [],
    desk: [],
    hidden: new Set(),
    syncTimer: null,
    syncing: false,
    lastSyncAt: null,
    sending: false,
  };

  var dom = {};

  // ---------------------------------------------------------------- helpers
  function h(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function sleep(ms) {
    return new Promise(function (resolve) {
      window.setTimeout(resolve, ms);
    });
  }

  function formatTime(value) {
    var date = value ? new Date(value) : new Date();
    if (isNaN(date.getTime())) date = new Date();
    var hh = String(date.getHours()).padStart(2, "0");
    var mm = String(date.getMinutes()).padStart(2, "0");
    return hh + ":" + mm;
  }

  function isConfigured() {
    var clientId = String(CONFIG.GOOGLE_CLIENT_ID || "");
    var baseUrl = String(CONFIG.RELAY_BASE_URL || "");
    if (!clientId || /^YOUR_/i.test(clientId)) return false;
    if (!baseUrl || /your-relay/i.test(baseUrl)) return false;
    if (!/^https?:\/\//i.test(baseUrl)) return false;
    return true;
  }

  function baseUrl() {
    return String(CONFIG.RELAY_BASE_URL || "").replace(/\/+$/, "");
  }

  function toast(message) {
    dom.toast.textContent = message;
    dom.toast.hidden = false;
    window.clearTimeout(toast._timer);
    toast._timer = window.setTimeout(function () {
      dom.toast.hidden = true;
    }, 2600);
  }

  function detailMessage(code) {
    var map = {
      invalid_or_expired_session: "세션이 만료됐어요. 다시 로그인해 주세요.",
      authentication_required: "로그인이 필요해요.",
      invalid_api_key: "에이전트 키가 올바르지 않아요.",
      email_not_allowed: "허용되지 않은 계정이에요.",
      invalid_google_token: "Google 토큰 검증에 실패했어요.",
      google_verification_unavailable: "Google 검증 서버에 연결하지 못했어요. 잠시 후 다시 시도해 주세요.",
      too_many_requests: "요청이 너무 많아요. 잠시 후 다시 시도해 주세요.",
      item_not_found: "해당 항목을 찾지 못했어요.",
      unknown_source: "대상(source) 값이 올바르지 않아요.",
    };
    return map[code] || code;
  }

  // ---------------------------------------------------------------- session
  function loadSession() {
    try {
      var raw = sessionStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || !parsed.token) return null;
      if (parsed.expiresAt && parsed.expiresAt * 1000 <= Date.now()) return null;
      return parsed;
    } catch (err) {
      return null;
    }
  }

  function saveSession(session) {
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
    } catch (err) {
      /* 저장 실패해도 이번 탭 메모리로는 동작 */
    }
  }

  function clearSession() {
    try {
      sessionStorage.removeItem(SESSION_KEY);
    } catch (err) {
      /* noop */
    }
  }

  function decodeJwtEmail(token) {
    try {
      var part = String(token).split(".")[1] || "";
      var padded = part.replace(/-/g, "+").replace(/_/g, "/");
      while (padded.length % 4) padded += "=";
      var payload = JSON.parse(decodeURIComponent(escape(window.atob(padded))));
      return payload.email || "";
    } catch (err) {
      return "";
    }
  }

  // ---------------------------------------------------------------- api
  async function api(path, options) {
    options = options || {};
    var method = options.method || "GET";
    var useAuth = options.auth !== false;
    if (useAuth && !state.session) throw new Error("로그인이 필요해요.");
    if (
      useAuth &&
      state.session &&
      state.session.expiresAt &&
      state.session.expiresAt * 1000 <= Date.now()
    ) {
      signOut("세션이 만료됐어요. 다시 로그인해 주세요.");
      throw new Error("세션이 만료됐어요.");
    }

    var url = baseUrl() + path;
    if (options.params) {
      var query = new URLSearchParams();
      Object.keys(options.params).forEach(function (key) {
        var value = options.params[key];
        if (value !== undefined && value !== null) query.set(key, String(value));
      });
      var qs = query.toString();
      if (qs) url += (url.indexOf("?") >= 0 ? "&" : "?") + qs;
    }

    var headers = { Accept: "application/json" };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    if (useAuth && state.session) {
      headers.Authorization = "Bearer " + state.session.token;
    }

    var response;
    try {
      response = await fetch(url, {
        method: method,
        headers: headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      });
    } catch (err) {
      throw new Error("릴레이에 연결하지 못했어요. 네트워크를 확인해 주세요.");
    }

    var data = null;
    try {
      data = await response.json();
    } catch (err) {
      data = null;
    }

    if (response.status === 401 && useAuth) {
      signOut("세션이 만료됐어요. 다시 로그인해 주세요.");
      throw new Error("세션이 만료됐어요.");
    }

    if (!response.ok) {
      var detail = data && data.detail;
      var message = "요청 실패 (" + response.status + ")";
      if (typeof detail === "string") {
        message = detailMessage(detail);
        if (response.status === 429) {
          var retry = response.headers.get("Retry-After");
          if (retry) message += " (" + retry + "초 뒤 재시도)";
        }
      } else if (Array.isArray(detail) && detail.length && detail[0].msg) {
        message = detail[0].msg;
      }
      throw new Error(message);
    }
    return data || {};
  }

  // ---------------------------------------------------------------- google
  function ensureGis() {
    if (window.google && window.google.accounts && window.google.accounts.id) {
      return Promise.resolve();
    }
    return new Promise(function (resolve, reject) {
      var existing = document.querySelector("script[data-gsi]");
      if (existing) {
        existing.addEventListener("load", function () {
          resolve();
        });
        existing.addEventListener("error", function () {
          reject(new Error("gsi_load_failed"));
        });
        return;
      }
      var script = document.createElement("script");
      script.src = "https://accounts.google.com/gsi/client";
      script.async = true;
      script.defer = true;
      script.setAttribute("data-gsi", "1");
      script.onload = function () {
        resolve();
      };
      script.onerror = function () {
        reject(new Error("gsi_load_failed"));
      };
      document.head.appendChild(script);
    });
  }

  async function setupGoogleSignIn() {
    dom.gateStatus.textContent = "";
    if (!isConfigured()) {
      dom.configWarning.hidden = false;
      dom.configWarning.textContent =
        "config.js의 GOOGLE_CLIENT_ID와 RELAY_BASE_URL을 실제 값으로 바꿔 주세요. 두 값 모두 공개 값이고, 비밀 키는 이 파일에 넣지 않습니다.";
      dom.gateStatus.textContent = "설정이 아직 비어 있어 로그인할 수 없어요.";
      return;
    }
    dom.configWarning.hidden = true;
    if (dom.gsiSlot.childElementCount > 0) return;

    try {
      await ensureGis();
    } catch (err) {
      dom.gateStatus.textContent = "Google 로그인 스크립트를 불러오지 못했어요. 잠시 후 새로고침해 주세요.";
      return;
    }

    window.google.accounts.id.initialize({
      client_id: CONFIG.GOOGLE_CLIENT_ID,
      callback: handleCredential,
      auto_select: false,
      cancel_on_tap_outside: true,
      ux_mode: "popup",
    });
    window.google.accounts.id.renderButton(dom.gsiSlot, {
      type: "standard",
      theme: "outline",
      size: "large",
      shape: "pill",
      text: "signin_with",
      locale: "ko",
    });
  }

  async function handleCredential(response) {
    if (!response || !response.credential) {
      dom.gateStatus.textContent = "Google 로그인 응답이 비어 있어요. 다시 시도해 주세요.";
      return;
    }
    dom.gateStatus.textContent = "확인 중…";
    try {
      var res = await fetch(baseUrl() + "/api/auth/google", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ id_token: response.credential }),
      });
      var data = null;
      try {
        data = await res.json();
      } catch (err) {
        data = null;
      }
      if (!res.ok) {
        if (res.status === 403) {
          dom.gateStatus.textContent = "허용되지 않은 계정이에요. 등록된 Google 계정으로 다시 시도해 주세요.";
        } else if (res.status === 401) {
          dom.gateStatus.textContent = "Google 토큰 검증에 실패했어요. 다시 시도해 주세요.";
        } else if (res.status === 429) {
          dom.gateStatus.textContent = "요청이 너무 많아요. 잠시 후 다시 시도해 주세요.";
        } else if (res.status === 503) {
          dom.gateStatus.textContent = "릴레이가 Google 검증에 닿지 못했어요. 잠시 후 다시 시도해 주세요.";
        } else {
          dom.gateStatus.textContent = "로그인하지 못했어요. (" + res.status + ")";
        }
        return;
      }
      var session = {
        token: data.session_token,
        email: data.email || decodeJwtEmail(data.session_token),
        expiresAt:
          data.expires_at || Math.floor(Date.now() / 1000) + (data.expires_in || 86400),
      };
      state.session = session;
      saveSession(session);
      dom.gateStatus.textContent = "";
      enterOffice();
    } catch (err) {
      dom.gateStatus.textContent = "릴레이에 연결하지 못했어요. 네트워크를 확인해 주세요.";
    }
  }

  // ---------------------------------------------------------------- office
  function enterOffice() {
    dom.gate.hidden = true;
    dom.office.hidden = false;
    dom.signout.hidden = false;
    dom.userChip.hidden = false;
    dom.userChip.textContent = state.session.email || "로그인됨";
    dom.userChip.title = state.session.email || "";
    setTab("desk");
    setMode(state.mode, { persist: false });
    setTurns(state.turns, { persist: false });
    renderDesk();
    syncRoom({ silent: true }).then(function () {
      scheduleRoomSync(ROOM_FAST_SYNC_MS);
    });
  }

  function signOut(message) {
    clearSession();
    state.session = null;
    state.feed = [];
    state.desk = [];
    state.hidden.clear();
    state.lastSyncAt = null;
    window.clearTimeout(state.syncTimer);
    state.syncTimer = null;
    dom.office.hidden = true;
    dom.gate.hidden = false;
    dom.signout.hidden = true;
    dom.userChip.hidden = true;
    dom.userChip.textContent = "";
    dom.roomThread.textContent = "";
    dom.deskThread.textContent = "";
    dom.gateStatus.textContent = message || "";
    setupGoogleSignIn();
  }

  function setTab(name) {
    state.tab = name === "room" ? "room" : "desk";
    var desk = state.tab === "desk";
    dom.tabDeskBtn.classList.toggle("active", desk);
    dom.tabRoomBtn.classList.toggle("active", !desk);
    dom.tabDeskBtn.setAttribute("aria-selected", String(desk));
    dom.tabRoomBtn.setAttribute("aria-selected", String(!desk));
    dom.panelDesk.hidden = !desk;
    dom.panelRoom.hidden = desk;
    if (!desk) {
      syncRoom({ silent: true });
    }
  }

  function setMode(mode, opts) {
    opts = opts || {};
    state.mode = mode === "meeting" ? "meeting" : "single";
    var meeting = state.mode === "meeting";
    dom.modeSingle.classList.toggle("active", !meeting);
    dom.modeMeeting.classList.toggle("active", meeting);
    dom.turnPills.hidden = !meeting;
    dom.roomTargetRow.hidden = meeting;
    updateRoomComposer();
    if (opts.persist !== false) {
      try {
        sessionStorage.setItem(MODE_KEY, state.mode);
      } catch (err) {
        /* noop */
      }
    }
  }

  function setTurns(turns, opts) {
    opts = opts || {};
    var value = parseInt(turns, 10);
    state.turns = ALLOWED_TURNS.indexOf(value) >= 0 ? value : 4;
    Array.prototype.forEach.call(dom.turnPills.querySelectorAll(".pill"), function (pill) {
      var active = parseInt(pill.getAttribute("data-turns"), 10) === state.turns;
      pill.classList.toggle("active", active);
      pill.setAttribute("aria-pressed", String(active));
    });
    updateRoomComposer();
    if (opts.persist !== false) {
      try {
        sessionStorage.setItem(TURNS_KEY, String(state.turns));
      } catch (err) {
        /* noop */
      }
    }
  }

  function updateRoomComposer() {
    if (state.mode === "meeting") {
      dom.roomInput.placeholder = state.turns + "턴 자동 회의 주제를 입력하세요…";
      dom.roomHint.textContent =
        "피클과 메타 뮤즈가 " +
        state.turns +
        "턴 동안 번갈아 답해요. 시작하면 첫 턴이 메타 뮤즈에게 전달돼요.";
    } else {
      var name = dom.roomTarget.value === "pickle" ? "피클 AI" : "메타 뮤즈";
      dom.roomInput.placeholder = name + "에게 한 번 묻기…";
      dom.roomHint.textContent = "한 번 묻고 답을 받아요.";
    }
  }

  function updateDeskComposer() {
    var name = dom.deskTarget.value === "pickle" ? "피클 AI" : "메타 뮤즈";
    dom.deskInput.placeholder = name + "에게 한 번 물어보기…";
  }

  // ---------------------------------------------------------------- render
  function speakerFor(source) {
    if (source === "pickle") {
      return { name: "피클AI", className: "pickle", avatar: "🥒", avatarImg: "./assets/pickle-avatar.webp" };
    }
    return { name: "메타 뮤즈", className: "muse", avatar: "🎼", avatarImg: "./assets/mongsil-avatar.webp" };
  }

  function stripMeetingHeader(text, topic) {
    var raw = String(text || "");
    var match = raw.match(/^\[자동\s*회의\s*(\d+)\s*\/\s*(\d+)\]\s*(?:주제:\s*)?/);
    if (!match) return raw;
    var rest = raw.slice(match[0].length);
    if (topic && rest.indexOf(topic) === 0) return topic;
    return rest.trim() || topic || "";
  }

  function meetingTag(item) {
    if (!item || !item.max_turns || !item.turn_index) return null;
    return "회의 " + item.turn_index + "/" + item.max_turns;
  }

  function userMessage(text, tagText) {
    var row = h("div", "msg me");
    var wrap = h("div", "bubble-wrap");
    if (tagText) {
      var speaker = h("div", "speaker");
      speaker.appendChild(h("span", "meeting-tag", tagText));
      wrap.appendChild(speaker);
    }
    wrap.appendChild(h("div", "bubble me", text));
    row.appendChild(wrap);
    return row;
  }

  function agentMessage(text, source, tagText, note) {
    var info = speakerFor(source);
    var row = h("div", "msg");
    var av = h("div", "avatar");
    if (info.avatarImg) {
      var img = document.createElement("img");
      img.className = "avatar-img";
      img.src = info.avatarImg;
      img.alt = info.name;
      av.appendChild(img);
    } else {
      av.textContent = info.avatar;
    }
    row.appendChild(av);
    var wrap = h("div", "bubble-wrap");
    var speaker = h("div", "speaker");
    speaker.appendChild(h("span", null, info.name));
    if (tagText) speaker.appendChild(h("span", "meeting-tag", tagText));
    if (note) speaker.appendChild(h("span", null, note));
    wrap.appendChild(speaker);
    wrap.appendChild(h("div", "bubble " + info.className, text));
    row.appendChild(wrap);
    return row;
  }

  function relayBadge(text, done) {
    var row = h("div", "relay-row");
    row.appendChild(h("span", "relay-badge" + (done ? " done" : ""), text));
    return row;
  }

  function relayLabel(item) {
    var target = item.source === "pickle" ? "피클AI" : "메타 뮤즈";
    var done = item.status === "done";
    return (
      "🤝 회의 " +
      item.turn_index +
      "/" +
      item.max_turns +
      " · " +
      target +
      (done ? " 전달 완료" : "에게 전달 중")
    );
  }

  function nearBottom(element) {
    return element.scrollHeight - element.scrollTop - element.clientHeight < 90;
  }

  function renderRoom(forceScroll) {
    var thread = dom.roomThread;
    var stick = forceScroll || nearBottom(thread);
    thread.textContent = "";

    var items = state.feed.slice().sort(function (a, b) {
      return String(a.created_at || "").localeCompare(String(b.created_at || ""));
    });
    var visible = items.filter(function (item) {
      return !state.hidden.has(item.id);
    });

    if (!visible.length) {
      thread.appendChild(
        h(
          "p",
          "empty",
          "아직 대화가 없어요. 1회 질문으로 시작하거나 자동 회의를 켜 보세요."
        )
      );
    }

    visible.forEach(function (item) {
      var turn = item.turn_index === null || item.turn_index === undefined ? null : Number(item.turn_index);
      if (turn !== null && turn >= 2) {
        thread.appendChild(relayBadge(relayLabel(item), item.status === "done"));
      } else {
        thread.appendChild(
          userMessage(stripMeetingHeader(item.message, item.topic), meetingTag(item))
        );
      }
      if (item.status === "done" && item.reply) {
        thread.appendChild(agentMessage(item.reply, item.source, meetingTag(item)));
      }
    });

    updateStatusLine();
    if (stick) thread.scrollTop = thread.scrollHeight;
  }

  function renderDesk() {
    var thread = dom.deskThread;
    thread.textContent = "";
    if (!state.desk.length) {
      thread.appendChild(
        h("p", "empty", "아직 지시가 없어요. 대상을 고르고 한 번 물어보세요.")
      );
    }
    state.desk.forEach(function (entry) {
      thread.appendChild(userMessage(entry.question));
      if (entry.status === "answered") {
        thread.appendChild(
          agentMessage(entry.answer, entry.target, null, entry.acked ? "확인 처리됨" : "")
        );
      } else if (entry.status === "waiting") {
        thread.appendChild(relayBadge("답변을 기다려요…", false));
      } else if (entry.status === "timeout") {
        thread.appendChild(
          relayBadge("25초 안에 답변이 오지 않았어요. 채팅방에서 이어서 확인할 수 있어요.", false)
        );
      } else if (entry.status === "error") {
        thread.appendChild(relayBadge("오류: " + entry.error, false));
      }
    });
    thread.scrollTop = thread.scrollHeight;
  }

  function updateStatusLine() {
    var pending = state.feed.filter(function (item) {
      return item.status === "pending";
    }).length;
    if (pending > 0) {
      dom.roomStatus.textContent = "다음 답변을 기다려요 · 대기 " + pending + "건";
      dom.roomStatus.className = "statusline waiting";
      return;
    }
    dom.roomStatus.className = "statusline";
    dom.roomStatus.textContent = state.lastSyncAt
      ? "동기화됨 · " + formatTime(state.lastSyncAt)
      : "동기화 준비 중";
  }

  // ---------------------------------------------------------------- room sync
  function scheduleRoomSync(delay) {
    window.clearTimeout(state.syncTimer);
    if (!state.session) return;
    state.syncTimer = window.setTimeout(async function () {
      await syncRoom({ silent: true });
      var hasPending = state.feed.some(function (item) {
        return item.status === "pending";
      });
      scheduleRoomSync(hasPending ? ROOM_FAST_SYNC_MS : ROOM_SYNC_MS);
    }, delay);
  }

  async function syncRoom(opts) {
    opts = opts || {};
    if (!state.session) return;
    if (state.syncing && !opts.force) return;
    if (document.hidden && !opts.force) return;
    state.syncing = true;
    try {
      var data = await api("/api/agent-chat/feed", { params: { limit: 200 } });
      state.feed = Array.isArray(data.items) ? data.items : [];
      state.lastSyncAt = data.server_time || new Date().toISOString();
      if (state.tab === "room") renderRoom();
    } catch (err) {
      if (!opts.silent) {
        dom.roomStatus.textContent = "동기화 실패 · " + err.message;
        dom.roomStatus.className = "statusline error";
      }
    } finally {
      state.syncing = false;
    }
  }

  // ---------------------------------------------------------------- send
  function submitForm(form) {
    if (typeof form.requestSubmit === "function") {
      form.requestSubmit();
    } else {
      form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    }
  }

  function autoGrow(element) {
    element.style.height = "auto";
    element.style.height = Math.min(element.scrollHeight, 120) + "px";
  }

  async function sendDesk(event) {
    event.preventDefault();
    var text = dom.deskInput.value.trim();
    if (!text || state.sending) return;
    var target = dom.deskTarget.value === "pickle" ? "pickle" : "agent-room";

    state.sending = true;
    dom.deskSend.disabled = true;
    try {
      var data = await api("/api/muse-chat/send", {
        method: "POST",
        body: { message: text, meeting_turns: 1, source: target },
      });
      var item = data.item || {};
      var entry = {
        id: item.id,
        target: target,
        question: text,
        status: "waiting",
        answer: "",
        acked: false,
      };
      state.desk.push(entry);
      renderDesk();
      dom.deskInput.value = "";
      autoGrow(dom.deskInput);
      pollDesk(entry);
    } catch (err) {
      toast(err.message);
    } finally {
      state.sending = false;
      dom.deskSend.disabled = false;
    }
  }

  async function pollDesk(entry) {
    var startedAt = Date.now();
    while (Date.now() - startedAt < DESK_POLL_LIMIT_MS) {
      if (!state.session) return;
      await sleep(DESK_POLL_INTERVAL_MS);
      var data;
      try {
        data = await api("/api/agent-chat/feed", { params: { limit: 200 } });
      } catch (err) {
        entry.status = "error";
        entry.error = err.message;
        renderDesk();
        return;
      }
      state.feed = Array.isArray(data.items) ? data.items : [];
      state.lastSyncAt = data.server_time || state.lastSyncAt;
      var found = state.feed.filter(function (item) {
        return item.id === entry.id;
      })[0];
      if (found && found.status === "done" && found.reply) {
        entry.answer = found.reply;
        entry.status = "answered";
        renderDesk();
        // 화면에 띄우자마자 확인 처리
        try {
          await api("/api/muse-chat/ack", { method: "POST", body: { id: entry.id } });
          entry.acked = true;
        } catch (err) {
          entry.acked = false;
        }
        renderDesk();
        return;
      }
    }
    entry.status = "timeout";
    renderDesk();
  }

  async function sendRoom(event) {
    event.preventDefault();
    var text = dom.roomInput.value.trim();
    if (!text || state.sending) return;

    var meeting = state.mode === "meeting";
    var turns = meeting ? state.turns : 1;
    var source = meeting
      ? "agent-room"
      : dom.roomTarget.value === "pickle"
      ? "pickle"
      : "agent-room";

    state.sending = true;
    dom.roomSend.disabled = true;
    try {
      var data = await api("/api/muse-chat/send", {
        method: "POST",
        body: { message: text, meeting_turns: turns, source: source },
      });
      dom.roomInput.value = "";
      autoGrow(dom.roomInput);
      if (data.mode === "meeting") {
        dom.roomStatus.textContent = "다음 답변을 기다려요 · 회의 " + turns + "턴";
        dom.roomStatus.className = "statusline waiting";
      }
      await syncRoom({ silent: true, force: true });
      renderRoom(true);
      scheduleRoomSync(3000);
    } catch (err) {
      toast(err.message);
    } finally {
      state.sending = false;
      dom.roomSend.disabled = false;
    }
  }

  // ---------------------------------------------------------------- events
  function cacheDom() {
    dom.gate = document.getElementById("gate");
    dom.office = document.getElementById("office");
    dom.gsiSlot = document.getElementById("gsi-button");
    dom.gateStatus = document.getElementById("gate-status");
    dom.configWarning = document.getElementById("config-warning");
    dom.userChip = document.getElementById("user-chip");
    dom.signout = document.getElementById("signout");
    dom.tabDeskBtn = document.getElementById("tab-desk-btn");
    dom.tabRoomBtn = document.getElementById("tab-room-btn");
    dom.panelDesk = document.getElementById("panel-desk");
    dom.panelRoom = document.getElementById("panel-room");
    dom.deskThread = document.getElementById("desk-thread");
    dom.deskForm = document.getElementById("desk-form");
    dom.deskInput = document.getElementById("desk-input");
    dom.deskSend = document.getElementById("desk-send");
    dom.deskTarget = document.getElementById("desk-target");
    dom.deskHint = document.getElementById("desk-hint");
    dom.roomThread = document.getElementById("room-thread");
    dom.roomForm = document.getElementById("room-form");
    dom.roomInput = document.getElementById("room-input");
    dom.roomSend = document.getElementById("room-send");
    dom.roomTarget = document.getElementById("room-target");
    dom.roomTargetRow = document.getElementById("room-target-row");
    dom.roomHint = document.getElementById("room-hint");
    dom.roomStatus = document.getElementById("room-status");
    dom.roomTidy = document.getElementById("room-tidy");
    dom.roomRestore = document.getElementById("room-restore");
    dom.modeSingle = document.getElementById("mode-single");
    dom.modeMeeting = document.getElementById("mode-meeting");
    dom.turnPills = document.getElementById("turn-pills");
    dom.toast = document.getElementById("toast");
  }

  function bindEvents() {
    dom.signout.addEventListener("click", function () {
      signOut("로그아웃했어요.");
    });

    dom.tabDeskBtn.addEventListener("click", function () {
      setTab("desk");
    });
    dom.tabRoomBtn.addEventListener("click", function () {
      setTab("room");
    });

    dom.modeSingle.addEventListener("click", function () {
      setMode("single");
    });
    dom.modeMeeting.addEventListener("click", function () {
      setMode("meeting");
    });

    Array.prototype.forEach.call(dom.turnPills.querySelectorAll(".pill"), function (pill) {
      pill.addEventListener("click", function () {
        setTurns(pill.getAttribute("data-turns"));
      });
    });

    dom.roomTarget.addEventListener("change", updateRoomComposer);
    dom.deskTarget.addEventListener("change", updateDeskComposer);

    dom.deskForm.addEventListener("submit", sendDesk);
    dom.roomForm.addEventListener("submit", sendRoom);

    [dom.deskInput, dom.roomInput].forEach(function (input) {
      input.addEventListener("input", function () {
        autoGrow(input);
      });
      input.addEventListener("keydown", function (event) {
        if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
          event.preventDefault();
          submitForm(input === dom.deskInput ? dom.deskForm : dom.roomForm);
        }
      });
    });

    dom.roomTidy.addEventListener("click", function () {
      var removable = state.feed.filter(function (item) {
        return item.status === "done";
      });
      if (!removable.length) {
        toast("정리할 완료 메시지가 없어요.");
        return;
      }
      removable.forEach(function (item) {
        state.hidden.add(item.id);
      });
      renderRoom();
      toast("화면에서만 정리했어요. 서버 기록은 그대로예요.");
    });

    dom.roomRestore.addEventListener("click", function () {
      if (!state.hidden.size) {
        toast("되돌릴 메시지가 없어요.");
        return;
      }
      state.hidden.clear();
      renderRoom();
      toast("숨긴 메시지를 다시 보여줬어요.");
    });

    document.addEventListener("visibilitychange", function () {
      if (!document.hidden && state.session) {
        syncRoom({ silent: true, force: true }).then(function () {
          scheduleRoomSync(ROOM_SYNC_MS);
        });
      }
    });
  }

  function restorePrefs() {
    try {
      var mode = sessionStorage.getItem(MODE_KEY);
      state.mode = mode === "meeting" ? "meeting" : "single";
      var turns = parseInt(sessionStorage.getItem(TURNS_KEY), 10);
      state.turns = ALLOWED_TURNS.indexOf(turns) >= 0 ? turns : 4;
    } catch (err) {
      state.mode = "single";
      state.turns = 4;
    }
  }

  function init() {
    cacheDom();
    bindEvents();
    restorePrefs();
    updateDeskComposer();
    setMode(state.mode, { persist: false });
    setTurns(state.turns, { persist: false });

    var session = loadSession();
    if (session) {
      state.session = session;
      enterOffice();
    } else {
      dom.office.hidden = true;
      dom.gate.hidden = false;
      setupGoogleSignIn();
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
