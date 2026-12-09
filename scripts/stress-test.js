const target = new URL(process.env.STRESS_URL || "http://127.0.0.1:4173");
const requests = Number.parseInt(process.env.STRESS_REQUESTS || "120", 10);
const concurrency = Number.parseInt(process.env.STRESS_CONCURRENCY || "12", 10);

if (target.protocol !== "http:" || !["localhost", "127.0.0.1", "::1"].includes(target.hostname)) {
  throw new Error("Stress tests are restricted to http://localhost, 127.0.0.1, or ::1.");
}
if (!Number.isInteger(requests) || requests < 1 || requests > 1000) {
  throw new Error("STRESS_REQUESTS must be between 1 and 1000.");
}
if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 25) {
  throw new Error("STRESS_CONCURRENCY must be between 1 and 25.");
}

async function request(path, { method = "GET", token, body } = {}) {
  const response = await fetch(new URL(path, target), {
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

async function main() {
  await request("/api/health");
  const suffix = Date.now().toString(36);
  const password = "local-stress-test-password";
  const alice = await request("/api/auth/register", {
    method: "POST",
    body: { username: `loada_${suffix}`, password },
  });
  const bob = await request("/api/auth/register", {
    method: "POST",
    body: { username: `loadb_${suffix}`, password },
  });
  await request("/api/posts", {
    method: "POST",
    token: alice.token,
    body: { body: "Local stress-test fixture" },
  });
  await request("/api/messages", {
    method: "POST",
    token: alice.token,
    body: { toUsername: bob.user.username, body: "Local stress-test fixture" },
  });

  let next = 0;
  const latencies = [];
  const failures = [];
  let feedRequests = 0;
  let messageRequests = 0;
  const startedAt = performance.now();
  const workerCount = Math.min(requests, concurrency);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = next++;
      if (index >= requests) return;
      const start = performance.now();
      try {
        const isMessage = index % 3 === 0;
        const path = isMessage
          ? `/api/messages/${encodeURIComponent(bob.user.username)}`
          : "/api/posts";
        if (isMessage) messageRequests += 1;
        else feedRequests += 1;
        await request(path, { token: alice.token });
        latencies.push(performance.now() - start);
      } catch (error) {
        failures.push(error.message);
      }
    }
  }));
  const durationMs = performance.now() - startedAt;
  latencies.sort((a, b) => a - b);
  const percentile = (fraction) => latencies.length
    ? Math.round(latencies[Math.min(latencies.length - 1, Math.ceil(latencies.length * fraction) - 1)])
    : null;
  console.log(JSON.stringify({
    target: target.origin,
    configuredRequests: requests,
    concurrency: workerCount,
    endpoints: { feed: feedRequests, messages: messageRequests },
    completed: latencies.length,
    failures: failures.length,
    durationMs: Math.round(durationMs),
    requestsPerSecond: Number((latencies.length / (durationMs / 1000)).toFixed(1)),
    latencyMs: { p50: percentile(0.5), p95: percentile(0.95), max: latencies.length ? Math.round(latencies[latencies.length - 1]) : null },
    firstFailure: failures[0] || null,
  }, null, 2));
  if (failures.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
