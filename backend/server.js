import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import bcrypt from "bcryptjs";
import cors from "cors";
import express from "express";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import jwt from "jsonwebtoken";
import pg from "pg";

const { Pool } = pg;
const usernamePattern = /^[a-zA-Z0-9_]{3,24}$/;

export async function createPool({ useInMemoryDb = false } = {}) {
  if (useInMemoryDb) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("The in-memory database is disabled in production.");
    }
    const pgMem = await import("pg-mem");
    const newDb = pgMem.newDb ?? pgMem.default.newDb;
    const { Pool: MemoryPool } = newDb().adapters.createPg();
    return new MemoryPool();
  }

  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required.");
  }
  const ssl = process.env.PGSSLMODE === "require"
    ? { rejectUnauthorized: false }
    : process.env.NODE_ENV === "production"
      ? { rejectUnauthorized: true }
      : undefined;
  return new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl,
  });
}

export async function initializeDatabase(pool) {
  const schema = await readFile(new URL("./schema.sql", import.meta.url), "utf8");
  await pool.query(schema);
}

export function createApp({
  pool,
  jwtSecret,
  origins = ["http://localhost:8000", "http://127.0.0.1:8000"],
  authLimit = 20,
  generalLimit = 300,
  messageLimit = 60,
} = {}) {
  if (!pool) throw new Error("A database pool is required.");
  if (!jwtSecret || jwtSecret.length < 32) throw new Error("JWT_SECRET must be at least 32 characters.");

  const app = express();
  const allowedOrigins = new Set(origins);
  app.disable("x-powered-by");
  if (process.env.TRUST_PROXY === "1") app.set("trust proxy", 1);
  app.use(helmet());
  app.use(cors({
    origin(origin, callback) {
      callback(null, !origin || allowedOrigins.has(origin));
    },
    methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  }));
  app.use(express.json({ limit: "16kb" }));
  app.use(rateLimit({ windowMs: 60_000, limit: generalLimit, standardHeaders: "draft-8", legacyHeaders: false }));

  const authRateLimit = rateLimit({
    windowMs: 15 * 60_000,
    limit: authLimit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
  });
  const messageRateLimit = rateLimit({
    windowMs: 60_000,
    limit: messageLimit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
  });

  async function authenticate(req, res, next) {
    const authorization = req.get("authorization") ?? "";
    const [scheme, token] = authorization.split(" ");
    if (scheme !== "Bearer" || !token) {
      return res.status(401).json({ error: "Sign in to continue." });
    }
    try {
      req.user = jwt.verify(token, jwtSecret);
      if (!req.user.jti || !req.user.sub) {
        return res.status(401).json({ error: "Your session is invalid or expired. Sign in again." });
      }
      const session = await pool.query(
        `SELECT token_id FROM user_sessions
         WHERE token_id = $1 AND user_id = $2 AND revoked_at IS NULL AND expires_at > NOW()`,
        [req.user.jti, req.user.sub],
      );
      if (!session.rows[0]) return res.status(401).json({ error: "Your session has ended. Sign in again." });
      return next();
    } catch (error) {
      if (req.user) return next(error);
      return res.status(401).json({ error: "Your session is invalid or expired. Sign in again." });
    }
  }

  async function issueToken(user) {
    const tokenId = randomUUID();
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await pool.query(
      "INSERT INTO user_sessions (token_id, user_id, expires_at) VALUES ($1, $2, $3)",
      [tokenId, user.id, expiresAt],
    );
    return jwt.sign({ sub: String(user.id), username: user.username }, jwtSecret, {
      expiresIn: "7d",
      jwtid: tokenId,
    });
  }

  app.get("/api/health", async (_req, res, next) => {
    try {
      await pool.query("SELECT 1");
      res.json({ status: "ok" });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/auth/register", authRateLimit, async (req, res, next) => {
    try {
      const username = typeof req.body?.username === "string" ? req.body.username.trim().toLowerCase() : "";
      const password = req.body?.password;
      const displayName = typeof req.body?.displayName === "string"
        ? req.body.displayName.trim()
        : username;
      if (!usernamePattern.test(username)) {
        return res.status(400).json({ error: "Username must be 3–24 letters, numbers, or underscores." });
      }
      if (typeof password !== "string" || password.length < 12 || Buffer.byteLength(password, "utf8") > 72) {
        return res.status(400).json({ error: "Password must be at least 12 characters and no more than 72 UTF-8 bytes." });
      }
      if (displayName.length < 1 || displayName.length > 40) {
        return res.status(400).json({ error: "Display name must be 1–40 characters." });
      }
      const passwordHash = await bcrypt.hash(password, 12);
      const result = await pool.query(
        `INSERT INTO users (username, display_name, password_hash)
         VALUES ($1, $2, $3)
         RETURNING id, username, display_name AS "displayName"`,
        [username, displayName, passwordHash],
      );
      const user = result.rows[0];
      return res.status(201).json({ user, token: await issueToken(user) });
    } catch (error) {
      if (error.code === "23505") return res.status(409).json({ error: "That username is already taken." });
      return next(error);
    }
  });

  app.post("/api/auth/login", authRateLimit, async (req, res, next) => {
    try {
      const username = typeof req.body?.username === "string" ? req.body.username.trim().toLowerCase() : "";
      const password = req.body?.password;
      if (!usernamePattern.test(username) || typeof password !== "string" || Buffer.byteLength(password, "utf8") > 72) {
        return res.status(401).json({ error: "Username or password is incorrect." });
      }
      const result = await pool.query(
        "SELECT id, username, display_name AS \"displayName\", password_hash FROM users WHERE username = $1",
        [username],
      );
      const user = result.rows[0];
      if (!user || !(await bcrypt.compare(password, user.password_hash))) {
        return res.status(401).json({ error: "Username or password is incorrect." });
      }
      return res.json({
        user: { id: user.id, username: user.username, displayName: user.displayName },
        token: await issueToken(user),
      });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/me", authenticate, async (req, res, next) => {
    try {
      const result = await pool.query(
        'SELECT id, username, display_name AS "displayName", bio FROM users WHERE id = $1',
        [req.user.sub],
      );
      if (!result.rows[0]) return res.status(401).json({ error: "Account no longer exists." });
      return res.json({ user: result.rows[0] });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/auth/logout", authenticate, async (req, res, next) => {
    try {
      await pool.query(
        "UPDATE user_sessions SET revoked_at = NOW() WHERE token_id = $1",
        [req.user.jti],
      );
      return res.status(204).end();
    } catch (error) {
      return next(error);
    }
  });

  app.patch("/api/me", authenticate, async (req, res, next) => {
    try {
      const displayName = typeof req.body?.displayName === "string" ? req.body.displayName.trim() : "";
      const bio = typeof req.body?.bio === "string" ? req.body.bio.trim() : "";
      if (displayName.length < 1 || displayName.length > 40) {
        return res.status(400).json({ error: "Display name must be 1–40 characters." });
      }
      if (bio.length > 160) return res.status(400).json({ error: "Bio must be 160 characters or fewer." });
      const result = await pool.query(
        `UPDATE users SET display_name = $2, bio = $3
         WHERE id = $1 RETURNING id, username, display_name AS "displayName", bio`,
        [req.user.sub, displayName, bio],
      );
      return res.json({ user: result.rows[0] });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/users", authenticate, async (req, res, next) => {
    try {
      const query = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase() : "";
      if (query.length < 2 || query.length > 24 || !/^[a-z0-9_]+$/.test(query)) {
        return res.status(400).json({ error: "Search with 2–24 letters, numbers, or underscores." });
      }
      const result = await pool.query(
        `SELECT id, username, display_name AS "displayName", bio
         FROM users
         WHERE id <> $2 AND username LIKE $1
         ORDER BY username
         LIMIT 20`,
        [`${query}%`, req.user.sub],
      );
      if (!result.rows.length) return res.json({ users: [] });
      const placeholders = result.rows.map((_, index) => `$${index + 2}`).join(", ");
      const following = await pool.query(
        `SELECT followed_id FROM follows WHERE follower_id = $1 AND followed_id IN (${placeholders})`,
        [req.user.sub, ...result.rows.map((user) => user.id)],
      );
      const followingIds = new Set(following.rows.map((row) => String(row.followed_id)));
      return res.json({
        users: result.rows.map((user) => ({ ...user, isFollowing: followingIds.has(String(user.id)) })),
      });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/users/:username", authenticate, async (req, res, next) => {
    try {
      const username = req.params.username.trim().toLowerCase();
      if (!usernamePattern.test(username)) return res.status(400).json({ error: "Enter a valid username." });
      const result = await pool.query(
        `SELECT id, username, display_name AS "displayName", bio
         FROM users WHERE username = $1`,
        [username],
      );
      if (!result.rows[0]) return res.status(404).json({ error: "No account found for that username." });
      const user = result.rows[0];
      const [followers, following, relation] = await Promise.all([
        pool.query("SELECT COUNT(*) AS count FROM follows WHERE followed_id = $1", [user.id]),
        pool.query("SELECT COUNT(*) AS count FROM follows WHERE follower_id = $1", [user.id]),
        pool.query("SELECT 1 FROM follows WHERE follower_id = $1 AND followed_id = $2", [req.user.sub, user.id]),
      ]);
      return res.json({
        profile: {
          ...user,
          followersCount: followers.rows[0].count,
          followingCount: following.rows[0].count,
          isFollowing: Boolean(relation.rows[0]),
        },
      });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/users/:username/follow", authenticate, async (req, res, next) => {
    try {
      const username = req.params.username.trim().toLowerCase();
      if (!usernamePattern.test(username)) return res.status(400).json({ error: "Enter a valid username." });
      const followed = await pool.query("SELECT id FROM users WHERE username = $1", [username]);
      if (!followed.rows[0]) return res.status(404).json({ error: "No account found for that username." });
      if (String(followed.rows[0].id) === String(req.user.sub)) {
        return res.status(400).json({ error: "You cannot follow yourself." });
      }
      await pool.query(
        "INSERT INTO follows (follower_id, followed_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
        [req.user.sub, followed.rows[0].id],
      );
      return res.status(204).end();
    } catch (error) {
      return next(error);
    }
  });

  app.delete("/api/users/:username/follow", authenticate, async (req, res, next) => {
    try {
      const username = req.params.username.trim().toLowerCase();
      if (!usernamePattern.test(username)) return res.status(400).json({ error: "Enter a valid username." });
      const followed = await pool.query("SELECT id FROM users WHERE username = $1", [username]);
      if (!followed.rows[0]) return res.status(404).json({ error: "No account found for that username." });
      await pool.query(
        "DELETE FROM follows WHERE follower_id = $1 AND followed_id = $2",
        [req.user.sub, followed.rows[0].id],
      );
      return res.status(204).end();
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/posts", authenticate, async (req, res, next) => {
    try {
      const parsedLimit = Number.parseInt(req.query.limit, 10);
      const limit = Number.isInteger(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 50) : 30;
      const scope = req.query.scope === undefined ? "all" : req.query.scope;
      if (!["all", "following"].includes(scope)) return res.status(400).json({ error: "Feed scope must be all or following." });
      const result = await pool.query(
        `SELECT p.id, p.body, p.created_at AS "createdAt",
                u.id AS "authorId", u.username, u.display_name AS "displayName"
         FROM posts p JOIN users u ON u.id = p.author_id
         LEFT JOIN follows f ON f.followed_id = p.author_id AND f.follower_id = $3
         WHERE $2 = 'all' OR f.followed_id IS NOT NULL
         ORDER BY p.created_at DESC, p.id DESC
         LIMIT $1`,
        [limit, scope, req.user.sub],
      );
      if (!result.rows.length) return res.json({ posts: [] });
      const placeholders = result.rows.map((_, index) => `$${index + 1}`).join(", ");
      const ids = result.rows.map((post) => post.id);
      const [likes, comments, mine] = await Promise.all([
        pool.query(
          `SELECT post_id, COUNT(*) AS count FROM post_likes
           WHERE post_id IN (${placeholders}) GROUP BY post_id`,
          ids,
        ),
        pool.query(
          `SELECT post_id, COUNT(*) AS count FROM comments
           WHERE post_id IN (${placeholders}) GROUP BY post_id`,
          ids,
        ),
        pool.query(
          `SELECT post_id FROM post_likes WHERE user_id = $${ids.length + 1}
           AND post_id IN (${placeholders})`,
          [...ids, req.user.sub],
        ),
      ]);
      const likesByPost = new Map(likes.rows.map((row) => [String(row.post_id), row.count]));
      const commentsByPost = new Map(comments.rows.map((row) => [String(row.post_id), row.count]));
      const likedIds = new Set(mine.rows.map((row) => String(row.post_id)));
      return res.json({
        posts: result.rows.map((post) => ({
          ...post,
          likesCount: likesByPost.get(String(post.id)) ?? "0",
          commentsCount: commentsByPost.get(String(post.id)) ?? "0",
          likedByMe: likedIds.has(String(post.id)),
        })),
      });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/posts", authenticate, async (req, res, next) => {
    try {
      const body = typeof req.body?.body === "string" ? req.body.body.trim() : "";
      if (body.length < 1 || body.length > 500) {
        return res.status(400).json({ error: "Posts must be between 1 and 500 characters." });
      }
      const result = await pool.query(
        `INSERT INTO posts (author_id, body)
         VALUES ($1, $2)
         RETURNING id, body, created_at AS "createdAt"`,
        [req.user.sub, body],
      );
      return res.status(201).json({
        post: {
          ...result.rows[0],
          authorId: req.user.sub,
          username: req.user.username,
          displayName: req.user.username,
          likesCount: "0",
          commentsCount: "0",
          likedByMe: false,
        },
      });
    } catch (error) {
      return next(error);
    }
  });

  app.delete("/api/posts/:postId", authenticate, async (req, res, next) => {
    try {
      if (!/^\d+$/.test(req.params.postId)) return res.status(400).json({ error: "Invalid post." });
      const result = await pool.query(
        "DELETE FROM posts WHERE id = $1 AND author_id = $2 RETURNING id",
        [req.params.postId, req.user.sub],
      );
      if (!result.rows[0]) return res.status(404).json({ error: "Post not found." });
      return res.status(204).end();
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/posts/:postId/like", authenticate, async (req, res, next) => {
    try {
      if (!/^\d+$/.test(req.params.postId)) return res.status(400).json({ error: "Invalid post." });
      const result = await pool.query("SELECT id FROM posts WHERE id = $1", [req.params.postId]);
      if (!result.rows[0]) return res.status(404).json({ error: "Post not found." });
      await pool.query(
        "INSERT INTO post_likes (user_id, post_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
        [req.user.sub, req.params.postId],
      );
      return res.status(204).end();
    } catch (error) {
      return next(error);
    }
  });

  app.delete("/api/posts/:postId/like", authenticate, async (req, res, next) => {
    try {
      if (!/^\d+$/.test(req.params.postId)) return res.status(400).json({ error: "Invalid post." });
      await pool.query(
        "DELETE FROM post_likes WHERE user_id = $1 AND post_id = $2",
        [req.user.sub, req.params.postId],
      );
      return res.status(204).end();
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/posts/:postId/comments", authenticate, async (req, res, next) => {
    try {
      if (!/^\d+$/.test(req.params.postId)) return res.status(400).json({ error: "Invalid post." });
      const result = await pool.query(
        `SELECT c.id, c.body, c.created_at AS "createdAt",
                u.id AS "authorId", u.username, u.display_name AS "displayName"
         FROM comments c JOIN users u ON u.id = c.author_id
         WHERE c.post_id = $1 ORDER BY c.created_at, c.id LIMIT 100`,
        [req.params.postId],
      );
      return res.json({ comments: result.rows });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/posts/:postId/comments", authenticate, async (req, res, next) => {
    try {
      if (!/^\d+$/.test(req.params.postId)) return res.status(400).json({ error: "Invalid post." });
      const body = typeof req.body?.body === "string" ? req.body.body.trim() : "";
      if (body.length < 1 || body.length > 500) {
        return res.status(400).json({ error: "Comments must be between 1 and 500 characters." });
      }
      const post = await pool.query("SELECT id FROM posts WHERE id = $1", [req.params.postId]);
      if (!post.rows[0]) return res.status(404).json({ error: "Post not found." });
      const result = await pool.query(
        `INSERT INTO comments (post_id, author_id, body)
         VALUES ($1, $2, $3)
         RETURNING id, post_id AS "postId", body, created_at AS "createdAt"`,
        [req.params.postId, req.user.sub, body],
      );
      return res.status(201).json({
        comment: {
          ...result.rows[0],
          authorId: req.user.sub,
          username: req.user.username,
          displayName: req.user.username,
        },
      });
    } catch (error) {
      return next(error);
    }
  });

  app.delete("/api/comments/:commentId", authenticate, async (req, res, next) => {
    try {
      if (!/^\d+$/.test(req.params.commentId)) return res.status(400).json({ error: "Invalid comment." });
      const result = await pool.query(
        "DELETE FROM comments WHERE id = $1 AND author_id = $2 RETURNING id",
        [req.params.commentId, req.user.sub],
      );
      if (!result.rows[0]) return res.status(404).json({ error: "Comment not found." });
      return res.status(204).end();
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/conversations", authenticate, async (req, res, next) => {
    try {
      const result = await pool.query(
        `SELECT m.id, m.body, m.created_at AS "createdAt",
                CASE WHEN m.sender_id = $1 THEN recipient.id ELSE sender.id END AS "userId",
                CASE WHEN m.sender_id = $1 THEN recipient.username ELSE sender.username END AS username,
                CASE WHEN m.sender_id = $1 THEN recipient.display_name ELSE sender.display_name END AS "displayName"
         FROM messages m
         JOIN users sender ON sender.id = m.sender_id
         JOIN users recipient ON recipient.id = m.recipient_id
         WHERE m.sender_id = $1 OR m.recipient_id = $1
         ORDER BY m.created_at DESC, m.id DESC
         LIMIT 100`,
        [req.user.sub],
      );
      const latestByUser = new Map();
      for (const row of result.rows) {
        if (!latestByUser.has(String(row.userId))) latestByUser.set(String(row.userId), row);
      }
      return res.json({ conversations: [...latestByUser.values()] });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/messages/:username", authenticate, messageRateLimit, async (req, res, next) => {
    try {
      const username = req.params.username.trim().toLowerCase();
      if (!usernamePattern.test(username)) return res.status(400).json({ error: "Enter a valid username." });
      const recipient = await pool.query("SELECT id FROM users WHERE username = $1", [username]);
      if (!recipient.rows[0]) return res.status(404).json({ error: "No account found for that username." });
      const result = await pool.query(
        `SELECT m.id, m.body, m.created_at AS "createdAt",
                sender.username AS "senderUsername",
                recipient.username AS "recipientUsername"
         FROM messages m
         JOIN users sender ON sender.id = m.sender_id
         JOIN users recipient ON recipient.id = m.recipient_id
         WHERE (m.sender_id = $1 AND m.recipient_id = $2)
            OR (m.sender_id = $2 AND m.recipient_id = $1)
         ORDER BY m.created_at DESC, m.id DESC
         LIMIT 100`,
        [req.user.sub, recipient.rows[0].id],
      );
      return res.json({ messages: result.rows.reverse() });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/messages", authenticate, messageRateLimit, async (req, res, next) => {
    try {
      const username = typeof req.body?.toUsername === "string"
        ? req.body.toUsername.trim().toLowerCase()
        : "";
      const body = typeof req.body?.body === "string" ? req.body.body.trim() : "";
      if (!usernamePattern.test(username)) return res.status(400).json({ error: "Enter a valid recipient username." });
      if (body.length < 1 || body.length > 2000) {
        return res.status(400).json({ error: "Messages must be between 1 and 2000 characters." });
      }
      const recipient = await pool.query("SELECT id FROM users WHERE username = $1", [username]);
      if (!recipient.rows[0]) return res.status(404).json({ error: "No account found for that username." });
      const result = await pool.query(
        `INSERT INTO messages (sender_id, recipient_id, body)
         VALUES ($1, $2, $3)
         RETURNING id, body, created_at AS "createdAt"`,
        [req.user.sub, recipient.rows[0].id, body],
      );
      return res.status(201).json({
        message: {
          ...result.rows[0],
          senderUsername: req.user.username,
          recipientUsername: username,
        },
      });
    } catch (error) {
      return next(error);
    }
  });

  app.use((req, res) => res.status(404).json({ error: "Not found." }));
  app.use((error, _req, res, _next) => {
    if (error.type === "entity.parse.failed") return res.status(400).json({ error: "Request body must be valid JSON." });
    console.error("Request failed:", error);
    return res.status(500).json({ error: "The server could not complete that request." });
  });

  return app;
}

async function main() {
  if (!process.env.JWT_SECRET && process.env.NODE_ENV === "production") {
    throw new Error("JWT_SECRET is required in production.");
  }
  const jwtSecret = process.env.JWT_SECRET || randomBytes(32).toString("hex");
  if (!process.env.JWT_SECRET) console.warn("JWT_SECRET is temporary; all sessions expire when this process restarts.");
  const pool = await createPool({ useInMemoryDb: process.env.USE_IN_MEMORY_DB === "true" });
  await initializeDatabase(pool);
  const origins = (process.env.FRONTEND_ORIGINS || "http://localhost:8000,http://127.0.0.1:8000")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  const app = createApp({ pool, jwtSecret, origins });
  const port = Number.parseInt(process.env.PORT || "4173", 10);
  const server = app.listen(port, "0.0.0.0", () => {
    console.log(`MessenGa API listening on port ${port}`);
  });
  const shutdown = async () => {
    server.close(async () => {
      await pool.end();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
