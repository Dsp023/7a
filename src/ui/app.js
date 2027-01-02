import { renderSafeMarkdown, renderSafeToolOutput } from "./sanitize.js";

const TOKEN_STORAGE_KEY = "7a_gateway_token";
const DEFAULT_SESSION_ID = "s_default";
const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/** @type {WebSocket | null} */
let ws = null;
let authToken = sessionStorage.getItem(TOKEN_STORAGE_KEY) ?? "";
let activeSessionId = DEFAULT_SESSION_ID;
let activeTab = "memory";
let turnActive = false;
let streamText = "";
/** @type {HTMLElement | null} */
let activeStreamBody = null;
/** @type {HTMLElement | null} */
let activeStreamTurn = null;
let totalInputTokens = 0;
let totalOutputTokens = 0;
let totalCachedTokens = 0;
let totalRequests = 0;
let lastProvider = "";
/** @type {Array<{sessionId: string, messageCount: number, updatedAt: string}>} */
let sessions = [];

const el = {
  connBadge: document.getElementById("conn-badge"),
  connText: document.getElementById("conn-text"),
  metaModel: document.getElementById("meta-model"),
  metaPerm: document.getElementById("meta-perm"),
  metaQuota: document.getElementById("meta-quota"),
  btnCompact: document.getElementById("btn-compact"),
  btnStop: document.getElementById("btn-stop"),
  btnRefresh: document.getElementById("btn-refresh"),
  btnAuth: document.getElementById("btn-auth"),
  btnNewSession: document.getElementById("btn-new-session"),
  inputSessionId: /** @type {HTMLInputElement} */ (document.getElementById("input-session-id")),
  btnSwitchSession: document.getElementById("btn-switch-session"),
  sessionsList: document.getElementById("sessions-list"),
  activeSessionLabel: document.getElementById("active-session-label"),
  btnLoadHistory: document.getElementById("btn-load-history"),
  btnClearView: document.getElementById("btn-clear-view"),
  feed: document.getElementById("feed"),
  confirmHost: document.getElementById("pending-confirm-host"),
  composerForm: document.getElementById("composer-form"),
  composerInput: /** @type {HTMLTextAreaElement} */ (document.getElementById("composer-input")),
  turnIndicator: document.getElementById("turn-indicator"),
  btnSend: /** @type {HTMLButtonElement} */ (document.getElementById("btn-send")),
  inspectorBody: document.getElementById("inspector-body"),
  tabs: Array.from(document.querySelectorAll(".tab")),
  authModal: document.getElementById("auth-modal"),
  authForm: document.getElementById("auth-form"),
  authTokenInput: /** @type {HTMLInputElement} */ (document.getElementById("auth-token-input")),
  authError: document.getElementById("auth-error"),
  btnAuthClear: document.getElementById("btn-auth-clear"),
};

