const localHostname = ["localhost", "127.0.0.1"].includes(window.location.hostname);
const apiBase = (
  window.APP_CONFIG?.apiBaseUrl || (localHostname ? "http://127.0.0.1:4173" : "")
).replace(/\/+$/, "");
const state = {
  token: localStorage.getItem("messenga-token"),
  user: null,
  recipient: "",
  authMode: "login",
  feedScope: "all",
};

const byId = (id) => document.getElementById(id);
const authCard = byId("auth-card");
const socialApp = byId("social-app");
const authMessage = byId("auth-message");
const postMessage = byId("post-message");
const messageStatus = byId("message-status");

async function api(path, options = {}) {
  if (!apiBase) {
    throw new Error("This site needs an API URL. Set apiBaseUrl in frontend/config.js.");
  }
  let response;
  try {
    response = await fetch(`${apiBase}/api${path}`, {
      ...options,
      headers: {
        ...(options.body ? { "content-type": "application/json" } : {}),
        ...(state.token ? { authorization: `Bearer ${state.token}` } : {}),
        ...options.headers,
      },
    });
  } catch (error) {
    if (error instanceof TypeError) {
      setApiStatus(false, "server offline — check API connection");
      const localHint = localHostname
        ? "Start the API with npm run dev and keep it running."
        : "Check the configured API URL and its allowed frontend origin.";
      throw new Error(`Can't reach the MessenGa server at ${apiBase}. ${localHint}`);
    }
    throw error;
  }
  setApiStatus(true);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
  return data;
}

function setMessage(element, text, isError = true) {
  element.textContent = text;
  element.classList.toggle("success-message", !isError && Boolean(text));
}

function setApiStatus(online, text = "your little corner of the internet") {
  const status = byId("connection-status");
  status.classList.toggle("offline", !online);
  byId("connection-label").textContent = text;
}

