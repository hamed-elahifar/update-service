// --------------------- // بسم الله الرحمن الرحيم // --------------------- //
console.clear();
const { spawn } = require("child_process");
const http = require("http");
const crypto = require("crypto");
const Sentry = require("@sentry/node");

const config = require("./config.json");

const { apps, port, webhookSecret, sentryDsn } = config;

const selectDeployments = (app, branch) =>
  branch
    ? app.deployments.filter((deployment) => deployment.branch === branch)
    : app.deployments;

// Branch named by the webhook body. `undefined` = manual trigger (do-update.js),
// `null` = nothing to deploy (tag, branch deletion, unreadable body).
const pushedBranch = (rawBody) => {
  try {
    const text = rawBody.toString("utf8");
    const payload = JSON.parse(
      text.startsWith("payload=")
        ? new URLSearchParams(text).get("payload")
        : text,
    );
    if (payload.action === "update" && !payload.ref) return undefined;
    if (payload.deleted || !payload.ref?.startsWith("refs/heads/")) return null;
    return payload.ref.slice("refs/heads/".length);
  } catch {
    return null;
  }
};

// A push only deploys the branch that was pushed, whatever the URL says.
const matchPush = (deployments, pushed) =>
  pushed === undefined
    ? deployments
    : deployments.filter((deployment) => deployment.branch === pushed);

// One deployment at a time: parallel builds exhaust the host's memory and
// collide on git's index.lock.
let queue = Promise.resolve();
const enqueue = (task) => {
  const run = queue.then(task);
  queue = run.catch(() => {});
  return run;
};

if (process.argv.includes("--self-test")) {
  const assert = require("node:assert/strict");
  const app = {
    deployments: [{ branch: "master" }, { branch: "develop" }],
  };

  assert.deepEqual(selectDeployments(app), app.deployments);
  assert.deepEqual(selectDeployments(app, "develop"), [app.deployments[1]]);
  const body = (payload) => Buffer.from(JSON.stringify(payload));
  const develop = body({ ref: "refs/heads/develop" });
  assert.equal(pushedBranch(develop), "develop");
  assert.equal(pushedBranch(body({ ref: "refs/heads/feat/x" })), "feat/x");
  assert.equal(
    pushedBranch(
      Buffer.from("payload=" + encodeURIComponent(develop.toString())),
    ),
    "develop",
  );
  assert.equal(pushedBranch(body({ ref: "refs/tags/v1" })), null);
  assert.equal(
    pushedBranch(body({ ref: "refs/heads/master", deleted: true })),
    null,
  );
  assert.equal(pushedBranch(body({})), null);
  assert.equal(pushedBranch(Buffer.from("nonsense")), null);
  assert.equal(pushedBranch(body({ action: "update", app: "a" })), undefined);
  assert.deepEqual(matchPush([{ branch: "master" }], "develop"), []);
  assert.deepEqual(matchPush(app.deployments, "master"), [app.deployments[0]]);
  assert.deepEqual(matchPush(app.deployments, undefined), app.deployments);

  const order = [];
  const step = (name, ms, fail) => () =>
    new Promise((resolve, reject) =>
      setTimeout(() => {
        order.push(name);
        fail ? reject(new Error(name)) : resolve();
      }, ms),
    );
  Promise.allSettled([
    enqueue(step("a", 30, true)),
    enqueue(step("b", 1)),
  ]).then(([a, b]) => {
    assert.deepEqual(order, ["a", "b"]);
    assert.equal(a.status, "rejected");
    assert.equal(b.status, "fulfilled");
    console.log("Self-test passed");
    process.exit(0);
  });
  return;
}

if (sentryDsn) {
  Sentry.init({
    dsn: sentryDsn,
    tracesSampleRate: 0.01, // 1% of transactions — adjust to your needs
    autoSessionTracking: false, // GlitchTip does not support sessions
    // Sends every console.log/info/warn/error/debug call to Sentry as an event
    // (default levels already cover all of them).
    integrations: [Sentry.captureConsoleIntegration()],
  });
}

