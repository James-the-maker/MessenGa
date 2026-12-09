import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import pgMem from "pg-mem";
import { createApp, initializeDatabase } from "./server.js";

const { Pool } = pgMem.newDb().adapters.createPg();
const pool = new Pool();
const secret = "test-secret-with-more-than-thirty-two-characters";
let server;
let baseUrl;
let aliceToken;
let bobToken;

before(async () => {
  await initializeDatabase(pool);
  server = createApp({ pool, jwtSecret: secret }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const alice = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "Alice_1", password: "a-very-long-password", displayName: "Alice" }),
  });
  assert.equal(alice.status, 201);
  aliceToken = (await alice.json()).token;

  const bob = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "bob_22", password: "another-long-password", displayName: "Bob" }),
  });
  assert.equal(bob.status, 201);
  bobToken = (await bob.json()).token;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await pool.end();
});

test("validates account inputs and rejects duplicate usernames", async () => {
  const invalid = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "ab", password: "short" }),
  });
  assert.equal(invalid.status, 400);

  const tooLong = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "long_pass", password: "p".repeat(73) }),
  });
  assert.equal(tooLong.status, 400);

  const duplicate = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "ALICE_1", password: "a-different-long-password" }),
  });
  assert.equal(duplicate.status, 409);

  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "ALICE_1", password: "a-very-long-password" }),
  });
  assert.equal(login.status, 200);
});

test("protects the feed and creates posts for the authenticated user", async () => {
  const unauthorized = await fetch(`${baseUrl}/api/posts`);
  assert.equal(unauthorized.status, 401);

  const created = await fetch(`${baseUrl}/api/posts`, {
    method: "POST",
    headers: { authorization: `Bearer ${aliceToken}`, "content-type": "application/json" },
    body: JSON.stringify({ body: "Hello from the feed" }),
  });
  assert.equal(created.status, 201);

  const feed = await fetch(`${baseUrl}/api/posts`, {
    headers: { authorization: `Bearer ${bobToken}` },
  });
  assert.equal(feed.status, 200);
  const { posts } = await feed.json();
  assert.equal(posts[0].body, "Hello from the feed");
  assert.equal(posts[0].username, "alice_1");
});

test("delivers username-addressed messages only to participants", async () => {
  const sent = await fetch(`${baseUrl}/api/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${aliceToken}`, "content-type": "application/json" },
    body: JSON.stringify({ toUsername: "BOB_22", body: "Hi Bob" }),
  });
  assert.equal(sent.status, 201);

  const received = await fetch(`${baseUrl}/api/messages/alice_1`, {
    headers: { authorization: `Bearer ${bobToken}` },
  });
  assert.equal(received.status, 200);
  const { messages } = await received.json();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].body, "Hi Bob");
  assert.equal(messages[0].senderUsername, "alice_1");

  const inbox = await fetch(`${baseUrl}/api/conversations`, {
    headers: { authorization: `Bearer ${bobToken}` },
  });
  assert.equal(inbox.status, 200);
  const { conversations } = await inbox.json();
  assert.equal(conversations[0].username, "alice_1");

  const missing = await fetch(`${baseUrl}/api/messages/nobody_99`, {
    headers: { authorization: `Bearer ${bobToken}` },
  });
  assert.equal(missing.status, 404);
});

test("supports profiles, following feeds, likes, and comments", async () => {
  const updated = await fetch(`${baseUrl}/api/me`, {
    method: "PATCH",
    headers: { authorization: `Bearer ${bobToken}`, "content-type": "application/json" },
    body: JSON.stringify({ displayName: "Bobby", bio: "Here for the small moments." }),
  });
  assert.equal(updated.status, 200);
  assert.equal((await updated.json()).user.displayName, "Bobby");

  const search = await fetch(`${baseUrl}/api/users?q=ali`, {
    headers: { authorization: `Bearer ${bobToken}` },
  });
  assert.equal(search.status, 200);
  assert.equal((await search.json()).users[0].username, "alice_1");

  const followed = await fetch(`${baseUrl}/api/users/alice_1/follow`, {
    method: "POST",
    headers: { authorization: `Bearer ${bobToken}` },
  });
  assert.equal(followed.status, 204);
  const followingFeed = await fetch(`${baseUrl}/api/posts?scope=following`, {
    headers: { authorization: `Bearer ${bobToken}` },
  });
  assert.equal((await followingFeed.json()).posts.length, 1);

  const liked = await fetch(`${baseUrl}/api/posts/1/like`, {
    method: "POST",
    headers: { authorization: `Bearer ${bobToken}` },
  });
  assert.equal(liked.status, 204);
  const comment = await fetch(`${baseUrl}/api/posts/1/comments`, {
    method: "POST",
    headers: { authorization: `Bearer ${bobToken}`, "content-type": "application/json" },
    body: JSON.stringify({ body: "A nice first post." }),
  });
  assert.equal(comment.status, 201);

  const updatedFeed = await fetch(`${baseUrl}/api/posts`, {
    headers: { authorization: `Bearer ${bobToken}` },
  });
  const { posts } = await updatedFeed.json();
  assert.equal(posts[0].likedByMe, true);
  assert.equal(Number(posts[0].likesCount), 1);
  assert.equal(Number(posts[0].commentsCount), 1);

  const unfollowed = await fetch(`${baseUrl}/api/users/alice_1/follow`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${bobToken}` },
  });
  assert.equal(unfollowed.status, 204);
  const emptyFollowingFeed = await fetch(`${baseUrl}/api/posts?scope=following`, {
    headers: { authorization: `Bearer ${bobToken}` },
  });
  assert.deepEqual((await emptyFollowingFeed.json()).posts, []);
});

test("revokes a signed-in session on logout", async () => {
  const logout = await fetch(`${baseUrl}/api/auth/logout`, {
    method: "POST",
    headers: { authorization: `Bearer ${aliceToken}` },
  });
  assert.equal(logout.status, 204);

  const me = await fetch(`${baseUrl}/api/me`, {
    headers: { authorization: `Bearer ${aliceToken}` },
  });
  assert.equal(me.status, 401);
});