async function checkApiStatus() {
  if (!apiBase) {
    setApiStatus(false, "server not configured");
    return;
  }
  try {
    const response = await fetch(`${apiBase}/api/health`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const health = await response.json();
    setApiStatus(health.status === "ok", health.status === "ok" ? undefined : "server is unavailable");
  } catch {
    setApiStatus(false, "server offline — start the API");
  }
}

function setAuthMode(mode) {
  state.authMode = mode;
  const isRegister = mode === "register";
  byId("login-tab").classList.toggle("active", !isRegister);
  byId("register-tab").classList.toggle("active", isRegister);
  byId("login-tab").setAttribute("aria-selected", String(!isRegister));
  byId("register-tab").setAttribute("aria-selected", String(isRegister));
  byId("auth-title").textContent = isRegister ? "Make yourself at home" : "Come on in";
  byId("display-name-field").hidden = !isRegister;
  byId("display-name").required = isRegister;
  byId("password").autocomplete = isRegister ? "new-password" : "current-password";
  byId("auth-submit").innerHTML = isRegister ? 'Create account <span aria-hidden="true">↗</span>' : 'Log in <span aria-hidden="true">↗</span>';
  setMessage(authMessage, "");
}

function showSignedIn(user) {
  state.user = user;
  authCard.hidden = true;
  socialApp.hidden = false;
  byId("logout-button").hidden = false;
  byId("profile-button").hidden = false;
  byId("compose-avatar").textContent = user.displayName.slice(0, 1).toUpperCase();
  loadFeed();
  loadConversations();
}

async function signOut(revoke = false) {
  let logoutError = "";
  if (revoke && state.token) {
    try {
      await api("/auth/logout", { method: "POST" });
    } catch (error) {
      logoutError = error.message;
    }
  }
  localStorage.removeItem("messenga-token");
  state.token = null;
  state.user = null;
  state.recipient = "";
  authCard.hidden = false;
  socialApp.hidden = true;
  byId("logout-button").hidden = true;
  byId("profile-button").hidden = true;
  byId("conversation").hidden = true;
  byId("recipient-username").value = "";
  byId("profile-dialog").close();
  setMessage(authMessage, logoutError);
}

function formatTime(value) {
  const date = new Date(value);
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(date);
}

function renderPosts(posts) {
  const list = byId("post-list");
  list.replaceChildren();
  if (!posts.length) {
    const empty = document.createElement("p");
    empty.className = "message-empty";
    empty.textContent = "It's peaceful here. Be the first to share a thought.";
    list.append(empty);
    return;
  }
  for (const post of posts) {
    const card = document.createElement("article");
    card.className = "post-card";
    const meta = document.createElement("div");
    meta.className = "post-meta";
    const avatar = document.createElement("span");
    avatar.className = "post-avatar";
    avatar.textContent = post.displayName.slice(0, 1).toUpperCase();
    const identity = document.createElement("div");
    const name = document.createElement("span");
    name.className = "post-name";
    name.textContent = post.displayName;
    const handle = document.createElement("span");
    handle.className = "post-handle";
    handle.textContent = `@${post.username}`;
    identity.append(name, handle);
    const time = document.createElement("time");
    time.className = "post-time";
    time.dateTime = post.createdAt;
    time.textContent = formatTime(post.createdAt);
    const body = document.createElement("p");
    body.className = "post-body";
    body.textContent = post.body;
    meta.append(avatar, identity, time);
    const actions = document.createElement("div");
    actions.className = "post-actions";
    const like = document.createElement("button");
    like.className = `post-action${post.likedByMe ? " selected" : ""}`;
    like.type = "button";
    like.setAttribute("aria-pressed", String(post.likedByMe));
    like.textContent = `♥ ${post.likesCount} ${Number(post.likesCount) === 1 ? "like" : "likes"}`;
    like.addEventListener("click", async () => {
      like.disabled = true;
      try {
        await api(`/posts/${post.id}/like`, { method: post.likedByMe ? "DELETE" : "POST" });
        await loadFeed();
      } catch (error) {
        setMessage(postMessage, error.message);
        like.disabled = false;
      }
    });
    const commentsButton = document.createElement("button");
    commentsButton.className = "post-action";
    commentsButton.type = "button";
    commentsButton.textContent = `Comments · ${post.commentsCount}`;
    const commentsSection = document.createElement("section");
    commentsSection.className = "comment-list";
    commentsSection.hidden = true;
    const comments = document.createElement("div");
    comments.className = "comment-items";
    const commentForm = document.createElement("form");
    commentForm.className = "comment-form";
    const commentInput = document.createElement("input");
    commentInput.maxLength = 500;
    commentInput.placeholder = "Add a kind thought...";
    commentInput.setAttribute("aria-label", "Write a comment");
    commentInput.required = true;
    const commentSubmit = document.createElement("button");
    commentSubmit.className = "button button-outline";
    commentSubmit.type = "submit";
    commentSubmit.textContent = "Reply";
    commentForm.append(commentInput, commentSubmit);
    commentForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      commentSubmit.disabled = true;
      try {
        await api(`/posts/${post.id}/comments`, {
          method: "POST",
          body: JSON.stringify({ body: commentInput.value.trim() }),
        });
        commentInput.value = "";
        await Promise.all([loadComments(post.id, comments), loadFeed()]);
      } catch (error) {
        setMessage(postMessage, error.message);
      } finally {
        commentSubmit.disabled = false;
      }
    });
    commentsButton.addEventListener("click", async () => {
      commentsSection.hidden = !commentsSection.hidden;
      commentsButton.setAttribute("aria-expanded", String(!commentsSection.hidden));
      if (!commentsSection.hidden) await loadComments(post.id, comments);
    });
    actions.append(like, commentsButton);
    if (String(post.authorId) === String(state.user.id)) {
      const remove = document.createElement("button");
      remove.className = "post-action";
      remove.type = "button";
      remove.textContent = "Delete";
      remove.addEventListener("click", async () => {
        if (!window.confirm("Delete this post? This cannot be undone.")) return;
        try {
          await api(`/posts/${post.id}`, { method: "DELETE" });
          await loadFeed();
        } catch (error) {
          setMessage(postMessage, error.message);
        }
      });
      actions.append(remove);
    }
    commentsSection.append(comments, commentForm);
    card.append(meta, body, actions, commentsSection);
    list.append(card);
  }
}

async function loadFeed(scope = state.feedScope) {
  state.feedScope = scope;
  for (const tab of document.querySelectorAll(".feed-tab")) {
    const selected = tab.dataset.scope === scope;
    tab.classList.toggle("active", selected);
    tab.setAttribute("aria-pressed", String(selected));
  }
  try {
    const { posts } = await api(`/posts?scope=${encodeURIComponent(scope)}`);
    renderPosts(posts);
  } catch (error) {
    setMessage(postMessage, error.message);
  }
}

async function loadComments(postId, container) {
  try {
    const { comments } = await api(`/posts/${postId}/comments`);
    container.replaceChildren();
    if (!comments.length) {
      const empty = document.createElement("p");
      empty.className = "message-empty";
      empty.textContent = "Start the conversation with a kind thought.";
      container.append(empty);
      return;
    }
    for (const comment of comments) {
      const row = document.createElement("p");
      row.className = "comment";
      const author = document.createElement("strong");
      author.textContent = `@${comment.username} `;
      const body = document.createElement("span");
      body.textContent = comment.body;
      row.append(author, body);
      container.append(row);
    }
  } catch (error) {
    setMessage(postMessage, error.message);
  }
}