const streamCommand = (command, args, env) => {
  return new Promise((resolve, reject) => {
    console.log(`>>> ${command} ${args.join(" ")}`);

    const result = spawn(command, args, {
      env: { ...process.env, ...env },
      detached: true, // own process group, so a timeout kills the build too
    });
    const timer = setTimeout(
      () => {
        console.log(`Deploy timed out, killing: ${args.join(" ")}`);
        process.kill(-result.pid, "SIGKILL");
      },
      60 * 60 * 1000,
    );

    result.stdout.on("data", (data) => {
      process.stdout.write(data);
    });

    result.stderr.on("data", (data) => {
      process.stderr.write(data);
    });

    result.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve();
      } else {
        reject(`\nCommand exited with code ${code}`);
      }
    });
  });
};

const runDeployment = (deployment) => {
  const deployScript = deployment.script || `${deployment.path}/bin/deploy.sh`;
  const args = [deployScript, deployment.branch];
  // `env` lets two checkouts of one repo deploy to different targets — the
  // pm2 app name and port live here, not in the shared ecosystem config.
  return streamCommand("bash", args, deployment.env);
};

const verifySignature = (payload, signature) => {
  if (!signature || !signature.startsWith("sha256=")) {
    return false;
  }

  const expected =
    "sha256=" +
    crypto.createHmac("sha256", webhookSecret).update(payload).digest("hex");

  const expectedBuf = Buffer.from(expected);
  const signatureBuf = Buffer.from(signature);

  return (
    expectedBuf.length === signatureBuf.length &&
    crypto.timingSafeEqual(expectedBuf, signatureBuf)
  );
};

const server = http.createServer((req, res) => {
  const parts = req.url.split("/").filter(Boolean);
  const [appName, urlBranch] = parts;

  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", async () => {
    const rawBody = Buffer.concat(chunks);

    console.log(
      `Received update request for app: ${appName} (${urlBranch || "auto"})`,
    );
    console.log("Headers:", req.headers);
    const clientIp =
      req.headers["cf-connecting-ip"] ||
      (req.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
      req.socket.remoteAddress;
    console.log("IP:", clientIp);
    console.log("Method:", req.method);

    if (!verifySignature(rawBody, req.headers["x-hub-signature-256"])) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden: invalid signature");
      return;
    }

    const event = req.headers["x-github-event"];
    if (event === "ping") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ pong: true }));
      return;
    }
    if (event && event !== "push") {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden: unsupported event");
      return;
    }

    const app = apps.find((candidate) => candidate.name === appName);
    let deployments = app ? selectDeployments(app, urlBranch) : [];

    if (!deployments.length) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Wrong app name or branch");
      return;
    }

    const pushed = pushedBranch(rawBody);
    deployments = matchPush(deployments, pushed);
    if (!deployments.length) {
      console.log(`Ignored push to ${pushed} for ${app.name}`);
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(`Nothing to deploy for branch: ${pushed}`);
      return;
    }

    res.writeHead(202, {
      "Content-Type": "application/json",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(JSON.stringify({ accepted: true, app: app.name }));

    void (async () => {
      try {
        for (const deployment of deployments) {
          await enqueue(() => {
            console.log(
              `Starting deployment ${app.name}:${deployment.branch} (${deployment.path})`,
            );
            return runDeployment(deployment);
          });
        }
        console.log(`Deployment completed for ${app.name}`);
      } catch (error) {
        console.error(`Deployment failed for ${app.name}:`, error);
      }
    })();
  });
});

server.listen(port, () => console.log(`Update service is running on ${port}`));

process.on("uncaughtException", (ex) => {
  Sentry.captureException(ex);
  console.log("uncaughtException", ex);
});
process.on("unhandledRejection", (ex) => {
  Sentry.captureException(ex);
  console.log("unhandledRejection", ex);
});