function clearElement(node) {
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

function makeEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatQuotaSummary() {
  const total = totalInputTokens + totalOutputTokens;
  const parts = [`${total.toLocaleString("en-US")} tok`];
  if (totalCachedTokens > 0) {
    parts.push(`${totalCachedTokens.toLocaleString("en-US")} cached`);
  }
  parts.push(`${totalRequests.toLocaleString("en-US")} req`);
  if (lastProvider) {
    parts.push(lastProvider);
  }
  return parts.join(" · ");
}

function updateQuotaHeader() {
  el.metaQuota.textContent = formatQuotaSummary();
}

function setConnectionState(state, label) {
  el.connBadge.classList.remove("status-online", "status-offline", "status-error");
  if (state === "online") el.connBadge.classList.add("status-online");
  else if (state === "error") el.connBadge.classList.add("status-error");
  else el.connBadge.classList.add("status-offline");
  el.connText.textContent = label;
}

function setTurnState(active, label) {
  turnActive = active;
  el.turnIndicator.textContent = label;
  el.btnSend.disabled = active;
}

function scrollFeedBottom() {
  el.feed.scrollTop = el.feed.scrollHeight;
}

function ensureNonEmptyFeedNote() {
  if (el.feed.children.length === 0) {
    el.feed.appendChild(makeEl("div", "empty-state", "No messages in view. Send a prompt or load History."));
  }
}

function removeEmptyNote() {
  const note = el.feed.querySelector(".empty-state");
  if (note) note.remove();
}

function renderMarkdownInto(container, markdown) {
  // renderSafeMarkdown escapes all raw HTML and restricts URL schemes before generating markup.
  const sanitized = renderSafeMarkdown(markdown);
  container.innerHTML = sanitized;
}

function renderToolPayloadInto(container, value) {
  // renderSafeToolOutput HTML-escapes the serialized payload.
  container.innerHTML = renderSafeToolOutput(value);
}

function appendTurn(role, content, metaSuffix) {
  removeEmptyNote();
  const roleClass = role === "user" ? "turn-user" : role === "error" ? "turn-error" : "turn-assistant";
  const roleLabel = role === "user" ? "USER" : role === "error" ? "ERROR" : "7A";
  const turn = makeEl("article", `turn ${roleClass}`);
  const meta = makeEl("div", "turn-meta");
  meta.appendChild(makeEl("span", "turn-role", roleLabel));
  if (metaSuffix) meta.appendChild(makeEl("span", "", metaSuffix));
  const body = makeEl("div", "turn-body");
  if (role === "assistant") {
    renderMarkdownInto(body, content);
  } else {
    body.textContent = content;
  }
  turn.appendChild(meta);
  turn.appendChild(body);
  el.feed.appendChild(turn);
  scrollFeedBottom();
  return { turn, body };
}

function appendToolRow(frame) {
  removeEmptyNote();
  const row = makeEl("div", "tool-row");
  const head = makeEl("div", "tool-row-header");
  const badgeClass =
    frame.status === "completed" ? "badge-ok" : frame.status === "failed" ? "badge-danger" : "badge-neutral";
  head.appendChild(makeEl("span", badgeClass, frame.status));
  head.appendChild(makeEl("span", "tool-name", frame.tool));
  head.appendChild(makeEl("span", "tool-summary", frame.summary ?? ""));
  if (typeof frame.durationMs === "number") {
    head.appendChild(makeEl("span", "tool-duration", `${frame.durationMs}ms`));
  }
  row.appendChild(head);
  el.feed.appendChild(row);
  scrollFeedBottom();
}

function clearPendingConfirmation() {
  clearElement(el.confirmHost);
}

function renderConfirmationCard(frame) {
  clearPendingConfirmation();
  const card = makeEl("section", "confirm-card");
  card.appendChild(makeEl("div", "confirm-title", `Permission required · ${frame.tool}`));

  const argsPre = makeEl("pre", "confirm-args");
  renderToolPayloadInto(argsPre, frame.args);
  card.appendChild(argsPre);

  const actions = makeEl("div", "confirm-actions");
  const sendDecision = (approved, scope) => {
    sendWs({
      type: "confirm",
      confirmationId: frame.confirmationId,
      approved,
      scope,
      sessionId: frame.sessionId,
    });
    clearPendingConfirmation();
    appendToolRow({
      tool: frame.tool,
      status: approved ? "completed" : "failed",
      summary: approved ? (scope === "session" ? "allowed for session" : "approved once") : "denied",
    });
  };

  const btnOnce = makeEl("button", "btn btn-ok", "Approve once");
  btnOnce.type = "button";
  btnOnce.addEventListener("click", () => sendDecision(true, "once"));

  const btnSession = makeEl("button", "btn btn-warn", "Allow for session");
  btnSession.type = "button";
  btnSession.addEventListener("click", () => sendDecision(true, "session"));

  const btnDeny = makeEl("button", "btn btn-danger-ghost", "Deny");
  btnDeny.type = "button";
  btnDeny.addEventListener("click", () => sendDecision(false, "once"));

  actions.appendChild(btnOnce);
  actions.appendChild(btnSession);
  actions.appendChild(btnDeny);
  card.appendChild(actions);
  el.confirmHost.appendChild(card);
}

function renderSessionsSidebar() {
  clearElement(el.sessionsList);
  const items = sessions.slice();
  if (!items.some((s) => s.sessionId === activeSessionId)) {
    items.unshift({ sessionId: activeSessionId, messageCount: 0, updatedAt: "active" });
  }
  for (const s of items) {
    const li = document.createElement("li");
    const btn = makeEl("button", `session-item${s.sessionId === activeSessionId ? " active" : ""}`);
    btn.type = "button";
    btn.setAttribute("role", "option");
    btn.setAttribute("aria-selected", String(s.sessionId === activeSessionId));
    btn.appendChild(makeEl("span", "session-item-id", s.sessionId));
    btn.appendChild(makeEl("span", "session-item-meta", `${s.messageCount} msgs · ${formatTimeShort(s.updatedAt)}`));
    btn.addEventListener("click", () => switchSession(s.sessionId));
    li.appendChild(btn);
    el.sessionsList.appendChild(li);
  }
}

function formatTimeShort(raw) {
  if (!raw || raw === "active") return raw || "";
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return String(raw);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function switchSession(nextId) {
  const cleaned = nextId.trim();
  if (!SESSION_ID_RE.test(cleaned)) {
    appendTurn("error", "Session ID must match [a-zA-Z0-9_-]{1,64}.");
    return;
  }
  activeSessionId = cleaned;
  el.activeSessionLabel.textContent = activeSessionId;
  activeStreamBody = null;
  activeStreamTurn = null;
  streamText = "";
  clearPendingConfirmation();
  renderSessionsSidebar();
  clearElement(el.feed);
  sendWs({ type: "history", sessionId: activeSessionId, limit: 40 });
  if (activeTab === "plan") {
    void loadInspectorTab("plan");
  }
}

function showAuthModal(errorMessage) {
  el.authModal.classList.remove("hidden");
  el.authTokenInput.value = "";
  if (errorMessage) {
    el.authError.textContent = errorMessage;
    el.authError.classList.remove("hidden");
  } else {
    el.authError.textContent = "";
    el.authError.classList.add("hidden");
  }
  el.authTokenInput.focus();
}

function hideAuthModal() {
  el.authModal.classList.add("hidden");
  el.authError.classList.add("hidden");
}

async function apiGet(pathname) {
  const res = await fetch(pathname, {
    headers: {
      Authorization: `Bearer ${authToken}`,
    },
  });
  if (res.status === 401) {
    showAuthModal("Session token rejected by gateway.");
    throw new Error("UNAUTHORIZED");
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return res.json();
}

function sendWs(frame) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(frame));
  return true;
}

function connectWs() {
  if (!authToken) {
    setConnectionState("offline", "auth required");
    showAuthModal();
    return;
  }

  if (ws) {
    try {
      ws.close();
    } catch {
      // Ignore close failures on stale socket.
    }
    ws = null;
  }

  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const url = `${proto}//${location.host}`;
  setConnectionState("offline", "connecting");

  const socket = new WebSocket(url);
  ws = socket;

  socket.addEventListener("open", () => {
    socket.send(JSON.stringify({ type: "auth", token: authToken }));
  });

  socket.addEventListener("close", () => {
    if (ws === socket) {
      setConnectionState("offline", "offline");
      setTurnState(false, "idle");
    }
  });

  socket.addEventListener("error", () => {
    if (ws === socket) {
      setConnectionState("error", "error");
    }
  });

  socket.addEventListener("message", (event) => {
    let frame;
    try {
      frame = JSON.parse(String(event.data));
    } catch {
      return;
    }
    handleServerFrame(frame);
  });
}

function handleServerFrame(frame) {
  if (frame.type === "auth_ok") {
    hideAuthModal();
    setConnectionState("online", "online");
    void refreshAll();
    sendWs({ type: "history", sessionId: activeSessionId, limit: 40 });
    return;
  }

  if (frame.type === "auth_error") {
    setConnectionState("error", "auth failed");
    sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    authToken = "";
    showAuthModal(frame.message || "Invalid session token.");
    return;
  }

  if (frame.type === "turn_started") {
    streamText = "";
    activeStreamBody = null;
    activeStreamTurn = null;
    setTurnState(true, "running");
    return;
  }

  if (frame.type === "queued") {
    setTurnState(true, `queued (#${frame.position})`);
    return;
  }

  if (frame.type === "assistant_delta") {
    if (frame.sessionId !== activeSessionId) return;
    if (!activeStreamBody) {
      const created = appendTurn("assistant", "", "streaming");
      activeStreamTurn = created.turn;
      activeStreamBody = created.body;
    }
    streamText += frame.text;
    renderMarkdownInto(activeStreamBody, streamText);
    scrollFeedBottom();
    return;
  }

  if (frame.type === "assistant_final") {
    if (frame.sessionId !== activeSessionId) return;
    setTurnState(false, "idle");
    clearPendingConfirmation();
    if (activeStreamBody) {
      renderMarkdownInto(activeStreamBody, frame.text);
      const roleSpan = activeStreamTurn?.querySelector(".turn-meta span:nth-child(2)");
      if (roleSpan) roleSpan.textContent = "final";
    } else {
      appendTurn("assistant", frame.text, "final");
    }
    activeStreamBody = null;
    activeStreamTurn = null;
    streamText = "";
    void refreshSessions();
    void loadInspectorTab(activeTab);
    return;
  }

  if (frame.type === "turn_failed") {
    if (frame.sessionId !== activeSessionId) return;
    setTurnState(false, "idle");
    activeStreamBody = null;
    activeStreamTurn = null;
    streamText = "";
    appendTurn("error", frame.error || "Turn failed.");
    return;
  }

  if (frame.type === "llm_usage") {
    totalInputTokens += frame.inputTokens || 0;
    totalOutputTokens += frame.outputTokens || 0;
    totalCachedTokens += frame.cachedInputTokens || 0;
    totalRequests += 1;
    if (frame.provider) lastProvider = frame.provider;
    updateQuotaHeader();
    return;
  }

  if (frame.type === "tool_event") {
    if (frame.sessionId !== activeSessionId) return;
    appendToolRow(frame);
    return;
  }

  if (frame.type === "confirmation_request") {
    if (frame.sessionId !== activeSessionId) return;
    renderConfirmationCard(frame);
    return;
  }

  if (frame.type === "history_result") {
    if (frame.sessionId !== activeSessionId) return;
    clearElement(el.feed);
    for (const m of frame.messages || []) {
      const role = m.role === "user" ? "user" : m.role === "assistant" ? "assistant" : "assistant";
      if (m.role === "tool") {
        appendToolRow({ tool: "tool", status: "completed", summary: String(m.content || "").slice(0, 140) });
      } else {
        appendTurn(role, m.content || "", m.ts ? formatTimeShort(m.ts) : undefined);
      }
    }
    ensureNonEmptyFeedNote();
    return;
  }

  if (frame.type === "compact_result") {
    appendToolRow({
      tool: "compact",
      status: frame.compacted ? "completed" : "started",
      summary: `${frame.messageCount} msgs${frame.summary ? ` · ${frame.summary}` : ""}`,
    });
    return;
  }

  if (frame.type === "pending_result") {
    if (activeTab === "memory") {
      void loadInspectorTab("memory");
    }
    return;
  }

  if (frame.type === "error") {
    setTurnState(false, "idle");
    appendTurn("error", `[${frame.code}] ${frame.message}`);
  }
}

async function refreshStatus() {
  const status = await apiGet("/api/status");
  el.metaModel.textContent = status.modelName || "default";
  el.metaPerm.textContent = status.permissionMode || "standard";
  if (status.quota?.snapshot) {
    const snap = status.quota.snapshot;
    totalInputTokens = snap.totalInputTokens ?? totalInputTokens;
    totalOutputTokens = snap.totalOutputTokens ?? totalOutputTokens;
    totalRequests = snap.totalRequests ?? totalRequests;
    updateQuotaHeader();
  }
  return status;
}

async function refreshSessions() {
  const data = await apiGet("/api/sessions");
  sessions = Array.isArray(data.sessions) ? data.sessions : [];
  renderSessionsSidebar();
}

async function refreshAll() {
  try {
    await Promise.all([refreshStatus(), refreshSessions(), loadInspectorTab(activeTab)]);
  } catch {
    // Error handled in apiGet/auth modal.
  }
}

async function loadInspectorTab(tab) {
  activeTab = tab;
  for (const btn of el.tabs) {
    const isActive = btn.dataset.tab === tab;
    btn.classList.toggle("active", isActive);
    btn.setAttribute("aria-selected", String(isActive));
  }

  clearElement(el.inspectorBody);
  if (!authToken) {
    el.inspectorBody.appendChild(makeEl("div", "empty-state", "Authenticate to inspect workspace state."));
    return;
  }

  try {
    if (tab === "memory" || tab === "soul") {
      const mem = await apiGet("/api/memory");
      if (tab === "memory") {
        const sec = makeEl("section", "inspector-section");
        sec.appendChild(makeEl("h2", "inspector-section-title", "MEMORY.md"));
        const body = makeEl("div", "turn-body");
        renderMarkdownInto(body, mem.memoryMd || "_Empty_");
        sec.appendChild(body);
        el.inspectorBody.appendChild(sec);

        const pendingSec = makeEl("section", "inspector-section");
        pendingSec.appendChild(makeEl("h2", "inspector-section-title", `Pending facts (${(mem.pending || []).length})`));
        if (!mem.pending || mem.pending.length === 0) {
          pendingSec.appendChild(makeEl("div", "inspector-item-meta", "No pending facts awaiting review."));
        } else {
          for (const f of mem.pending) {
            const item = makeEl("div", "inspector-item");
            item.appendChild(makeEl("div", "", f.text));
            item.appendChild(makeEl("div", "inspector-item-meta", `${f.category} · ${f.source} · imp ${f.importance}`));
            const actions = makeEl("div", "fact-actions");
            const btnApprove = makeEl("button", "btn btn-xs btn-ok", "Approve");
            btnApprove.type = "button";
            btnApprove.addEventListener("click", () => sendWs({ type: "pending_approve", id: f.id }));
            const btnReject = makeEl("button", "btn btn-xs btn-danger-ghost", "Reject");
            btnReject.type = "button";
            btnReject.addEventListener("click", () => sendWs({ type: "pending_reject", id: f.id }));
            actions.appendChild(btnApprove);
            actions.appendChild(btnReject);
            item.appendChild(actions);
            pendingSec.appendChild(item);
          }
        }
        el.inspectorBody.appendChild(pendingSec);
      } else {
        const sec = makeEl("section", "inspector-section");
        sec.appendChild(makeEl("h2", "inspector-section-title", "SOUL.md"));
        const body = makeEl("div", "turn-body");
        renderMarkdownInto(body, mem.soulMd || "_Empty_");
        sec.appendChild(body);
        el.inspectorBody.appendChild(sec);

        if (mem.userMd) {
          const userSec = makeEl("section", "inspector-section");
          userSec.appendChild(makeEl("h2", "inspector-section-title", "USER.md"));
          const userBody = makeEl("div", "turn-body");
          renderMarkdownInto(userBody, mem.userMd);
          userSec.appendChild(userBody);
          el.inspectorBody.appendChild(userSec);
        }
      }
      return;
    }

    if (tab === "plan") {
      const data = await apiGet(`/api/plan?sessionId=${encodeURIComponent(activeSessionId)}`);
      const sec = makeEl("section", "inspector-section");
      sec.appendChild(makeEl("h2", "inspector-section-title", `Plan · ${activeSessionId}`));
      const plan = data.plan;
      if (!plan) {
        sec.appendChild(makeEl("div", "inspector-item-meta", "No active plan persisted for this session."));
      } else {
        sec.appendChild(makeEl("div", "", plan.goal || "Untitled goal"));
        const steps = Array.isArray(plan.steps) ? plan.steps : [];
        for (const step of steps) {
          const item = makeEl("div", "inspector-item");
          const head = makeEl("div", "inspector-item-head");
          head.appendChild(makeEl("span", "", `${step.index + 1}. ${step.title}`));
          const cls =
            step.status === "done" ? "badge-ok" : step.status === "in_progress" ? "badge-warn" : "badge-neutral";
          head.appendChild(makeEl("span", cls, step.status));
          item.appendChild(head);
          sec.appendChild(item);
        }
      }
      el.inspectorBody.appendChild(sec);
      return;
    }

    if (tab === "cron") {
      const data = await apiGet("/api/cron");
      const sec = makeEl("section", "inspector-section");
      const jobs = Array.isArray(data.jobs) ? data.jobs : [];
      sec.appendChild(makeEl("h2", "inspector-section-title", `Scheduled jobs (${jobs.length})`));
      if (jobs.length === 0) {
        sec.appendChild(makeEl("div", "inspector-item-meta", "No scheduled jobs."));
      } else {
        for (const job of jobs) {
          const item = makeEl("div", "inspector-item");
          const head = makeEl("div", "inspector-item-head");
          head.appendChild(makeEl("span", "", job.name || job.id));
          head.appendChild(makeEl("span", job.enabled ? "badge-ok" : "badge-neutral", job.enabled ? "enabled" : "paused"));
          item.appendChild(head);
          item.appendChild(makeEl("div", "inspector-item-meta", `${job.schedule} · runs: ${job.runCount ?? 0}`));
          sec.appendChild(item);
        }
      }
      el.inspectorBody.appendChild(sec);
      return;
    }

    if (tab === "quota") {
      const status = await refreshStatus();
      const quota = status.quota ?? {};
      const snap = quota.snapshot ?? {};
      const limits = quota.limits ?? {};
      const sec = makeEl("section", "inspector-section");
      sec.appendChild(makeEl("h2", "inspector-section-title", "QuotaGuard Telemetry"));
      const grid = makeEl("div", "kv-grid");
      const addRow = (k, v) => {
        grid.appendChild(makeEl("span", "kv-key", k));
        grid.appendChild(makeEl("span", "kv-val", String(v)));
      };
      addRow("Day", snap.day ?? "—");
      addRow("Total input tokens", (snap.totalInputTokens ?? 0).toLocaleString("en-US"));
      addRow("Total output tokens", (snap.totalOutputTokens ?? 0).toLocaleString("en-US"));
      addRow("Total requests", (snap.totalRequests ?? 0).toLocaleString("en-US"));
      addRow("Daily token limit", limits.dailyMaxTokens ?? "unlimited");
      addRow("Daily request limit", limits.dailyMaxRequests ?? "unlimited");
      addRow("Per-turn max tokens", limits.perTurnMaxTokens ?? "unlimited");
      addRow("Per-turn max steps", limits.perTurnMaxSteps ?? "unlimited");
      sec.appendChild(grid);
      el.inspectorBody.appendChild(sec);

      const byProvider = snap.byProvider ?? {};
      const providerKeys = Object.keys(byProvider);
      if (providerKeys.length > 0) {
        const provSec = makeEl("section", "inspector-section");
        provSec.appendChild(makeEl("h2", "inspector-section-title", "By Provider"));
        for (const p of providerKeys) {
          const entry = byProvider[p];
          const item = makeEl("div", "inspector-item");
          item.appendChild(makeEl("div", "mono", p));
          item.appendChild(
            makeEl(
              "div",
              "inspector-item-meta tabular",
              `${((entry.inputTokens ?? 0) + (entry.outputTokens ?? 0)).toLocaleString("en-US")} tok · ${entry.requests ?? 0} req`
            )
          );
          provSec.appendChild(item);
        }
        el.inspectorBody.appendChild(provSec);
      }
      return;
    }

    if (tab === "skills") {
      const data = await apiGet("/api/skills");
      const skills = Array.isArray(data.skills) ? data.skills : [];
      const sec = makeEl("section", "inspector-section");
      sec.appendChild(makeEl("h2", "inspector-section-title", `Workspace skills (${skills.length})`));
      if (skills.length === 0) {
        sec.appendChild(makeEl("div", "inspector-item-meta", "No skills registered."));
      } else {
        for (const sk of skills) {
          const item = makeEl("div", "inspector-item");
          const head = makeEl("div", "inspector-item-head");
          head.appendChild(makeEl("span", "mono", sk.name));
          head.appendChild(makeEl("span", sk.approved ? "badge-ok" : "badge-warn", sk.approved ? "pinned" : "unpinned"));
          item.appendChild(head);
          item.appendChild(makeEl("div", "inspector-item-meta", sk.description || ""));
          sec.appendChild(item);
        }
      }
      el.inspectorBody.appendChild(sec);
    }
  } catch (err) {
    if (err && err.message === "UNAUTHORIZED") return;
    el.inspectorBody.appendChild(makeEl("div", "error-text", `Failed to load ${tab}.`));
  }
}

el.composerForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = el.composerInput.value.trim();
  if (!text || turnActive) return;
  if (!sendWs({ type: "message", sessionId: activeSessionId, text })) {
    appendTurn("error", "Gateway WebSocket is not connected.");
    return;
  }
  appendTurn("user", text, "now");
  el.composerInput.value = "";
  setTurnState(true, "sending");
});