function renderMessages(messages) {
  const list = byId("message-list");
  list.replaceChildren();
  if (!messages.length) {
    const empty = document.createElement("p");
    empty.className = "message-empty";
    empty.textContent = "No messages yet. Send the first hello.";
    list.append(empty);
    return;
  }
  for (const message of messages) {
    const bubble = document.createElement("div");
    bubble.className = `message-bubble${message.senderUsername === state.user.username ? " mine" : ""}`;
    const sender = document.createElement("span");
    sender.className = "message-author";
    sender.textContent = message.senderUsername === state.user.username ? "You" : `@${message.senderUsername}`;
    const body = document.createElement("span");
    body.textContent = message.body;
    bubble.append(sender, body);
    list.append(bubble);
  }
  list.scrollTop = list.scrollHeight;
}

async function loadConversation(username) {
  state.recipient = username.trim().toLowerCase();
  byId("conversation-title").textContent = `A conversation with @${state.recipient}`;
  byId("conversation").hidden = false;
  setMessage(messageStatus, "");
  try {
    const { messages } = await api(`/messages/${encodeURIComponent(state.recipient)}`);
    renderMessages(messages);
  } catch (error) {
    byId("conversation").hidden = true;
    setMessage(messageStatus, error.message);
  }
}

async function loadConversations() {
  const list = byId("conversation-list");
  try {
    const { conversations } = await api("/conversations");
    list.replaceChildren();
    if (!conversations.length) {
      const empty = document.createElement("p");
      empty.className = "message-empty";
      empty.textContent = "Your conversations will show up here.";
      list.append(empty);
      return;
    }
    for (const conversation of conversations) {
      const button = document.createElement("button");
      button.className = "conversation-item";
      button.type = "button";
      const username = document.createElement("strong");
      username.textContent = `${conversation.displayName} · @${conversation.username}`;
      const latest = document.createElement("span");
      latest.textContent = conversation.body;
      button.append(username, latest);
      button.addEventListener("click", async () => {
        byId("recipient-username").value = conversation.username;
        await loadConversation(conversation.username);
      });
      list.append(button);
    }
  } catch (error) {
    list.replaceChildren();
    const message = document.createElement("p");
    message.className = "message-empty";
    message.textContent = error.message;
    list.append(message);
  }
}

async function searchPeople(query) {
  const results = byId("people-results");
  const preview = byId("profile-preview");
  preview.hidden = true;
  results.replaceChildren();
  try {
    const { users } = await api(`/users?q=${encodeURIComponent(query.trim().toLowerCase())}`);
    if (!users.length) {
      const empty = document.createElement("p");
      empty.className = "message-empty";
      empty.textContent = "No one found yet. Try another username.";
      results.append(empty);
      return;
    }
    for (const user of users) {
      const row = document.createElement("div");
      row.className = "person-result";
      const avatar = document.createElement("span");
      avatar.className = "post-avatar";
      avatar.textContent = user.displayName.slice(0, 1).toUpperCase();
      const copy = document.createElement("div");
      copy.className = "person-copy";
      const name = document.createElement("span");
      name.className = "person-name";
      name.textContent = `${user.displayName} · @${user.username}`;
      const bio = document.createElement("span");
      bio.className = "person-bio";
      bio.textContent = user.bio || "A new neighbor.";
      copy.append(name, bio);
      const actions = document.createElement("div");
      actions.className = "person-actions";
      const view = document.createElement("button");
      view.className = "button button-outline";
      view.type = "button";
      view.textContent = "Profile";
      view.addEventListener("click", () => showProfile(user.username));
      const follow = document.createElement("button");
      follow.className = "button button-primary";
      follow.type = "button";
      follow.textContent = user.isFollowing ? "Following" : "Follow";
      follow.addEventListener("click", async () => {
        follow.disabled = true;
        try {
          await api(`/users/${encodeURIComponent(user.username)}/follow`, {
            method: user.isFollowing ? "DELETE" : "POST",
          });
          await Promise.all([searchPeople(query), loadFeed()]);
        } catch (error) {
          setMessage(byId("people-status"), error.message);
          follow.disabled = false;
        }
      });
      actions.append(view, follow);
      row.append(avatar, copy, actions);
      results.append(row);
    }
  } catch (error) {
    setMessage(byId("people-status"), error.message);
  }
}

