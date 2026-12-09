import { once } from "node:events";
import pgMem from "pg-mem";
import { createApp, initializeDatabase } from "../backend/server.js";

const requestCount = 120;
const concurrency = 12;
const secret = "local-dual-instance-test-secret-at-least-32-chars";

async function listen(app) {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    server,
    origin: `http://127.0.0.1:${server.address().port}`,
  };
}

async function close(server) {
  if (!server) return;
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

async function request(origin, path, { method = "GET", token, body } = {}) {
  const response = await fetch(new URL(path, origin), {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`${method} ${path} failed with ${response.status}: ${data.error || response.statusText}`);
  }
  return data;
}

async function run() {
  const { Pool } = pgMem.newDb().adapters.createPg();
  const pool = new Pool();
  let instanceA;
  let instanceB;
  try {
    await initializeDatabase(pool);
    const options = { pool, jwtSecret: secret, authLimit: 100, generalLimit: 2000, messageLimit: 1000 };
    instanceA = await listen(createApp(options));
    instanceB = await listen(createApp(options));

    const suffix = Date.now().toString(36);
    const userA = await request(instanceA.origin, "/api/auth/register", {
      method: "POST",
      body: { username: `instancea_${suffix}`, password: "local-dual-test-password-a" },
    });
    const userB = await request(instanceB.origin, "/api/auth/register", {
      method: "POST",
      body: { username: `instanceb_${suffix}`, password: "local-dual-test-password-b" },
    });

    const crossLoginA = await request(instanceB.origin, "/api/me", { token: userA.token });
    const crossLoginB = await request(instanceA.origin, "/api/me", { token: userB.token });
    if (crossLoginA.user.username !== userA.user.username || crossLoginB.user.username !== userB.user.username) {
      throw new Error("A session created on one instance was not accepted by the other.");
    }

    const created = await request(instanceA.origin, "/api/posts", {
      method: "POST",
      token: userA.token,
      body: { body: "Shared between both local API instances." },
    });
    await request(instanceB.origin, `/api/users/${userA.user.username}/follow`, {
      method: "POST",
      token: userB.token,
    });
    await request(instanceB.origin, `/api/posts/${created.post.id}/like`, {
      method: "POST",
      token: userB.token,
    });
    await request(instanceB.origin, `/api/posts/${created.post.id}/comments`, {
      method: "POST",
      token: userB.token,
      body: { body: "Cross-instance comment." },
    });
    await request(instanceB.origin, "/api/messages", {
      method: "POST",
      token: userA.token,
      body: { toUsername: userB.user.username, body: "Cross-instance hello." },
    });

    const [feedFromB, followingFromB, messagesFromA, inboxFromA] = await Promise.all([
      request(instanceB.origin, "/api/posts", { token: userA.token }),
      request(instanceB.origin, "/api/posts?scope=following", { token: userB.token }),
      request(instanceA.origin, `/api/messages/${userA.user.username}`, { token: userB.token }),
      request(instanceA.origin, "/api/conversations", { token: userB.token }),
    ]);
    const sharedPost = feedFromB.posts.find((post) => String(post.id) === String(created.post.id));
    const followedPost = followingFromB.posts.find((post) => String(post.id) === String(created.post.id));
    if (!sharedPost || !followedPost || !followedPost.likedByMe || Number(followedPost.commentsCount) !== 1) {
      throw new Error("The shared post, follow, like, or comment was not visible across instances.");
    }
    if (!messagesFromA.messages.some((message) => message.body === "Cross-instance hello.")) {
      throw new Error("A message sent through one instance was not visible through the other.");
    }
    if (!inboxFromA.conversations.some((conversation) => conversation.username === userA.user.username)) {
      throw new Error("The shared conversation was missing from the inbox.");
    }

    const routes = [
      { instance: instanceA, path: "/api/posts", token: userA.token },
      { instance: instanceB, path: "/api/posts?scope=following", token: userB.token },
      { instance: instanceA, path: `/api/messages/${userA.user.username}`, token: userB.token },
      { instance: instanceB, path: "/api/conversations", token: userB.token },
    ];
    let nextRequest = 0;
    let completed = 0;
    const failures = [];
    const perInstance = { A: 0, B: 0 };
    const latencies = [];
    const startedAt = performance.now();
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (true) {
        const index = nextRequest++;
        if (index >= requestCount) return;
        const route = routes[index % routes.length];
        const startedRequest = performance.now();
        try {
          await request(route.instance.origin, route.path, { token: route.token });
          completed += 1;
          perInstance[route.instance === instanceA ? "A" : "B"] += 1;
          latencies.push(performance.now() - startedRequest);
        } catch (error) {
          failures.push(error.message);
        }
      }
    }));
    const durationMs = performance.now() - startedAt;
    latencies.sort((a, b) => a - b);
    const percentile = (fraction) => Math.round(
      latencies[Math.min(latencies.length - 1, Math.ceil(latencies.length * fraction) - 1)],
    );
    console.log(JSON.stringify({
      mode: "two local API listeners sharing one in-memory PostgreSQL-compatible database",
      crossInstanceChecks: ["sessions", "feed", "follows", "likes", "comments", "messages", "inbox"],
      requests: requestCount,
      concurrency,
      perInstance,
      completed,
      failures: failures.length,
      durationMs: Math.round(durationMs),
      requestsPerSecond: Number((completed / (durationMs / 1000)).toFixed(1)),
      latencyMs: { p50: percentile(0.5), p95: percentile(0.95), max: Math.round(latencies.at(-1)) },
      firstFailure: failures[0] || null,
      limitation: "This verifies app-level sharing in one process; it is not a two-host or production-capacity benchmark.",
    }, null, 2));
    if (failures.length) process.exitCode = 1;
  } finally {
    await Promise.all([close(instanceA?.server), close(instanceB?.server)]);
    await pool.end();
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