el.composerInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    el.composerForm.requestSubmit();
  }
});

el.btnCompact.addEventListener("click", () => {
  sendWs({ type: "compact", sessionId: activeSessionId });
});

el.btnStop.addEventListener("click", () => {
  sendWs({ type: "stop", sessionId: activeSessionId });
});

el.btnRefresh.addEventListener("click", () => {
  void refreshAll();
});

el.btnAuth.addEventListener("click", () => {
  showAuthModal();
});

el.btnNewSession.addEventListener("click", () => {
  const id = `s_${Date.now().toString(36)}`;
  switchSession(id);
});

el.btnSwitchSession.addEventListener("click", () => {
  const raw = el.inputSessionId.value.trim();
  if (raw) {
    switchSession(raw);
    el.inputSessionId.value = "";
  }
});

el.inputSessionId.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    el.btnSwitchSession.click();
  }
});

el.btnLoadHistory.addEventListener("click", () => {
  sendWs({ type: "history", sessionId: activeSessionId, limit: 40 });
});

el.btnClearView.addEventListener("click", () => {
  clearElement(el.feed);
  ensureNonEmptyFeedNote();
});

for (const btn of el.tabs) {
  btn.addEventListener("click", () => {
    void loadInspectorTab(btn.dataset.tab || "memory");
  });
}

el.authForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const candidate = el.authTokenInput.value.trim();
  if (!candidate) return;
  authToken = candidate;
  sessionStorage.setItem(TOKEN_STORAGE_KEY, authToken);
  connectWs();
});

el.btnAuthClear.addEventListener("click", () => {
  authToken = "";
  sessionStorage.removeItem(TOKEN_STORAGE_KEY);
  el.authTokenInput.value = "";
  if (ws) {
    ws.close();
    ws = null;
  }
  setConnectionState("offline", "auth required");
});

document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    el.composerInput.focus();
  } else if (e.key === "Escape") {
    if (!el.authModal.classList.contains("hidden") && authToken) {
      hideAuthModal();
    } else if (turnActive) {
      sendWs({ type: "stop", sessionId: activeSessionId });
    }
  }
});

renderSessionsSidebar();
ensureNonEmptyFeedNote();
connectWs();
