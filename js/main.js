import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";
import { SUPABASE_ANON_KEY, SUPABASE_URL, isConfigured } from "./config.js";

const PUBLIC_COLUMNS = "id, username, display_name, avatar_url, bio, status, last_seen, created_at";
const MESSAGE_COLUMNS = "id, conversation_id, sender_id, body, created_at";

const $ = (id) => document.getElementById(id);

let supabase = null;
let pendingDelete = null;
let passwordRecovery = false;
let searchTimer = null;
let listTimer = null;

function createState() {
  return {
    me: null,
    profile: null,
    accessToken: null,
    profiles: new Map(),
    conversations: [],
    directory: [],
    searchResults: [],
    reads: new Map(),
    presence: new Set(),
    messages: [],
    activeConversationId: null,
    activePeer: null,
    search: "",
    tab: "chats",
    unreadOnly: false,
    hasMoreMessages: false,
    heartbeat: null,
    presenceChannel: null,
    dbChannel: null,
    sending: false,
    realtimeWarned: false
  };
}

let state = createState();

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = String(value);
    else if (key === "disabled") node.disabled = Boolean(value);
    else if (key.startsWith("on") && typeof value === "function") {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else node.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of [].concat(children)) {
    if (child == null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function showView(name) {
  const map = { boot: "boot", setup: "setup-view", auth: "auth-view", app: "app-view" };
  $("file-help").classList.add("hidden");
  for (const id of Object.values(map)) $(id).classList.add("hidden");
  $(map[name]).classList.remove("hidden");
}

function toast(message, kind = "error") {
  const node = el("div", { class: `toast ${kind === "ok" ? "toast-ok" : "toast-error"}`, text: message });
  $("toasts").append(node);
  setTimeout(() => node.remove(), 4600);
}

function friendlyError(error) {
  const msg = error?.message || "Something went wrong.";
  console.error(error);
  if (/invalid login|invalid credentials/i.test(msg)) return "Email or password is incorrect.";
  if (/already registered|already exists/i.test(msg)) return "An account with this email already exists. Log in instead.";
  if (/username already taken/i.test(msg)) return "That username is taken.";
  if (/username must be/i.test(msg)) return "Use 3–20 letters, numbers, or underscores.";
  if (/row-level security/i.test(msg)) return "The database rejected this action. Run sql/schema.sql while signed in with the right account.";
  if (/failed to fetch|network/i.test(msg)) return "Pulse could not reach Supabase. Check the project URL, key, and your connection.";
  if (/duplicate key/i.test(msg) && /username/i.test(msg)) return "That username is taken.";
  if (/bucket not found|avatars/i.test(msg)) return "Avatar storage is missing. Run sql/schema.sql in the Supabase SQL Editor.";
  if (/email not confirmed/i.test(msg)) return "Confirm your email, then log in.";
  return msg;
}

function setBusy(button, busy) {
  if (!button) return;
  button.disabled = busy;
  button.classList.toggle("is-busy", busy);
  button.setAttribute("aria-busy", String(busy));
}

function setFieldError(input, message) {
  const field = input.closest(".field");
  const slot = field?.querySelector(".field-error");
  input.setAttribute("aria-invalid", message ? "true" : "false");
  field?.classList.toggle("has-error", Boolean(message));
  if (slot) slot.textContent = message || "";
}

function clearFormErrors(form) {
  form.querySelectorAll("input, textarea").forEach((input) => setFieldError(input, ""));
  const banner = form.querySelector(".form-error");
  if (banner) banner.textContent = "";
}

function validateEmail(value) {
  const email = value.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: "Enter a valid email address." };
  return { value: email };
}

function validatePassword(value) {
  if (value.length < 6) return { error: "Use at least 6 characters." };
  if (value.length > 72) return { error: "Password must be 72 characters or fewer." };
  return { value };
}

function validateUsername(value) {
  const name = value.trim().toLowerCase();
  if (!/^[a-z0-9_]{3,20}$/.test(name)) return { error: "Use 3–20 letters, numbers, or underscores." };
  return { value: name };
}

function validateDisplayName(value) {
  const name = value.trim().replace(/\s+/g, " ");
  if (name.length < 1 || name.length > 40) return { error: "Enter a name up to 40 characters." };
  return { value: name };
}

function greeting() {
  const hour = new Date().getHours();
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}

function initialsOf(profile) {
  const source = (profile?.display_name || profile?.username || "?").trim();
  const parts = source.split(/\s+/).slice(0, 2);
  return parts.map((part) => part[0]?.toUpperCase() || "").join("") || "?";
}

function hue(id) {
  let hash = 0;
  for (const char of id || "") hash = (hash * 31 + char.charCodeAt(0)) % 360;
  return hash;
}

function isOnline(profile) {
  if (!profile) return false;
  if (profile.id === state.me?.id && document.visibilityState === "visible") return true;
  if (state.presence.has(profile.id)) return true;
  if (profile.status !== "online" || !profile.last_seen) return false;
  return Date.now() - new Date(profile.last_seen).getTime() < 70000;
}

function lastSeenLabel(profile) {
  if (!profile) return "";
  if (isOnline(profile)) return "online";
  if (!profile.last_seen) return "offline";
  const minutes = Math.round((Date.now() - new Date(profile.last_seen).getTime()) / 60000);
  if (minutes < 1) return "last seen just now";
  if (minutes < 60) return `last seen ${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `last seen ${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `last seen ${days}d ago`;
  return `last seen ${new Date(profile.last_seen).toLocaleDateString()}`;
}

function timeLabel(iso) {
  return new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

function dayLabel(iso) {
  const date = new Date(iso);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return "Today";
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function previewText(text) {
  const clean = (text || "").replace(/\s+/g, " ").trim();
  return clean.length > 80 ? `${clean.slice(0, 79)}…` : clean;
}

function otherId(conversation) {
  return conversation.user_a === state.me.id ? conversation.user_b : conversation.user_a;
}

function peerOf(conversation) {
  return state.profiles.get(otherId(conversation)) || {
    id: otherId(conversation),
    display_name: "Unknown user",
    username: "unknown"
  };
}

function isUnread(conversation) {
  if (!conversation.last_message_at || conversation.last_sender_id === state.me?.id) return false;
  const readAt = state.reads.get(conversation.id);
  if (!readAt) return true;
  return new Date(conversation.last_message_at) > new Date(readAt);
}

function rememberProfiles(list) {
  for (const profile of list || []) {
    const previous = state.profiles.get(profile.id) || {};
    const next = { ...previous, ...profile };
    if (profile.id !== state.me?.id) delete next.email;
    state.profiles.set(profile.id, next);
  }
}

function avatarNode(profile, size) {
  const wrap = el("span", { class: `avatar ${size || ""}` });
  wrap.style.background = `linear-gradient(145deg, hsl(${hue(profile?.id)} 42% 36%), hsl(${hue(profile?.id) + 28} 32% 22%))`;
  wrap.append(el("span", { class: "avatar-fallback", text: initialsOf(profile) }));
  if (profile?.avatar_url) {
    const image = el("img", { alt: "", src: profile.avatar_url });
    image.addEventListener("error", () => image.remove());
    wrap.append(image);
  }
  if (isOnline(profile)) wrap.append(el("i", { class: "presence", title: "Online" }));
  return wrap;
}

function renderAvatar(container, profile, size) {
  if (!container) return;
  container.replaceChildren(avatarNode(profile, size));
}

function showAuthPanel(name) {
  for (const id of ["login-form", "register-form", "forgot-form", "recovery-form"]) {
    $(id).classList.toggle("hidden", id !== name);
  }
  const showTabs = name === "login-form" || name === "register-form";
  $("auth-tabs").classList.toggle("hidden", !showTabs);
  $("show-login").classList.toggle("is-active", name === "login-form");
  $("show-register").classList.toggle("is-active", name === "register-form");
  $("show-login").setAttribute("aria-selected", String(name === "login-form"));
  $("show-register").setAttribute("aria-selected", String(name === "register-form"));
}

function cleanupChannels() {
  clearInterval(state.heartbeat);
  if (state.presenceChannel) supabase.removeChannel(state.presenceChannel);
  if (state.dbChannel) supabase.removeChannel(state.dbChannel);
  state.heartbeat = null;
  state.presenceChannel = null;
  state.dbChannel = null;
}

function leaveApp() {
  cleanupChannels();
  state = createState();
  document.body.classList.remove("lock", "show-thread");
  $("app-view").classList.remove("show-thread");
  closeDrawers();
}

async function setStatus(status) {
  if (!state.me) return;
  const { error } = await supabase
    .from("profiles")
    .update({ status, last_seen: new Date().toISOString() })
    .eq("id", state.me.id);
  if (error) console.error(error);
  if (state.profile) {
    state.profile.status = status;
    state.profile.last_seen = new Date().toISOString();
    rememberProfiles([state.profile]);
  }
}

function offlineBeacon() {
  if (!state.me || !state.accessToken) return;
  fetch(`${SUPABASE_URL}/rest/v1/profiles?id=eq.${state.me.id}`, {
    method: "PATCH",
    keepalive: true,
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${state.accessToken}`,
      "Content-Type": "application/json",
      Prefer: "return=minimal"
    },
    body: JSON.stringify({ status: "offline", last_seen: new Date().toISOString() })
  }).catch(() => {});
}

async function ensureProfile(user) {
  const { data, error } = await supabase.rpc("current_profile");
  if (error) throw error;
  const existing = Array.isArray(data) ? data[0] : data;
  if (existing) return existing;

  const metadata = user.user_metadata || {};
  let username = String(metadata.username || user.email?.split("@")[0] || "user")
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "")
    .slice(0, 20);
  if (username.length < 3) username = `user_${user.id.replace(/-/g, "").slice(0, 8)}`;
  const display = validateDisplayName(metadata.display_name || username).value || username;
  const payload = {
    id: user.id,
    username,
    display_name: display,
    email: (user.email || "").toLowerCase()
  };
  let inserted = await supabase.from("profiles").insert(payload).select(PUBLIC_COLUMNS).single();
  if (inserted.error?.code === "23505") {
    payload.username = `${username.slice(0, 12)}${user.id.replace(/-/g, "").slice(0, 4)}`;
    inserted = await supabase.from("profiles").insert(payload).select(PUBLIC_COLUMNS).single();
  }
  if (inserted.error) throw inserted.error;
  const refreshed = await supabase.rpc("current_profile");
  const profile = Array.isArray(refreshed.data) ? refreshed.data[0] : refreshed.data;
  return profile || { ...inserted.data, email: payload.email };
}

async function loadDirectory(query = "") {
  const { data, error } = await supabase.rpc("search_profiles", { raw_query: query });
  if (error) throw error;
  return data || [];
}

async function loadConversations() {
  const { data, error } = await supabase
    .from("conversations")
    .select("id, user_a, user_b, last_message, last_message_at, last_sender_id, updated_at")
    .or(`user_a.eq.${state.me.id},user_b.eq.${state.me.id}`)
    .order("updated_at", { ascending: false });
  if (error) {
    $("list-chats").replaceChildren(
      el("div", { class: "empty" }, [
        el("p", { text: friendlyError(error) }),
        el("button", { class: "btn btn-ghost", type: "button", text: "Try again", onclick: () => loadConversations() })
      ])
    );
    return;
  }
  state.conversations = data || [];
  const missing = [...new Set(state.conversations.map(otherId))].filter((id) => !state.profiles.has(id));
  if (missing.length) {
    const profiles = await supabase.from("profiles").select(PUBLIC_COLUMNS).in("id", missing);
    if (profiles.error) toast(friendlyError(profiles.error));
    else rememberProfiles(profiles.data);
  }
  const reads = await supabase
    .from("read_receipts")
    .select("conversation_id, last_read_at")
    .eq("user_id", state.me.id);
  if (!reads.error) {
    state.reads = new Map((reads.data || []).map((row) => [row.conversation_id, row.last_read_at]));
  }
  renderChatList();
  renderDashboard();
}

function scheduleLoadConversations() {
  clearTimeout(listTimer);
  listTimer = setTimeout(() => {
    if (state.me) loadConversations().catch((error) => toast(friendlyError(error)));
  }, 200);
}

function visibleConversations() {
  let list = state.conversations.slice().sort((a, b) => {
    return new Date(b.last_message_at || b.updated_at) - new Date(a.last_message_at || a.updated_at);
  });
  if (state.unreadOnly) list = list.filter(isUnread);
  const query = state.search.trim().toLowerCase();
  if (query && !query.includes("@")) {
    list = list.filter((conversation) => {
      const peer = peerOf(conversation);
      return peer.display_name.toLowerCase().includes(query) || peer.username.toLowerCase().includes(query);
    });
  }
  return list;
}

function renderChatList() {
  $("unread-chip").classList.toggle("hidden", !state.unreadOnly);
  const conversations = visibleConversations();
  const nodes = [];
  if (!conversations.length) {
    nodes.push(el("div", { class: "empty" }, [
      el("p", { text: state.unreadOnly ? "No unread chats." : "No conversations yet." }),
      el("button", {
        class: "btn btn-primary",
        type: "button",
        text: "Find people",
        onclick: () => switchTab("people")
      })
    ]));
  }
  for (const conversation of conversations) {
    const peer = peerOf(conversation);
    const preview = conversation.last_message
      ? `${conversation.last_sender_id === state.me.id ? "You: " : ""}${previewText(conversation.last_message)}`
      : "No messages yet";
    const when = conversation.last_message_at ? timeLabel(conversation.last_message_at) : "";
    nodes.push(el("button", {
      type: "button",
      class: `chat-item${conversation.id === state.activeConversationId ? " is-active" : ""}`,
      onclick: () => openConversation(conversation.id, peer)
    }, [
      avatarNode(peer),
      el("span", { class: "chat-copy" }, [
        el("strong", { text: peer.display_name }),
        el("span", { class: "preview", text: preview })
      ]),
      el("span", { class: "chat-side" }, [
        el("small", { text: when }),
        isUnread(conversation) ? el("i", { class: "unread", title: "Unread" }) : null
      ])
    ]));
  }
  if (state.tab === "chats" && state.search.trim().length >= 2) {
    const known = new Set(state.conversations.map(otherId));
    const extras = state.searchResults.filter((person) => !known.has(person.id));
    if (extras.length) {
      nodes.push(el("p", { class: "hint pad", text: "People" }));
      extras.forEach((person) => nodes.push(personRow(person)));
    }
  }
  $("list-chats").replaceChildren(...nodes);
}

function personRow(person) {
  return el("div", { class: "person" }, [
    el("button", { type: "button", class: "person-main", onclick: () => startChat(person) }, [
      avatarNode(person),
      el("span", { class: "person-copy" }, [
        el("strong", { text: person.display_name }),
        el("small", { text: `@${person.username} · ${lastSeenLabel(person)}` })
      ])
    ]),
    el("button", {
      type: "button",
      class: "btn btn-ghost tiny-text",
      text: "View",
      onclick: () => openPeerDrawer(person)
    })
  ]);
}

function renderPeople() {
  const source = state.search.trim() ? state.searchResults : state.directory;
  const people = source.slice().sort((a, b) => Number(isOnline(b)) - Number(isOnline(a)) || a.display_name.localeCompare(b.display_name));
  if (!people.length) {
    const query = state.search.trim();
    const message = query.includes("@") && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(query)
      ? "Enter a full email address to search by email."
      : "No people match that search.";
    $("list-people").replaceChildren(el("div", { class: "empty" }, [el("p", { text: message })]));
    return;
  }
  const nodes = people.map(personRow);
  if (!state.search.trim() && people.length === 100) {
    nodes.push(el("p", { class: "hint pad", text: "Showing the first 100 people. Search to find someone specific." }));
  }
  $("list-people").replaceChildren(...nodes);
}

function switchTab(tab) {
  state.tab = tab;
  $("tab-chats").classList.toggle("is-active", tab === "chats");
  $("tab-people").classList.toggle("is-active", tab === "people");
  $("tab-chats").setAttribute("aria-selected", String(tab === "chats"));
  $("tab-people").setAttribute("aria-selected", String(tab === "people"));
  $("list-chats").classList.toggle("hidden", tab !== "chats");
  $("list-people").classList.toggle("hidden", tab !== "people");
  if (tab === "people") renderPeople();
  else renderChatList();
}

function onlinePeople() {
  return state.directory.filter((person) => isOnline(person)).slice(0, 12);
}

function buildOverview(mode) {
  const profile = state.profile;
  const online = onlinePeople();
  const unread = state.conversations.filter(isUnread).length;
  const root = el("div", { class: "stack" });
  root.append(
    el("div", { class: "hero" }, [
      el("div", {}, [
        el("p", { class: "hint", text: greeting() }),
        el("h2", { text: profile?.display_name || "Welcome" })
      ]),
      mode === "full" ? el("button", { class: "btn btn-primary", type: "button", text: "New message", onclick: focusPeopleSearch }) : null
    ]),
    el("div", { class: "stats" }, [
      statButton(String(state.conversations.length), "Chats", () => switchTab("chats")),
      statButton(String(online.length), "Online", () => switchTab("people")),
      statButton(String(unread), "Unread", showUnread)
    ])
  );
  const strip = el("div", { class: "online-strip" });
  if (!online.length) strip.append(el("p", { class: "hint", text: "Nobody else is online." }));
  for (const person of online) {
    strip.append(el("button", { type: "button", class: "online-person", onclick: () => startChat(person) }, [
      avatarNode(person, "sm"),
      el("span", { text: person.display_name.split(" ")[0] })
    ]));
  }
  root.append(el("section", { class: "panel" }, [el("h3", { text: "Online now" }), strip]));

  if (mode === "full" && profile) {
    root.append(el("section", { class: "panel profile-card" }, [
      avatarNode(profile, "lg"),
      el("div", {}, [
        el("strong", { text: profile.display_name }),
        el("p", { class: "hint", text: `@${profile.username}` }),
        el("p", { class: "hint", text: profile.created_at ? `Joined ${new Date(profile.created_at).toLocaleDateString(undefined, { month: "long", year: "numeric" })}` : "" }),
        el("button", { class: "btn btn-ghost", type: "button", text: "Edit profile", onclick: openProfileDrawer })
      ])
    ]));
    const recent = el("div", { class: "stack" });
    const items = state.conversations.slice(0, 5);
    if (!items.length) recent.append(el("p", { class: "hint", text: "Your recent chats will show up here." }));
    for (const conversation of items) {
      const peer = peerOf(conversation);
      recent.append(el("button", { type: "button", class: "recent-item", onclick: () => openConversation(conversation.id, peer) }, [
        avatarNode(peer, "sm"),
        el("span", { class: "chat-copy" }, [
          el("strong", { text: peer.display_name }),
          el("span", { class: "preview", text: conversation.last_message ? previewText(conversation.last_message) : "No messages yet" })
        ])
      ]));
    }
    root.append(el("section", { class: "panel" }, [el("h3", { text: "Recent chats" }), recent]));
  }
  return root;
}

function statButton(value, label, onClick) {
  return el("button", { type: "button", class: "stat", onclick: onClick }, [
    el("b", { text: value }),
    el("span", { text: label })
  ]);
}

function renderDashboard() {
  if (!state.profile) return;
  $("overview-mobile").replaceChildren(buildOverview("compact"));
  $("dashboard").replaceChildren(buildOverview("full"));
}

function focusPeopleSearch() {
  switchTab("people");
  $("search-input").focus();
}

function showUnread() {
  const count = state.conversations.filter(isUnread).length;
  switchTab("chats");
  if (!count) {
    toast("No unread chats.", "ok");
    state.unreadOnly = false;
    renderChatList();
    return;
  }
  state.unreadOnly = true;
  renderChatList();
}

function showThreadUI(show) {
  $("dashboard").classList.toggle("hidden", show);
  $("thread").classList.toggle("hidden", !show);
  $("app-view").classList.toggle("show-thread", show);
}

function renderThreadHeader() {
  const peer = state.activePeer;
  if (!peer) return;
  renderAvatar($("thread-avatar"), peer, "sm");
  $("thread-name").textContent = peer.display_name || "Conversation";
  $("thread-status").textContent = lastSeenLabel(peer);
}

function renderMessages(options = {}) {
  const scroller = $("messages");
  const previousHeight = scroller.scrollHeight;
  const previousTop = scroller.scrollTop;
  const distanceFromBottom = previousHeight - previousTop - scroller.clientHeight;
  const fragment = document.createDocumentFragment();
  let lastDay = "";
  if (!state.messages.length) {
    fragment.append(el("div", { class: "empty" }, [el("p", { text: "Say hello." })]));
  }
  for (const message of state.messages) {
    const day = dayLabel(message.created_at);
    if (day !== lastDay) {
      lastDay = day;
      fragment.append(el("div", { class: "day", text: day }));
    }
    const mine = message.sender_id === state.me.id;
    const bubble = el("div", { class: `msg${String(message.id).startsWith("tmp-") ? " msg-pending" : ""}` }, [
      el("p", { text: message.body }),
      el("small", { text: timeLabel(message.created_at) })
    ]);
    if (mine && !String(message.id).startsWith("tmp-")) {
      bubble.append(el("div", { class: "msg-actions" }, [
        el("button", {
          type: "button",
          class: "btn btn-ghost tiny-text",
          title: "Delete message",
          text: "Delete",
          onclick: () => askDelete(message)
        })
      ]));
    }
    fragment.append(el("div", { class: `row${mine ? " own" : ""}` }, [bubble]));
  }
  scroller.replaceChildren(fragment);
  if (options.preserve) scroller.scrollTop = previousTop + (scroller.scrollHeight - previousHeight);
  else if (options.force || distanceFromBottom < 180) scroller.scrollTop = scroller.scrollHeight;
}

async function loadMessages(conversationId) {
  const { data, error } = await supabase
    .from("messages")
    .select(MESSAGE_COLUMNS)
    .eq("conversation_id", conversationId)
    .order("created_at", { ascending: false })
    .limit(200);
  if (error) {
    toast(friendlyError(error));
    return;
  }
  state.messages = (data || []).slice().reverse();
  state.hasMoreMessages = (data || []).length === 200;
  renderMessages({ force: true });
  $("load-earlier").classList.toggle("hidden", !state.hasMoreMessages);
}

async function loadEarlier() {
  const button = $("load-earlier");
  if (!state.messages.length || !state.activeConversationId) return;
  setBusy(button, true);
  const { data, error } = await supabase
    .from("messages")
    .select(MESSAGE_COLUMNS)
    .eq("conversation_id", state.activeConversationId)
    .lt("created_at", state.messages[0].created_at)
    .order("created_at", { ascending: false })
    .limit(50);
  setBusy(button, false);
  if (error) return toast(friendlyError(error));
  const older = (data || []).slice().reverse();
  if (!older.length) {
    state.hasMoreMessages = false;
    button.classList.add("hidden");
    toast("No earlier messages.", "ok");
    return;
  }
  const seen = new Set(state.messages.map((message) => message.id));
  state.messages = older.filter((message) => !seen.has(message.id)).concat(state.messages);
  state.hasMoreMessages = (data || []).length === 50;
  button.classList.toggle("hidden", !state.hasMoreMessages);
  renderMessages({ preserve: true });
}

async function markRead(conversationId) {
  if (!conversationId || document.hidden || !state.me) return;
  const now = new Date().toISOString();
  state.reads.set(conversationId, now);
  renderChatList();
  const { error } = await supabase.from("read_receipts").upsert({
    conversation_id: conversationId,
    user_id: state.me.id,
    last_read_at: now
  }, { onConflict: "conversation_id,user_id" });
  if (error) toast(friendlyError(error));
}

async function openConversation(conversationId, peer) {
  state.activeConversationId = conversationId;
  state.activePeer = { ...state.profiles.get(peer.id), ...peer };
  state.profiles.set(peer.id, state.activePeer);
  showThreadUI(true);
  renderThreadHeader();
  $("messages").replaceChildren(el("p", { class: "muted pad", text: "Loading messages…" }));
  await loadMessages(conversationId);
  await markRead(conversationId);
  $("message-input").focus();
}

async function startChat(peer) {
  if (!peer?.id || peer.id === state.me.id) {
    toast("Choose someone else to message.");
    return;
  }
  const { data, error } = await supabase.rpc("get_or_create_conversation", { other_user: peer.id });
  if (error) return toast(friendlyError(error));
  closeDrawers();
  switchTab("chats");
  await openConversation(data, peer);
  scheduleLoadConversations();
}

async function sendMessage(event) {
  event?.preventDefault();
  const input = $("message-input");
  const body = input.value.trim();
  if (!state.activeConversationId) return;
  if (!body) {
    toast("Enter a message to send.");
    return;
  }
  if (body.length > 4000) {
    toast("Messages can be up to 4000 characters.");
    return;
  }
  if (!navigator.onLine) {
    toast("You are offline. Reconnect, then send the message.");
    return;
  }
  if (state.sending) return;
  state.sending = true;
  setBusy($("send-btn"), true);
  input.value = "";
  autosize(input);
  const tempId = `tmp-${Date.now()}`;
  state.messages.push({
    id: tempId,
    conversation_id: state.activeConversationId,
    sender_id: state.me.id,
    body,
    created_at: new Date().toISOString()
  });
  renderMessages({ force: true });
  const { data, error } = await supabase
    .from("messages")
    .insert({ conversation_id: state.activeConversationId, sender_id: state.me.id, body })
    .select(MESSAGE_COLUMNS)
    .single();
  state.sending = false;
  setBusy($("send-btn"), false);
  state.messages = state.messages.filter((message) => message.id !== tempId);
  if (error) {
    input.value = body;
    autosize(input);
    toast(friendlyError(error));
    renderMessages({ force: true });
    return;
  }
  if (!state.messages.some((message) => message.id === data.id)) state.messages.push(data);
  renderMessages({ force: true });
  scheduleLoadConversations();
}

function askDelete(message) {
  pendingDelete = message;
  $("confirm-text").textContent = `“${previewText(message.body)}” will be removed for both people.`;
  $("confirm-modal").classList.remove("hidden");
  $("confirm-ok").focus();
}

async function confirmDelete() {
  const message = pendingDelete;
  if (!message) return;
  setBusy($("confirm-ok"), true);
  const { error } = await supabase.from("messages").delete().eq("id", message.id);
  setBusy($("confirm-ok"), false);
  $("confirm-modal").classList.add("hidden");
  pendingDelete = null;
  if (error) return toast(friendlyError(error));
  state.messages = state.messages.filter((item) => item.id !== message.id);
  renderMessages();
  scheduleLoadConversations();
  toast("Message deleted.", "ok");
}

function handleMessageChange(payload) {
  if (payload.eventType === "INSERT") {
    const row = payload.new;
    if (row.conversation_id === state.activeConversationId && !state.messages.some((message) => message.id === row.id)) {
      state.messages.push(row);
      renderMessages();
      markRead(row.conversation_id);
    }
    scheduleLoadConversations();
  }
  if (payload.eventType === "DELETE") {
    const id = payload.old?.id;
    if (!id) return;
    const before = state.messages.length;
    state.messages = state.messages.filter((message) => message.id !== id);
    if (state.messages.length !== before) renderMessages();
    scheduleLoadConversations();
  }
}

function handleProfileChange(payload) {
  const profile = payload.new;
  if (!profile?.id) return;
  if (profile.id === state.me?.id) {
    state.profile = { ...state.profile, ...profile };
  }
  rememberProfiles([profile]);
  if (state.activePeer?.id === profile.id) {
    state.activePeer = state.profiles.get(profile.id);
    renderThreadHeader();
  }
  renderChatList();
  renderPeople();
  renderDashboard();
}

function startDatabaseRealtime() {
  state.dbChannel = supabase
    .channel("pulse-db")
    .on("postgres_changes", { event: "*", schema: "public", table: "messages" }, handleMessageChange)
    .on("postgres_changes", { event: "*", schema: "public", table: "conversations" }, scheduleLoadConversations)
    .on("postgres_changes", { event: "UPDATE", schema: "public", table: "profiles" }, handleProfileChange)
    .subscribe((status) => {
      const live = $("live-state");
      const connected = status === "SUBSCRIBED";
      live.textContent = connected ? "Live" : "Connecting…";
      live.classList.toggle("is-live", connected);
      if ((status === "CHANNEL_ERROR" || status === "TIMED_OUT") && !state.realtimeWarned) {
        state.realtimeWarned = true;
        toast("Live updates are unavailable. Use Refresh, and check Replication in Supabase.");
      }
    });
}

function applyPresence() {
  const next = new Set();
  const presence = state.presenceChannel?.presenceState() || {};
  for (const key of Object.keys(presence)) next.add(key);
  state.presence = next;
  renderChatList();
  renderPeople();
  renderDashboard();
  renderThreadHeader();
}

function startPresence() {
  state.presenceChannel = supabase.channel("pulse-presence", {
    config: { presence: { key: state.me.id } }
  });
  state.presenceChannel.on("presence", { event: "sync" }, applyPresence);
  state.presenceChannel.subscribe(async (status) => {
    if (status === "SUBSCRIBED" && document.visibilityState === "visible") {
      await state.presenceChannel.track({ online_at: new Date().toISOString() });
    }
  });
}

function startHeartbeat() {
  state.heartbeat = setInterval(() => {
    if (!document.hidden && state.me) setStatus("online");
  }, 30000);
}

function fillProfileForm() {
  const profile = state.profile;
  if (!profile) return;
  $("profile-display-name").value = profile.display_name || "";
  $("profile-username").value = profile.username || "";
  $("profile-bio").value = profile.bio || "";
  $("profile-email").value = profile.email || "";
  $("profile-joined").textContent = profile.created_at
    ? `Joined ${new Date(profile.created_at).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" })}`
    : "";
  $("profile-remove-photo").classList.toggle("hidden", !profile.avatar_url);
  renderAvatar($("profile-avatar"), profile, "xl");
}

function openDrawer(id) {
  $("drawer-backdrop").classList.remove("hidden");
  $(id).classList.remove("hidden");
  document.body.classList.add("lock");
}

function closeDrawers() {
  $("drawer-backdrop").classList.add("hidden");
  $("profile-drawer").classList.add("hidden");
  $("peer-drawer").classList.add("hidden");
  document.body.classList.remove("lock");
}

function openProfileDrawer() {
  fillProfileForm();
  clearFormErrors($("profile-form"));
  openDrawer("profile-drawer");
}

function openPeerDrawer(profile) {
  const person = { ...state.profiles.get(profile.id), ...profile };
  renderAvatar($("peer-avatar"), person, "xl");
  $("peer-name").textContent = person.display_name;
  $("peer-username").textContent = `@${person.username}`;
  $("peer-status").textContent = lastSeenLabel(person);
  $("peer-bio").textContent = person.bio || "No bio yet.";
  const alreadyOpen = state.activePeer?.id === person.id && state.activeConversationId;
  $("peer-message").classList.toggle("hidden", Boolean(alreadyOpen));
  $("peer-message").onclick = () => startChat(person);
  openDrawer("peer-drawer");
}

async function saveProfile(event) {
  event.preventDefault();
  clearFormErrors($("profile-form"));
  const display = validateDisplayName($("profile-display-name").value);
  const username = validateUsername($("profile-username").value);
  const bio = $("profile-bio").value.trim();
  let invalid = false;
  if (display.error) { setFieldError($("profile-display-name"), display.error); invalid = true; }
  if (username.error) { setFieldError($("profile-username"), username.error); invalid = true; }
  if (bio.length > 160) { setFieldError($("profile-bio"), "Bio can be up to 160 characters."); invalid = true; }
  if (invalid) return;
  const available = await supabase.rpc("username_available", { name: username.value });
  if (available.error) return toast(friendlyError(available.error));
  if (!available.data) {
    setFieldError($("profile-username"), "That username is taken.");
    return;
  }
  setBusy($("profile-save"), true);
  const { data, error } = await supabase
    .from("profiles")
    .update({
      display_name: display.value,
      username: username.value,
      bio: bio || null
    })
    .eq("id", state.me.id)
    .select(PUBLIC_COLUMNS)
    .single();
  setBusy($("profile-save"), false);
  if (error) {
    $("profile-error").textContent = friendlyError(error);
    return;
  }
  state.profile = { ...state.profile, ...data };
  rememberProfiles([state.profile]);
  fillProfileForm();
  renderDashboard();
  toast("Profile saved.", "ok");
  closeDrawers();
}

async function uploadAvatar(file) {
  if (!file) return;
  const allowed = ["image/jpeg", "image/png", "image/webp", "image/gif"];
  if (!allowed.includes(file.type)) {
    toast("Use a PNG, JPG, WEBP, or GIF.");
    return;
  }
  if (file.size > 2 * 1024 * 1024) {
    toast("Choose a photo under 2 MB.");
    return;
  }
  const extension = file.type.split("/")[1].replace("jpeg", "jpg");
  const path = `${state.me.id}/avatar.${extension}`;
  toast("Uploading photo…", "ok");
  const uploaded = await supabase.storage.from("avatars").upload(path, file, {
    upsert: true,
    contentType: file.type,
    cacheControl: "3600"
  });
  if (uploaded.error) return toast(friendlyError(uploaded.error));
  const url = supabase.storage.from("avatars").getPublicUrl(path).data.publicUrl;
  const avatarUrl = `${url}?v=${Date.now()}`;
  const { data, error } = await supabase
    .from("profiles")
    .update({ avatar_url: avatarUrl })
    .eq("id", state.me.id)
    .select(PUBLIC_COLUMNS)
    .single();
  if (error) return toast(friendlyError(error));
  state.profile = { ...state.profile, ...data, avatar_url: avatarUrl };
  rememberProfiles([state.profile]);
  fillProfileForm();
  renderDashboard();
  toast("Photo updated.", "ok");
}

async function removeAvatar() {
  const listed = await supabase.storage.from("avatars").list(state.me.id);
  if (listed.error) return toast(friendlyError(listed.error));
  if (listed.data?.length) {
    const removed = await supabase.storage.from("avatars").remove(listed.data.map((file) => `${state.me.id}/${file.name}`));
    if (removed.error) return toast(friendlyError(removed.error));
  }
  const { data, error } = await supabase
    .from("profiles")
    .update({ avatar_url: null })
    .eq("id", state.me.id)
    .select(PUBLIC_COLUMNS)
    .single();
  if (error) return toast(friendlyError(error));
  state.profile = { ...state.profile, ...data, avatar_url: null };
  rememberProfiles([state.profile]);
  fillProfileForm();
  renderDashboard();
  toast("Photo removed.", "ok");
}

async function refreshAll() {
  setBusy($("refresh-data"), true);
  try {
    const directory = await loadDirectory("");
    state.directory = directory;
    rememberProfiles(directory);
    await loadConversations();
    if (state.search.trim()) await runSearch(state.search.trim());
    if (state.activeConversationId && !state.sending) await loadMessages(state.activeConversationId);
    toast("Updated.", "ok");
  } catch (error) {
    toast(friendlyError(error));
  } finally {
    setBusy($("refresh-data"), false);
  }
}

async function runSearch(query) {
  state.search = query;
  if (query.length < 2 && !query.includes("@")) {
    state.searchResults = [];
    renderChatList();
    renderPeople();
    return;
  }
  try {
    state.searchResults = await loadDirectory(query);
    rememberProfiles(state.searchResults);
  } catch (error) {
    toast(friendlyError(error));
    state.searchResults = [];
  }
  renderChatList();
  renderPeople();
}

async function logout() {
  setBusy($("logout-btn"), true);
  try {
    await setStatus("offline");
    await state.presenceChannel?.untrack();
  } catch (error) {
    console.error(error);
  }
  const { error } = await supabase.auth.signOut();
  if (error) toast(friendlyError(error));
  setBusy($("logout-btn"), false);
}

let entering = null;
async function enterApp(session) {
  if (state.me?.id === session.user.id && !$("app-view").classList.contains("hidden")) return;
  if (entering) return entering;
  entering = doEnter(session).finally(() => { entering = null; });
  return entering;
}

async function doEnter(session) {
  showView("boot");
  cleanupChannels();
  state.me = session.user;
  state.accessToken = session.access_token;
  try {
    state.profile = await ensureProfile(session.user);
  } catch (error) {
    toast(friendlyError(error));
    showView("auth");
    showAuthPanel("login-form");
    return;
  }
  rememberProfiles([state.profile]);
  showView("app");
  showThreadUI(false);
  fillProfileForm();
  try {
    state.directory = await loadDirectory("");
    rememberProfiles(state.directory);
    await loadConversations();
  } catch (error) {
    toast(friendlyError(error));
  }
  await setStatus("online");
  startPresence();
  startDatabaseRealtime();
  startHeartbeat();
  renderDashboard();
  renderPeople();
}

function redirectUrl() {
  return `${window.location.origin}${window.location.pathname}`;
}

async function onLogin(event) {
  event.preventDefault();
  const form = event.currentTarget;
  clearFormErrors(form);
  const email = validateEmail($("login-email").value);
  const password = validatePassword($("login-password").value);
  if (email.error) setFieldError($("login-email"), email.error);
  if (password.error) setFieldError($("login-password"), password.error);
  if (email.error || password.error) return;
  const button = form.querySelector("button[type=submit]");
  setBusy(button, true);
  const { error } = await supabase.auth.signInWithPassword({ email: email.value, password: password.value });
  setBusy(button, false);
  if (error) $("login-error").textContent = friendlyError(error);
}

async function onRegister(event) {
  event.preventDefault();
  const form = event.currentTarget;
  clearFormErrors(form);
  const display = validateDisplayName($("register-name").value);
  const username = validateUsername($("register-username").value);
  const email = validateEmail($("register-email").value);
  const password = validatePassword($("register-password").value);
  const confirm = $("register-password2").value;
  const mismatch = confirm !== $("register-password").value;
  if (display.error) setFieldError($("register-name"), display.error);
  if (username.error) setFieldError($("register-username"), username.error);
  if (email.error) setFieldError($("register-email"), email.error);
  if (password.error) setFieldError($("register-password"), password.error);
  if (mismatch) setFieldError($("register-password2"), "Passwords do not match.");
  if (display.error || username.error || email.error || password.error || mismatch) return;
  const button = form.querySelector("button[type=submit]");
  setBusy(button, true);
  const available = await supabase.rpc("username_available", { name: username.value });
  if (available.error) {
    setBusy(button, false);
    $("register-error").textContent = friendlyError(available.error);
    return;
  }
  if (!available.data) {
    setBusy(button, false);
    setFieldError($("register-username"), "That username is taken.");
    return;
  }
  const { data, error } = await supabase.auth.signUp({
    email: email.value,
    password: password.value,
    options: {
      data: { username: username.value, display_name: display.value },
      emailRedirectTo: redirectUrl()
    }
  });
  setBusy(button, false);
  if (error) {
    $("register-error").textContent = friendlyError(error);
    return;
  }
  if (!data.session) {
    toast("Account created. Confirm your email, then log in.", "ok");
    showAuthPanel("login-form");
    $("login-email").value = email.value;
  }
}

async function onForgot(event) {
  event.preventDefault();
  clearFormErrors(event.currentTarget);
  const email = validateEmail($("forgot-email").value);
  if (email.error) {
    setFieldError($("forgot-email"), email.error);
    return;
  }
  const button = event.currentTarget.querySelector("button[type=submit]");
  setBusy(button, true);
  const { error } = await supabase.auth.resetPasswordForEmail(email.value, { redirectTo: redirectUrl() });
  setBusy(button, false);
  if (error) {
    $("forgot-error").textContent = friendlyError(error);
    return;
  }
  toast("Password reset email sent.", "ok");
  showAuthPanel("login-form");
}

async function onRecovery(event) {
  event.preventDefault();
  clearFormErrors(event.currentTarget);
  const password = validatePassword($("recovery-password").value);
  if (password.error) setFieldError($("recovery-password"), password.error);
  if ($("recovery-password2").value !== $("recovery-password").value) {
    setFieldError($("recovery-password2"), "Passwords do not match.");
  }
  if (password.error || $("recovery-password2").value !== password.value) return;
  const button = event.currentTarget.querySelector("button[type=submit]");
  setBusy(button, true);
  const { error } = await supabase.auth.updateUser({ password: password.value });
  setBusy(button, false);
  if (error) {
    $("recovery-error").textContent = friendlyError(error);
    return;
  }
  passwordRecovery = false;
  toast("Password updated.", "ok");
  const { data } = await supabase.auth.getSession();
  if (data.session) enterApp(data.session);
  else showAuthPanel("login-form");
}

function autosize(textarea) {
  textarea.style.height = "auto";
  textarea.style.height = `${Math.min(textarea.scrollHeight, 140)}px`;
}

function bindEvents() {
  $("reload-config").addEventListener("click", () => window.location.reload());
  $("show-login").addEventListener("click", () => showAuthPanel("login-form"));
  $("show-register").addEventListener("click", () => showAuthPanel("register-form"));
  $("show-forgot").addEventListener("click", () => {
    $("forgot-email").value = $("login-email").value;
    showAuthPanel("forgot-form");
  });
  $("forgot-back").addEventListener("click", () => showAuthPanel("login-form"));
  $("login-form").addEventListener("submit", onLogin);
  $("register-form").addEventListener("submit", onRegister);
  $("forgot-form").addEventListener("submit", onForgot);
  $("recovery-form").addEventListener("submit", onRecovery);
  document.querySelectorAll("[data-toggle-password]").forEach((button) => {
    button.addEventListener("click", () => {
      const input = $(button.dataset.togglePassword);
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      button.textContent = show ? "Hide" : "Show";
      button.setAttribute("aria-pressed", String(show));
    });
  });
  $("tab-chats").addEventListener("click", () => switchTab("chats"));
  $("tab-people").addEventListener("click", () => switchTab("people"));
  $("unread-chip").addEventListener("click", () => {
    state.unreadOnly = false;
    renderChatList();
  });
  $("search-input").addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => runSearch($("search-input").value.trim()), 250);
  });
  $("open-profile").addEventListener("click", openProfileDrawer);
  $("refresh-data").addEventListener("click", refreshAll);
  $("logout-btn").addEventListener("click", logout);
  $("back-btn").addEventListener("click", () => {
    state.activeConversationId = null;
    state.activePeer = null;
    showThreadUI(false);
    renderChatList();
    renderDashboard();
  });
  $("thread-identity").addEventListener("click", () => {
    if (state.activePeer) openPeerDrawer(state.activePeer);
  });
  $("composer").addEventListener("submit", sendMessage);
  $("message-input").addEventListener("input", () => autosize($("message-input")));
  $("message-input").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      sendMessage(event);
    }
  });
  $("profile-form").addEventListener("submit", saveProfile);
  $("profile-close").addEventListener("click", closeDrawers);
  $("peer-close").addEventListener("click", closeDrawers);
  $("drawer-backdrop").addEventListener("click", closeDrawers);
  $("profile-file").addEventListener("change", (event) => {
    const file = event.target.files?.[0];
    uploadAvatar(file);
    event.target.value = "";
  });
  $("profile-remove-photo").addEventListener("click", removeAvatar);
  const drop = $("profile-drop");
  drop.addEventListener("dragover", (event) => {
    event.preventDefault();
    drop.classList.add("drop-active");
  });
  drop.addEventListener("dragleave", () => drop.classList.remove("drop-active"));
  drop.addEventListener("drop", (event) => {
    event.preventDefault();
    drop.classList.remove("drop-active");
    uploadAvatar(event.dataTransfer.files?.[0]);
  });
  $("load-earlier").addEventListener("click", loadEarlier);
  $("confirm-cancel").addEventListener("click", () => {
    pendingDelete = null;
    $("confirm-modal").classList.add("hidden");
  });
  $("confirm-ok").addEventListener("click", confirmDelete);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      $("confirm-modal").classList.add("hidden");
      pendingDelete = null;
      closeDrawers();
    }
    const typing = ["INPUT", "TEXTAREA"].includes(event.target.tagName);
    if (event.key === "/" && !typing && !$("app-view").classList.contains("hidden")) {
      event.preventDefault();
      $("search-input").focus();
    }
  });
  document.addEventListener("visibilitychange", async () => {
    if (!state.me || !supabase) return;
    if (document.hidden) {
      await state.presenceChannel?.untrack();
      await setStatus("offline");
    } else {
      await state.presenceChannel?.track({ online_at: new Date().toISOString() });
      await setStatus("online");
      if (state.activeConversationId) await markRead(state.activeConversationId);
    }
    renderDashboard();
    renderThreadHeader();
  });
  window.addEventListener("pagehide", offlineBeacon);
  window.addEventListener("offline", () => toast("You are offline."));
  window.addEventListener("online", () => toast("Back online.", "ok"));
}