async function showProfile(username) {
  const preview = byId("profile-preview");
  try {
    const { profile } = await api(`/users/${encodeURIComponent(username)}`);
    preview.replaceChildren();
    const title = document.createElement("h3");
    title.textContent = `${profile.displayName} · @${profile.username}`;
    const bio = document.createElement("p");
    bio.textContent = profile.bio || "A new neighbor.";
    const stats = document.createElement("div");
    stats.className = "profile-stats";
    stats.textContent = `${profile.followersCount} followers · ${profile.followingCount} following`;
    const actions = document.createElement("div");
    actions.className = "person-actions";
    if (String(profile.id) !== String(state.user.id)) {
      const follow = document.createElement("button");
      follow.className = "button button-outline";
      follow.type = "button";
      follow.textContent = profile.isFollowing ? "Unfollow" : "Follow";
      follow.addEventListener("click", async () => {
        follow.disabled = true;
        try {
          await api(`/users/${encodeURIComponent(profile.username)}/follow`, {
            method: profile.isFollowing ? "DELETE" : "POST",
          });
          await showProfile(profile.username);
          await loadFeed();
        } catch (error) {
          setMessage(byId("people-status"), error.message);
          follow.disabled = false;
        }
      });
      const message = document.createElement("button");
      message.className = "button button-primary";
      message.type = "button";
      message.textContent = "Message";
      message.addEventListener("click", async () => {
        byId("recipient-username").value = profile.username;
        await loadConversation(profile.username);
        byId("message-body").focus();
      });
      actions.append(follow, message);
    }
    preview.append(title, bio, stats, actions);
    preview.hidden = false;
  } catch (error) {
    setMessage(byId("people-status"), error.message);
  }
}

byId("login-tab").addEventListener("click", () => setAuthMode("login"));
byId("register-tab").addEventListener("click", () => setAuthMode("register"));
byId("logout-button").addEventListener("click", () => signOut(true));
byId("profile-button").addEventListener("click", () => {
  byId("profile-display-name").value = state.user.displayName;
  byId("profile-bio").value = state.user.bio || "";
  setMessage(byId("profile-status"), "");
  byId("profile-dialog").showModal();
});
byId("profile-close").addEventListener("click", () => byId("profile-dialog").close());
byId("refresh-inbox").addEventListener("click", loadConversations);
for (const tab of document.querySelectorAll(".feed-tab")) {
  tab.addEventListener("click", () => loadFeed(tab.dataset.scope));
}

byId("profile-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const payload = {
    displayName: byId("profile-display-name").value.trim(),
    bio: byId("profile-bio").value.trim(),
  };
  try {
    const { user } = await api("/me", { method: "PATCH", body: JSON.stringify(payload) });
    state.user = user;
    byId("compose-avatar").textContent = user.displayName.slice(0, 1).toUpperCase();
    byId("profile-dialog").close();
    setMessage(postMessage, "Profile saved.", false);
    await loadFeed();
  } catch (error) {
    setMessage(byId("profile-status"), error.message);
  }
});

byId("auth-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  const register = state.authMode === "register";
  const payload = {
    username: form.get("username"),
    password: form.get("password"),
    ...(register ? { displayName: form.get("displayName") } : {}),
  };
  try {
    const result = await api(register ? "/auth/register" : "/auth/login", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    state.token = result.token;
    localStorage.setItem("messenga-token", state.token);
    showSignedIn(result.user);
    event.currentTarget.reset();
  } catch (error) {
    setMessage(authMessage, error.message);
  }
});

byId("post-body").addEventListener("input", (event) => {
  byId("post-count").textContent = `${event.currentTarget.value.length} / 500`;
});

byId("post-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const body = byId("post-body").value.trim();
  try {
    await api("/posts", { method: "POST", body: JSON.stringify({ body }) });
    byId("post-body").value = "";
    byId("post-count").textContent = "0 / 500";
    setMessage(postMessage, "Your thought is out there.", false);
    await loadFeed();
  } catch (error) {
    setMessage(postMessage, error.message);
  }
});

byId("recipient-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  await loadConversation(byId("recipient-username").value);
});

byId("people-search-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  setMessage(byId("people-status"), "");
  await searchPeople(byId("people-query").value);
});

byId("message-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const body = byId("message-body").value.trim();
  try {
    await api("/messages", {
      method: "POST",
      body: JSON.stringify({ toUsername: state.recipient, body }),
    });
    byId("message-body").value = "";
    setMessage(messageStatus, "Message sent.", false);
    await Promise.all([loadConversation(state.recipient), loadConversations()]);
  } catch (error) {
    setMessage(messageStatus, error.message);
  }
});

if (state.token) {
  api("/me").then(({ user }) => showSignedIn(user)).catch(() => signOut());
}
checkApiStatus();