function applyAuthEvent(event, session) {
  if (session?.access_token) state.accessToken = session.access_token;
  if (event === "PASSWORD_RECOVERY") {
    passwordRecovery = true;
    showView("auth");
    showAuthPanel("recovery-form");
    return;
  }
  if (event === "TOKEN_REFRESHED") return;
  if (!session) {
    passwordRecovery = false;
    leaveApp();
    showView("auth");
    showAuthPanel("login-form");
    return;
  }
  if (passwordRecovery) {
    showView("auth");
    showAuthPanel("recovery-form");
    return;
  }
  enterApp(session);
}

async function boot() {
  if (location.protocol === "file:") return;
  bindEvents();
  showView("boot");
  if (!isConfigured()) {
    showView("setup");
    return;
  }
  try {
    supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
        flowType: "pkce"
      }
    });
  } catch (error) {
    toast(friendlyError(error));
    showView("setup");
    return;
  }
  supabase.auth.onAuthStateChange((event, session) => {
    setTimeout(() => applyAuthEvent(event, session), 0);
  });

  const { data, error } = await supabase.auth.getSession();
  if (error) toast(friendlyError(error));
  if (passwordRecovery) return;
  if (data.session) enterApp(data.session);
  else if ($("app-view").classList.contains("hidden")) {
    showView("auth");
    showAuthPanel("login-form");
  }
}

boot();
