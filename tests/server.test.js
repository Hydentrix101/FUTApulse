const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { brotliDecompressSync } = require("node:zlib");

const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "futapulse-test-"));
const dataFile = path.join(dataDirectory, "futapulse.json");
process.env.FUTAPULSE_DATA_FILE = dataFile;
process.env.MONGO_URI = "";
process.env.JWT_SECRET = "futapulse-tests-only-signing-secret";
process.env.GOOGLE_CLIENT_ID = "google-client-id-for-tests";
process.env.GOOGLE_CLIENT_SECRET = "google-client-secret-for-tests";
process.env.GMAIL_REFRESH_TOKEN = "gmail-refresh-token-for-tests";
process.env.GMAIL_SENDER_EMAIL = "sender@example.test";

const {
  app,
  models,
  buildFacultyTurnoutBreakdown,
  buildRsvpReminderSchedule,
  buildCriticalEventUpdateDetails,
  parseCampusDateTime,
  eventEndDate,
  isWithinEventDisplayWindow,
  isNotificationProfileEligible,
  isAllowedWebPushEndpoint,
  isTransientPushFailure,
  sendWebPushWithRetry,
  sendFcmWithRetry,
  isInvalidFcmTokenError,
  describeWebPushFailure,
  validateVapidCredentials
} = require("../server");
const { buildApprovedMigrationPlan } = require("../server/dataMigration");
const webPush = require("web-push");
const cloudinary = require("cloudinary").v2;
const jwt = require("jsonwebtoken");
const deliveredEmails = [];
app.locals.emailSender = async ({ text }) => deliveredEmails.push(text);
let testClientIp = 1;

async function createVerifiedAccount(baseUrl, email, username) {
  const headers = { "Content-Type": "application/json", "X-Forwarded-For": `192.0.2.${testClientIp++}` };
  const signupResponse = await fetch(`${baseUrl}/api/auth/signup`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email, username, password: "CorrectPassword1" })
  });
  assert.equal(signupResponse.status, 202);
  const code = deliveredEmails.at(-1)?.match(/code is (\d{6})/)?.[1];
  assert.ok(code, "signup should send a six-digit verification code");
  const verifyResponse = await fetch(`${baseUrl}/api/auth/signup/verify`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email, code })
  });
  assert.equal(verifyResponse.status, 201);
  return verifyResponse.json();
}

function getRawHttpResponse(url, headers) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, { headers }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({
        headers: response.headers,
        body: Buffer.concat(chunks)
      }));
    });
    request.on("error", reject);
  });
}

function createEvent(event) {
  return {
    id: event.id,
    title: event.title,
    category: event.category || "social",
    activity: event.activity || "Activity",
    date: new Date(Date.now() + 86400000).toISOString(),
    endTime: new Date(Date.now() + 90000000).toISOString(),
    venue: "Venue",
    venueLandmark: "Landmark",
    audience: ["all"],
    status: "Published",
    turnoutCount: 0,
    turnoutBreakdown: [],
    generatedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...event
  };
}

const eventData = [
  createEvent({ id: "event-low", title: "Low", rsvpCount: 1, reminderCount: 1, flameCount: 0 }),
  createEvent({ id: "event-high", title: "High", rsvpCount: 4, reminderCount: 2, flameCount: 1 }),
  createEvent({ id: "event-mid", title: "Mid", rsvpCount: 3, reminderCount: 0, flameCount: 2 }),
  createEvent({ id: "event-zero", title: "Zero", rsvpCount: 0, reminderCount: 0, flameCount: 0 }),
  createEvent({ id: "event-legacy", title: "Legacy", reminderCount: 0, flameCount: 0 }),
  createEvent({ id: "event-no-end", title: "No end time", endTime: "", rsvpCount: 20, reminderCount: 2, flameCount: 1 }),
  createEvent({ id: "event-invalid-window", title: "Invalid event window", date: new Date(Date.now() + 86400000).toISOString(), endTime: new Date(Date.now() + 3600000).toISOString(), rsvpCount: 20, reminderCount: 2, flameCount: 1 }),
  createEvent({ id: "event-ended-31m", title: "Ended outside grace period", date: new Date(Date.now() - 2 * 3600000).toISOString(), endTime: new Date(Date.now() - 31 * 60000).toISOString(), rsvpCount: 10, reminderCount: 0, flameCount: 0 }),
  createEvent({ id: "event-ended-29m", title: "Ended inside grace period", date: new Date(Date.now() - 2 * 3600000).toISOString(), endTime: new Date(Date.now() - 29 * 60000).toISOString(), rsvpCount: 5, reminderCount: 0, flameCount: 0 })
];

test("Phase 2 migration plan includes only Immanuel's approved accounts and their events", () => {
  const source = {
    users: [
      { id: "owner-immanuel", email: "immanuelidowu1@gmail.com" },
      { id: "owner-hydentrix", email: " HYDENTRIX@gmail.com " },
      { id: "other-user", email: "demo@example.com" }
    ],
    events: [
      { id: "event-immanuel", createdByUserId: "owner-immanuel" },
      { id: "event-hydentrix", createdByUserId: "owner-hydentrix" },
      { id: "event-demo", createdByUserId: "other-user" },
      { id: "event-orphan", createdByUserId: "deleted-user" }
    ],
    eventReports: [
      { eventId: "event-immanuel" },
      { eventId: "event-demo" }
    ]
  };
  const original = JSON.stringify(source);
  const plan = buildApprovedMigrationPlan(source);

  assert.deepEqual(plan.summary, {
    approvedAccounts: 2,
    approvedEvents: 2,
    reportsForApprovedEvents: 1,
    excludedAccounts: 1,
    excludedEvents: 2
  });
  assert.deepEqual(plan.events.map((event) => event.id), ["event-immanuel", "event-hydentrix"]);
  assert.equal(JSON.stringify(source), original, "planning must not mutate the local source");
});

test("Phase 2 Mongo models define event lookup and per-account action uniqueness indexes", () => {
  const eventIndexes = models.EventRecord.schema.indexes();
  const registrationIndexes = models.EventRegistration.schema.indexes();
  const actionIndexes = models.EngagementAction.schema.indexes();
  const reportIndexes = models.EventReport.schema.indexes();
  const viewIndexes = models.EventView.schema.indexes();
  const recapDismissalIndexes = models.RecapPromptDismissal.schema.indexes();
  const notificationIndexes = models.NotificationJob.schema.indexes();
  const rateLimitIndexes = models.ApiRateLimitBucket.schema.indexes();

  assert.ok(eventIndexes.some(([fields]) => fields.eventId === 1));
  assert.ok(eventIndexes.some(([fields]) => fields.status === 1 && fields.endsAt === 1));
  assert.equal(models.EventRecord.schema.path("requiresRegistration").defaultValue, false);
  assert.equal(models.EventRecord.schema.path("requiresCustomRegistration").defaultValue, false);
  assert.deepEqual(models.EventRecord.schema.path("registrationFields").schema.path("answerType").enumValues, ["text", "number", "options"]);
  assert.equal(models.EventRecord.schema.path("registrationFields").defaultValue.length, 0);
  assert.ok(registrationIndexes.some(([fields, options]) => fields.eventId === 1 && fields.userId === 1 && options.unique));
  assert.equal(models.EventRegistration.schema.path("eventId").options.ref, "FutapulseEvent");
  assert.equal(models.EventRegistration.schema.path("userId").options.ref, "FutapulseUser");
  assert.ok(actionIndexes.some(([fields, options]) => fields.eventId === 1 && fields.userId === 1 && fields.type === 1 && options.unique));
  assert.ok(actionIndexes.some(([fields]) => fields.eventId === 1 && fields.type === 1 && fields.updatedAt === 1));
  assert.ok(reportIndexes.some(([fields]) => fields.eventId === 1));
  assert.ok(viewIndexes.some(([fields, options]) => fields.eventId === 1 && fields.userId === 1 && options.unique));
  assert.ok(recapDismissalIndexes.some(([fields, options]) => fields.eventId === 1 && fields.userId === 1 && options.unique));
  assert.ok(notificationIndexes.some(([fields, options]) => fields.idempotencyKey === 1 && options.unique));
  assert.ok(notificationIndexes.some(([fields, options]) => fields.expiresAt === 1 && options.expireAfterSeconds === 0));
  assert.ok(rateLimitIndexes.some(([fields, options]) => fields.expiresAt === 1 && options.expireAfterSeconds === 0));
  assert.equal(models.NotificationJob.schema.path("deliveredDeviceKeys").defaultValue.length, 0);
});

test("event chat Mongo models enforce unique per-user reactions and event pin state", () => {
  const messageIndexes = models.EventChatMessage.schema.indexes();
  const reactionIndexes = models.EventChatReaction.schema.indexes();
  const stateIndexes = models.EventChatState.schema.indexes();
  assert.ok(messageIndexes.some(([fields, options]) => fields.messageId === 1 && options.unique));
  assert.ok(messageIndexes.some(([fields]) => fields.eventId === 1 && fields.createdAt === -1));
  assert.ok(messageIndexes.some(([fields, options]) => fields.clientMessageId === 1
    && options.unique && options.partialFilterExpression?.clientMessageId?.$type === "string"));
  assert.ok(reactionIndexes.some(([fields, options]) => fields.messageId === 1 && fields.userId === 1 && options.unique));
  assert.deepEqual(models.EventChatReaction.schema.path("emoji").enumValues, ["👍", "👎", "😂", "😢"]);
  assert.ok(stateIndexes.some(([fields, options]) => fields.eventId === 1 && options.unique));
});

test("notification eligibility requires a verified account, completed tour, and enabled event category", () => {
  const event = { category: "academic" };
  const baseUser = {
    emailVerified: true,
    profile: { hasCompletedTour: true, notificationPreferences: { academic: true } }
  };
  assert.equal(isNotificationProfileEligible(baseUser, event), true);
  assert.equal(isNotificationProfileEligible({ ...baseUser, profile: { ...baseUser.profile, hasCompletedTour: false } }, event), false);
  assert.equal(isNotificationProfileEligible({ ...baseUser, profile: { ...baseUser.profile, notificationPreferences: { academic: false } } }, event), false);
  assert.equal(isNotificationProfileEligible({ ...baseUser, emailVerified: false }, event), false);
  assert.equal(isNotificationProfileEligible(baseUser, { category: "unsupported" }), false);
});

test("notification scheduling interprets campus-local timestamps as WAT and preserves explicit offsets", () => {
  assert.equal(parseCampusDateTime("2026-10-25T10:00").toISOString(), "2026-10-25T09:00:00.000Z");
  assert.equal(parseCampusDateTime("2026-10-25T10:00:00Z").toISOString(), "2026-10-25T10:00:00.000Z");
  assert.equal(parseCampusDateTime("2026-10-25").toISOString(), "2026-10-24T23:00:00.000Z");

  const schedule = buildRsvpReminderSchedule(
    { id: "wat-reminder-plan", title: "Campus meetup", date: "2026-10-25T10:00" },
    { now: Date.UTC(2026, 9, 25, 7) }
  );
  assert.deepEqual(schedule.map(({ suffix, dueAt }) => [suffix, dueAt.toISOString()]), [
    ["1h", "2026-10-25T08:00:00.000Z"],
    ["30m", "2026-10-25T08:30:00.000Z"],
    ["start", "2026-10-25T09:00:00.000Z"]
  ]);
});

test("events without an explicit end use the WAT 11:59 PM boundary", () => {
  const event = {
    date: "2026-10-25T10:00:00Z",
    startTime: "2026-10-25T10:00:00Z",
    audience: ["100"],
    audienceLabel: "FUTA Freshers"
  };
  const end = eventEndDate(event);
  assert.equal(end.toISOString(), "2026-10-25T22:59:59.999Z");
  assert.equal(isWithinEventDisplayWindow(event, end.getTime() - 1), true);
  assert.equal(isWithinEventDisplayWindow(event, end.getTime()), false);
  assert.equal(isWithinEventDisplayWindow({ date: "2026-10-25T10:00:00Z" }, end.getTime() - 1), true,
    "legacy date-only starts still receive an effective end time");
  const manuallyEnded = { ...event, manuallyEndedAt: "2026-10-25T12:00:00Z" };
  assert.equal(eventEndDate(manuallyEnded).toISOString(), "2026-10-25T12:00:00.000Z");
  assert.equal(isWithinEventDisplayWindow(manuallyEnded, Date.parse("2026-10-25T12:00:00Z")), false);

  const explicitEnd = { ...event, endTime: "2026-10-25T12:00" };
  assert.equal(isWithinEventDisplayWindow(explicitEnd, Date.parse("2026-10-25T11:29:00Z")), true);
});

test("Web Push accepts supported provider hosts and rejects arbitrary HTTPS endpoints", () => {
  assert.equal(isAllowedWebPushEndpoint("https://fcm.googleapis.com/fcm/send/subscription"), true);
  assert.equal(isAllowedWebPushEndpoint("https://updates.push.services.mozilla.com/wpush/v2/subscription"), true);
  assert.equal(isAllowedWebPushEndpoint("https://web.push.apple.com/subscription"), true);
  assert.equal(isAllowedWebPushEndpoint("https://wns2.notify.windows.com/w/?token=subscription"), true);
  assert.equal(isAllowedWebPushEndpoint("https://notify.windows.com/subscription"), true);
  assert.equal(isAllowedWebPushEndpoint("https://notify.windows.com.attacker.example/subscription"), false);
  assert.equal(isAllowedWebPushEndpoint("https://attacker-notify.windows.com/subscription"), false);
  assert.equal(isAllowedWebPushEndpoint("http://wns2.notify.windows.com/subscription"), false);
  assert.equal(isAllowedWebPushEndpoint("https://127.0.0.1/admin"), false);
  assert.equal(isAllowedWebPushEndpoint("https://push.attacker.example/subscription"), false);
  assert.equal(isAllowedWebPushEndpoint("https://user:pass@fcm.googleapis.com/path"), false);
});

test("Web Push retries temporary provider failures with exponential backoff", async () => {
  const originalSendNotification = webPush.sendNotification;
  let attempts = 0;
  webPush.sendNotification = async () => {
    attempts += 1;
    if (attempts < 3) {
      const error = new Error("Temporary provider failure.");
      error.statusCode = 503;
      throw error;
    }
    return { statusCode: 201 };
  };

  try {
    const result = await sendWebPushWithRetry({}, "payload", {});
    assert.equal(result.statusCode, 201);
    assert.equal(attempts, 3);
    assert.equal(isTransientPushFailure({ statusCode: 429 }), true);
    assert.equal(isTransientPushFailure({ statusCode: 403 }), false);
  } finally {
    webPush.sendNotification = originalSendNotification;
  }
});

test("native FCM dispatch uses a distinct token adapter and preserves notification IDs", async () => {
  const previousCredentials = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  const previousProject = process.env.FIREBASE_PROJECT_ID;
  const previousTokenFactory = app.locals.fcmAccessTokenFactory;
  const previousFetch = app.locals.fcmApiFetch;
  let capturedUrl = "";
  let capturedRequest;
  process.env.FIREBASE_PROJECT_ID = "futapulse-test";
  process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({
    project_id: "futapulse-test",
    client_email: "push-service@example.test",
    private_key: "test-key"
  });
  app.locals.fcmAccessTokenFactory = async () => "test-access-token";
  app.locals.fcmApiFetch = async (url, request) => {
    capturedUrl = url;
    capturedRequest = request;
    return { ok: true, json: async () => ({ name: "projects/futapulse-test/messages/message-1" }) };
  };
  try {
    const result = await sendFcmWithRetry("device-registration-token", {
      notificationId: "event-alert:event-1:user-1",
      title: "Event update",
      message: "The event details changed.",
      eventId: "event-1",
      category: "social"
    });
    assert.equal(result.name, "projects/futapulse-test/messages/message-1");
    assert.match(capturedUrl, /projects\/futapulse-test\/messages:send$/);
    assert.equal(capturedRequest.headers.Authorization, "Bearer test-access-token");
    const body = JSON.parse(capturedRequest.body);
    assert.equal(body.message.token, "device-registration-token");
    assert.equal(body.message.data.notificationId, "event-alert:event-1:user-1");
    assert.equal(isInvalidFcmTokenError({ providerCode: "UNREGISTERED" }), true);
    assert.equal(isInvalidFcmTokenError({ providerCode: "INVALID_ARGUMENT" }), false);
  } finally {
    if (previousCredentials === undefined) delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    else process.env.FIREBASE_SERVICE_ACCOUNT_JSON = previousCredentials;
    if (previousProject === undefined) delete process.env.FIREBASE_PROJECT_ID;
    else process.env.FIREBASE_PROJECT_ID = previousProject;
    if (previousTokenFactory === undefined) delete app.locals.fcmAccessTokenFactory;
    else app.locals.fcmAccessTokenFactory = previousTokenFactory;
    if (previousFetch === undefined) delete app.locals.fcmApiFetch;
    else app.locals.fcmApiFetch = previousFetch;
  }
});

test("notification category preferences default enabled and persist as user-profile metadata", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const account = await createVerifiedAccount(baseUrl, "notification-preferences@futa.edu.ng", "notify_prefs");
  const categories = ["academic", "tech", "social", "religious", "sports", "seminars"];
  assert.deepEqual(account.user.profile.notificationPreferences, Object.fromEntries(categories.map((category) => [category, true])));
  assert.equal(account.user.profile.notificationPreferencesOnboardingComplete, false);

  const saved = await fetch(`${baseUrl}/api/notifications/preferences`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${account.token}` },
    body: JSON.stringify({ notificationPreferences: { social: false, seminars: false } })
  });
  assert.equal(saved.status, 200);
  const savedBody = await saved.json();
  assert.deepEqual(savedBody.notificationPreferences, {
    academic: true, tech: true, social: false, religious: true, sports: true, seminars: false
  });
  assert.equal(savedBody.notificationPreferencesOnboardingComplete, true);

  const session = await fetch(`${baseUrl}/api/auth/session`, { headers: { Authorization: `Bearer ${account.token}` } });
  const sessionBody = await session.json();
  assert.deepEqual(sessionBody.user.profile.notificationPreferences, savedBody.notificationPreferences);
  assert.equal(sessionBody.user.profile.notificationPreferencesOnboardingComplete, true);
});

test("notification delivery status requires authentication and distinguishes server and device readiness", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const account = await createVerifiedAccount(baseUrl, "notification-status@futa.edu.ng", "notify_status");
  const unauthorized = await fetch(`${baseUrl}/api/notifications/status?platform=web`);
  assert.equal(unauthorized.status, 401);

  const headers = { Authorization: `Bearer ${account.token}` };
  const invalidPlatform = await fetch(`${baseUrl}/api/notifications/status?platform=desktop`, { headers });
  assert.equal(invalidPlatform.status, 400);

  const response = await fetch(`${baseUrl}/api/notifications/status?platform=web`, { headers });
  assert.equal(response.status, 200);
  const status = await response.json();
  assert.equal(typeof status.durableSchedulingAvailable, "boolean");
  assert.equal(typeof status.pushConfigured, "boolean");
  assert.equal(status.deviceRegistered, false);
});

test("push registration reassigns one browser device to the currently signed-in account", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const originalPublicKey = process.env.WEB_PUSH_PUBLIC_KEY;
  const originalPrivateKey = process.env.WEB_PUSH_PRIVATE_KEY;
  const vapidKeys = webPush.generateVAPIDKeys();
  process.env.WEB_PUSH_PUBLIC_KEY = vapidKeys.publicKey;
  process.env.WEB_PUSH_PRIVATE_KEY = vapidKeys.privateKey;

  try {
    const firstAccount = await createVerifiedAccount(baseUrl, "push-device-first@futa.edu.ng", "push_device_first");
    const secondAccount = await createVerifiedAccount(baseUrl, "push-device-second@futa.edu.ng", "push_device_second");
    const endpoint = "https://fcm.googleapis.com/device-subscription-123";
    const deviceKey = require("node:crypto").createHash("sha256").update(endpoint).digest("hex");
    const subscription = {
      endpoint,
      keys: { p256dh: "valid-p256dh-test-key", auth: "valid-auth-test-key" }
    };
    const register = (account, origin) => fetch(`${baseUrl}/api/notifications/devices/web`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${account.token}`,
        ...(origin ? { Origin: origin } : {})
      },
      body: JSON.stringify({ subscription })
    });
    const unsupported = await fetch(`${baseUrl}/api/notifications/devices/web`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${firstAccount.token}` },
      body: JSON.stringify({ subscription: { ...subscription, endpoint: "https://127.0.0.1/admin" } })
    });
    assert.equal(unsupported.status, 400);
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      assert.equal((await register(firstAccount, "https://fut-apulse.vercel.app")).status, 403);
      assert.equal((await register(firstAccount, "https://www.futapulse.com.ng")).status, 201);
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
    }
    const status = (account) => fetch(`${baseUrl}/api/notifications/status?platform=web&deviceKey=${deviceKey}`, {
      headers: { Authorization: `Bearer ${account.token}` }
    }).then((response) => response.json());

    assert.equal((await register(firstAccount)).status, 201);
    assert.equal((await status(firstAccount)).deviceRegistered, true);
    assert.equal((await status(secondAccount)).deviceRegistered, false);

    assert.equal((await register(secondAccount)).status, 201);
    assert.equal((await status(firstAccount)).deviceRegistered, false);
    assert.equal((await status(secondAccount)).deviceRegistered, true);

    const storedDevices = JSON.parse(fs.readFileSync(dataFile, "utf8")).pushDevices;
    assert.equal(storedDevices.filter((device) => device.deviceKey === deviceKey).length, 1);
    assert.equal(storedDevices.find((device) => device.deviceKey === deviceKey).userId, secondAccount.user.id);
  } finally {
    if (originalPublicKey === undefined) delete process.env.WEB_PUSH_PUBLIC_KEY;
    else process.env.WEB_PUSH_PUBLIC_KEY = originalPublicKey;
    if (originalPrivateKey === undefined) delete process.env.WEB_PUSH_PRIVATE_KEY;
    else process.env.WEB_PUSH_PRIVATE_KEY = originalPrivateKey;
  }
});

test("background notification worker trigger is POST-only and requires its configured secret", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const originalSecret = process.env.CRON_SECRET_KEY;
  delete process.env.CRON_SECRET_KEY;

  try {
    const unconfigured = await fetch(`${baseUrl}/api/internal/notifications/worker`, { method: "POST" });
    assert.equal(unconfigured.status, 503);

    process.env.CRON_SECRET_KEY = "test-cron-secret-with-sufficient-length";
    const unauthorized = await fetch(`${baseUrl}/api/internal/notifications/worker`, {
      method: "POST",
      headers: { "x-cron-secret": "wrong-secret" }
    });
    assert.equal(unauthorized.status, 401);

    const wrongMethod = await fetch(`${baseUrl}/api/internal/notifications/worker`, {
      method: "GET",
      headers: { "x-cron-secret": process.env.CRON_SECRET_KEY }
    });
    assert.equal(wrongMethod.status, 404);

    const validSecretWithoutMongo = await fetch(`${baseUrl}/api/internal/notifications/worker`, {
      method: "POST",
      headers: { "x-cron-secret": process.env.CRON_SECRET_KEY }
    });
    assert.equal(validSecretWithoutMongo.status, 503);
  } finally {
    if (originalSecret === undefined) delete process.env.CRON_SECRET_KEY;
    else process.env.CRON_SECRET_KEY = originalSecret;
  }
});

test("dead-letter replay is secret-protected and validates IDs before database access", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const originalSecret = process.env.CRON_SECRET_KEY;
  process.env.CRON_SECRET_KEY = "test-cron-secret-with-sufficient-length";
  try {
    const unauthorized = await fetch(`${baseUrl}/api/internal/notifications/dead-letter/0123456789abcdef01234567/replay`, {
      method: "POST",
      headers: { "x-cron-secret": "wrong-secret" }
    });
    assert.equal(unauthorized.status, 401);
    const malformedId = await fetch(`${baseUrl}/api/internal/notifications/dead-letter/not-an-object-id/replay`, {
      method: "POST",
      headers: { "x-cron-secret": process.env.CRON_SECRET_KEY }
    });
    assert.equal(malformedId.status, 400);
  } finally {
    if (originalSecret === undefined) delete process.env.CRON_SECRET_KEY;
    else process.env.CRON_SECRET_KEY = originalSecret;
  }
});

test("faculty turnout prefers current attendee profiles over RSVP-time faculty snapshots", () => {
  const turnout = buildFacultyTurnoutBreakdown([
    { userId: "attendee-one", faculty: "SIMME" },
    { userId: "attendee-two", faculty: "SEET" },
    { userId: "attendee-three", faculty: "" },
    { userId: "unknown-attendee", faculty: "" }
  ], new Map([
    ["attendee-one", "SESE"],
    ["attendee-three", "SPS"]
  ]));

  assert.deepEqual(turnout, [
    { faculty: "SESE", count: 1 },
    { faculty: "SEET", count: 1 },
    { faculty: "SPS", count: 1 }
  ]);
});

test("event faculty turnout uses current attendee profiles instead of stored breakdown snapshots", async () => {
  const originalDatabase = fs.readFileSync(dataFile, "utf8");
  const attendeeId = "attendee-current-faculty";
  const event = createEvent({
    id: "event-current-faculty",
    attendeeUserIds: [attendeeId],
    rsvpCount: 1,
    turnoutCount: 1,
    turnoutBreakdown: [{ faculty: "SIMME", count: 1 }]
  });
  fs.writeFileSync(dataFile, JSON.stringify({
    profiles: [],
    users: [{
      id: attendeeId,
      username: "current_faculty_attendee",
      profile: { name: "Current Faculty Attendee", faculty: "SESE" }
    }],
    events: [event]
  }, null, 2));

  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/events`);
    assert.equal(response.status, 200);
    const { events } = await response.json();
    assert.deepEqual(events.find((item) => item.id === event.id).turnoutBreakdown, [
      { faculty: "SESE", count: 1 }
    ]);
    const engagementResponse = await fetch(`http://127.0.0.1:${server.address().port}/api/events/engagement`);
    assert.equal(engagementResponse.status, 200);
    const { updates } = await engagementResponse.json();
    assert.deepEqual(updates.find((item) => item.id === event.id).turnoutBreakdown, [
      { faculty: "SESE", count: 1 }
    ]);
  } finally {
    fs.writeFileSync(dataFile, originalDatabase);
  }
});

test("RSVP reminders use default intervals or the custom override while retaining the start-time reminder", () => {
  const startsAt = Date.UTC(2026, 9, 25, 10, 0);
  const event = { id: "reminder-plan", title: "Campus meetup", date: new Date(startsAt).toISOString() };
  const defaults = buildRsvpReminderSchedule(event, { now: startsAt - 2 * 60 * 60_000 });
  assert.deepEqual(defaults.map(({ suffix, dueAt }) => [suffix, dueAt.getTime()]), [
    ["1h", startsAt - 60 * 60_000],
    ["30m", startsAt - 30 * 60_000],
    ["start", startsAt]
  ]);

  const custom = buildRsvpReminderSchedule(event, { hasCustomReminder: true, now: startsAt - 2 * 60 * 60_000 });
  assert.deepEqual(custom.map(({ suffix, dueAt }) => [suffix, dueAt.getTime()]), [["start", startsAt]]);
  assert.equal(custom[0].message, "Campus meetup is live now.");
  assert.deepEqual(
    buildRsvpReminderSchedule(event, { hasCustomReminder: true, now: startsAt - 30 * 60_000 }).map(({ suffix, dueAt }) => [suffix, dueAt.getTime()]),
    [["start", startsAt]]
  );
  assert.deepEqual(buildRsvpReminderSchedule(event, { now: startsAt }), []);
});

test("critical event update details identify title, venue, end-time, and postponement changes accurately", () => {
  const original = { title: "Campus meetup", venue: "Old hall", date: "2026-10-25T10:00:00.000Z", endTime: "2026-10-25T11:00:00.000Z" };
  assert.deepEqual(buildCriticalEventUpdateDetails(original, { ...original, title: "Campus social" }), {
    postponed: false,
    message: "The title for Campus social has changed. Tap to check it out."
  });
  assert.deepEqual(buildCriticalEventUpdateDetails(original, { ...original, venue: "New hall" }), {
    postponed: false,
    message: "The venue for Campus meetup has changed. Tap to check it out."
  });
  assert.deepEqual(buildCriticalEventUpdateDetails(original, { ...original, endTime: "2026-10-25T12:00:00.000Z" }), {
    postponed: false,
    message: "The end time for Campus meetup has changed. Tap to check it out."
  });
  assert.deepEqual(buildCriticalEventUpdateDetails(original, { ...original, date: "2026-10-26T10:00:00.000Z" }), {
    postponed: true,
    message: "⏰ POSTPONED: Campus meetup has been moved to a new date. Tap to check it out."
  });
  assert.equal(buildCriticalEventUpdateDetails(original, original), null);
});

test("Web Push diagnostics include provider status without exposing subscription endpoints", () => {
  const endpoint = "https://push.example.test/subscription/private-token?secret=value";
  const message = describeWebPushFailure({
    statusCode: 403,
    body: "VAPID key does not match subscription"
  }, endpoint);

  assert.equal(message, "push.example.test returned HTTP 403: VAPID key does not match subscription");
  assert.equal(message.includes("private-token"), false);
  assert.equal(message.includes("secret=value"), false);
});

test("VAPID configuration validates P-256 key points and matching key pairs", () => {
  const validPair = webPush.generateVAPIDKeys();
  const otherPair = webPush.generateVAPIDKeys();
  assert.deepEqual(validateVapidCredentials(validPair.publicKey, validPair.privateKey), { valid: true, error: "" });

  const mismatch = validateVapidCredentials(validPair.publicKey, otherPair.privateKey);
  assert.equal(mismatch.valid, false);
  assert.match(mismatch.error, /do not match/);

  const invalidCurvePoint = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64)]).toString("base64url");
  const invalidPoint = validateVapidCredentials(invalidCurvePoint, validPair.privateKey);
  assert.equal(invalidPoint.valid, false);
  assert.match(invalidPoint.error, /P-256 curve/);

  const malformed = validateVapidCredentials("not+a+base64url+key", validPair.privateKey);
  assert.equal(malformed.valid, false);
  assert.match(malformed.error, /base64url/);
});

test("health exposes diagnostics while the readiness endpoint stays small and optionally secret-protected", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const healthResponse = await fetch(`${baseUrl}/api/health`);
  const readinessResponse = await fetch(`${baseUrl}/api/ready`);
  const health = await healthResponse.json();
  const readiness = await readinessResponse.json();

  assert.equal(healthResponse.status, 200);
  assert.equal(health.database, "local-fallback");
  assert.equal(health.databaseConnected, false);
  assert.equal(typeof health.eventImageStorageConfigured, "boolean");
  assert.equal(health.socketRedisConfigured, false);
  assert.equal(health.socketRedisConnected, false);
  for (const origin of ["https://www.futapulse.com.ng", "https://futapulse.com.ng"]) {
    const preflight = await fetch(`${baseUrl}/api/health`, {
      method: "OPTIONS",
      headers: {
        Origin: origin,
        "Access-Control-Request-Method": "GET"
      }
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), origin);
    assert.equal(preflight.headers.get("access-control-allow-credentials"), "true");
  }
  const legacyPreflight = await fetch(`${baseUrl}/api/health`, {
    method: "OPTIONS",
    headers: {
      Origin: "https://fut-apulse.vercel.app",
      "Access-Control-Request-Method": "GET"
    }
  });
  assert.equal(legacyPreflight.status, 403);
  assert.equal(legacyPreflight.headers.get("access-control-allow-origin"), null);
  assert.equal(readinessResponse.status, 200);
  assert.deepEqual(Object.keys(readiness).sort(), ["ok"]);
  assert.equal(readiness.ok, true);
  assert.equal(readinessResponse.headers.get("cache-control"), "no-store");
  assert.ok(JSON.stringify(readiness).length < 50);

  const originalSecret = process.env.CRON_SECRET_KEY;
  process.env.CRON_SECRET_KEY = "test-readiness-secret";
  try {
    const unauthorized = await fetch(`${baseUrl}/api/ready`);
    assert.equal(unauthorized.status, 401);
    const wrongSecret = await fetch(`${baseUrl}/api/ready`, {
      headers: { "x-cron-secret": "wrong-secret" }
    });
    assert.equal(wrongSecret.status, 401);
    const authorized = await fetch(`${baseUrl}/api/ready`, {
      headers: { "x-cron-secret": process.env.CRON_SECRET_KEY }
    });
    assert.equal(authorized.status, 200);
    assert.deepEqual(Object.keys(await authorized.json()).sort(), ["ok"]);
  } finally {
    if (originalSecret === undefined) delete process.env.CRON_SECRET_KEY;
    else process.env.CRON_SECRET_KEY = originalSecret;
  }
});

test("notification configuration reports recap upload availability without exposing secrets", async () => {
  const original = {
    cloudName: process.env.CLOUDINARY_CLOUD_NAME,
    apiKey: process.env.CLOUDINARY_API_KEY,
    apiSecret: process.env.CLOUDINARY_API_SECRET
  };
  delete process.env.CLOUDINARY_CLOUD_NAME;
  delete process.env.CLOUDINARY_API_KEY;
  delete process.env.CLOUDINARY_API_SECRET;
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/notifications/config`);
    assert.equal(response.status, 200);
    const config = await response.json();
    assert.equal(config.recapUploadConfigured, false);
    assert.deepEqual(config.recapUploadMissingVariables, ["CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"]);
    assert.equal(Object.hasOwn(config, "CLOUDINARY_API_SECRET"), false);
    assert.doesNotMatch(JSON.stringify(config), /api_secret\s*:/i);
  } finally {
    if (original.cloudName === undefined) delete process.env.CLOUDINARY_CLOUD_NAME;
    else process.env.CLOUDINARY_CLOUD_NAME = original.cloudName;
    if (original.apiKey === undefined) delete process.env.CLOUDINARY_API_KEY;
    else process.env.CLOUDINARY_API_KEY = original.apiKey;
    if (original.apiSecret === undefined) delete process.env.CLOUDINARY_API_SECRET;
    else process.env.CLOUDINARY_API_SECRET = original.apiSecret;
  }
});

test("signup sends verification through Gmail API and sanitizes provider failures", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const originalEmailSender = app.locals.emailSender;
  const originalGmailOAuthClientFactory = app.locals.gmailOAuthClientFactory;
  const originalGmailApiFetch = app.locals.gmailApiFetch;
  const originalRefreshToken = process.env.GMAIL_REFRESH_TOKEN;
  const apiRequests = [];
  const providerLogs = [];
  let oauthSignal;
  let failureType = "";
  const signupHeaders = { "Content-Type": "application/json", "X-Forwarded-For": "192.0.2.232" };

  app.locals.emailSender = undefined;
  app.locals.gmailOAuthClientFactory = ({ clientId, clientSecret, transporterOptions }) => {
    assert.equal(clientId, "google-client-id-for-tests");
    assert.equal(clientSecret, "google-client-secret-for-tests");
    assert.equal(transporterOptions.timeout, 15_000);
    assert.equal(transporterOptions.signal instanceof AbortSignal, true);
    oauthSignal = transporterOptions.signal;
    return {
      setCredentials: (credentials) => assert.deepEqual(credentials, { refresh_token: "gmail-refresh-token-for-tests" }),
      getAccessToken: async () => {
        if (failureType === "invalid_grant") {
          const error = new Error("invalid_grant: sender authorization was revoked.");
          error.response = { data: { error: "invalid_grant", error_description: "Refresh token expired or revoked." } };
          throw error;
        }
        return { token: "gmail-api-access-token-for-tests" };
      }
    };
  };
  app.locals.gmailApiFetch = async (url, options) => {
    apiRequests.push({ url, options });
    if (failureType === "permission") {
      return {
        ok: false,
        status: 403,
        json: async () => ({
          error: {
            code: 403,
            message: "Insufficient Permission",
            errors: [{ reason: "insufficientPermissions" }]
          }
        })
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ id: "gmail_message_123" })
    };
  };
  const originalConsoleError = console.error;
  console.error = (...args) => providerLogs.push(args);

  try {
    const success = await fetch(`${baseUrl}/api/auth/signup`, {
      method: "POST",
      headers: signupHeaders,
      body: JSON.stringify({ email: "gmail-success@futa.edu.ng", username: "gmail_success", password: "CorrectPassword1" })
    });
    assert.equal(success.status, 202);
    assert.equal(apiRequests[0].url, "https://gmail.googleapis.com/gmail/v1/users/me/messages/send");
    assert.equal(apiRequests[0].options.method, "POST");
    assert.equal(apiRequests[0].options.headers.Authorization, "Bearer gmail-api-access-token-for-tests");
    assert.equal(apiRequests[0].options.signal, oauthSignal);
    const requestBody = JSON.parse(apiRequests[0].options.body);
    const mimeMessage = Buffer.from(requestBody.raw, "base64url").toString("utf8");
    assert.match(mimeMessage, /To: gmail-success@futa\.edu\.ng/);
    assert.match(mimeMessage, /From: FUTApulse <sender@example\.test>/);
    const encodedSubject = mimeMessage.match(/^Subject: =\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=$/m)?.[1];
    assert.equal(Buffer.from(encodedSubject, "base64").toString("utf8"), "Verify your FUTApulse email");
    const encodedTextBody = mimeMessage.match(/Content-Type: text\/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n([\s\S]*?)\r\n--futapulse_/)?.[1];
    const textBody = Buffer.from(encodedTextBody.replace(/\s/g, ""), "base64").toString("utf8");
    assert.match(textBody, /Your FUTApulse verification code is \d{6}/);

    failureType = "permission";
    const failure = await fetch(`${baseUrl}/api/auth/signup`, {
      method: "POST",
      headers: signupHeaders,
      body: JSON.stringify({ email: "gmail-failure@futa.edu.ng", username: "gmail_failure", password: "CorrectPassword1" })
    });
    assert.equal(failure.status, 502);
    assert.match((await failure.json()).error, /lacks the gmail.send permission/);
    assert.equal(providerLogs.length, 1);
    assert.equal(providerLogs[0][0], "Gmail API email delivery failed.");
    assert.equal(providerLogs[0][1].statusCode, 403);
    assert.equal(providerLogs[0][1].reason, "insufficientPermissions");
    assert.doesNotMatch(JSON.stringify(providerLogs[0]), /gmail-failure@futa\.edu\.ng/);
    const savedDatabase = JSON.parse(fs.readFileSync(dataFile, "utf8"));
    assert.equal(savedDatabase.emailChallenges.some((challenge) => challenge.email === "gmail-failure@futa.edu.ng"), false);

    failureType = "invalid_grant";
    const tokenFailure = await fetch(`${baseUrl}/api/auth/signup`, {
      method: "POST",
      headers: signupHeaders,
      body: JSON.stringify({ email: "gmail-token-failure@futa.edu.ng", username: "gmail_token_failure", password: "CorrectPassword1" })
    });
    assert.equal(tokenFailure.status, 502);
    assert.match((await tokenFailure.json()).error, /GMAIL_REFRESH_TOKEN \(invalid_grant\)/);
    assert.equal(providerLogs.length, 2);
    assert.equal(providerLogs[1][1].code, "invalid_grant");
    assert.doesNotMatch(JSON.stringify(providerLogs[1]), /gmail-token-failure@futa\.edu\.ng/);

    failureType = "";
    const configuredRefreshToken = process.env.GMAIL_REFRESH_TOKEN;
    delete process.env.GMAIL_REFRESH_TOKEN;
    const unconfigured = await fetch(`${baseUrl}/api/auth/signup`, {
      method: "POST",
      headers: signupHeaders,
      body: JSON.stringify({ email: "unconfigured@futa.edu.ng", username: "unconfigured_user", password: "CorrectPassword1" })
    });
    assert.equal(unconfigured.status, 503);
    assert.match((await unconfigured.json()).error, /GMAIL_REFRESH_TOKEN/);
    process.env.GMAIL_REFRESH_TOKEN = configuredRefreshToken;
  } finally {
    console.error = originalConsoleError;
    app.locals.gmailOAuthClientFactory = originalGmailOAuthClientFactory;
    app.locals.gmailApiFetch = originalGmailApiFetch;
    app.locals.emailSender = originalEmailSender;
    process.env.GMAIL_REFRESH_TOKEN = originalRefreshToken;
  }
});

test("signup retries temporary verification email failures with backoff", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const originalEmailSender = app.locals.emailSender;
  const deliveredMessages = [];
  let attempts = 0;
  app.locals.emailSender = async (message) => {
    attempts += 1;
    if (attempts < 3) {
      const error = new Error("Temporary email provider failure.");
      error.code = "EMAIL_DELIVERY_FAILED";
      error.statusCode = 503;
      throw error;
    }
    deliveredMessages.push(message);
  };

  try {
    const signup = await fetch(`${baseUrl}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "192.0.2.234" },
      body: JSON.stringify({ email: "retry-signup@futa.edu.ng", username: "retry_signup", password: "CorrectPassword1" })
    });
    assert.equal(signup.status, 202);
    assert.equal(attempts, 3);
    const code = deliveredMessages[0].text.match(/code is (\d{6})/)?.[1];
    assert.ok(code, "successful retry should deliver the verification code");

    const verified = await fetch(`${baseUrl}/api/auth/signup/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "192.0.2.234" },
      body: JSON.stringify({ email: "retry-signup@futa.edu.ng", code })
    });
    assert.equal(verified.status, 201);
  } finally {
    app.locals.emailSender = originalEmailSender;
  }
});

let server;

test.before(async () => {
  fs.writeFileSync(dataFile, JSON.stringify({ profiles: [], users: [], events: eventData }, null, 2));
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dataDirectory, { recursive: true, force: true });
});

test("custom event registration validates event forms, records attendee answers, and protects organizer responses", async () => {
  const originalDatabase = fs.readFileSync(dataFile, "utf8");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const organizer = await createVerifiedAccount(baseUrl, "registration-organizer@futa.edu.ng", "registration_organizer");
    const attendee = await createVerifiedAccount(baseUrl, "registration-attendee@futa.edu.ng", "registration_attendee");
    const secondAttendee = await createVerifiedAccount(baseUrl, "registration-attendee-two@futa.edu.ng", "reg_attendee_two");
    const database = JSON.parse(fs.readFileSync(dataFile, "utf8"));
    const organizerRecord = database.users.find((item) => item.id === organizer.user.id);
    organizerRecord.profile = {
      name: "Registration Organizer",
      faculty: "SESE",
      department: "Computer Science",
      level: "400",
      role: "explorer"
    };
    const secondAttendeeRecord = database.users.find((item) => item.id === secondAttendee.user.id);
    secondAttendeeRecord.profile = {
      name: "Second Registration Attendee",
      faculty: "SEET",
      department: "EEE",
      level: "300",
      role: "explorer"
    };
    fs.writeFileSync(dataFile, JSON.stringify(database, null, 2));
    const organizerHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${organizer.token}`
    };
    const attendeeHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${attendee.token}`
    };
    const secondAttendeeHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${secondAttendee.token}`
    };
    assert.equal((await fetch(`${baseUrl}/api/events/registration-test/register`, { method: "POST" })).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/events/registration-test/registrations`)).status, 401);
    const fields = [
      { id: "department", label: "Department", type: "text", required: true },
      { id: "level", label: "Level", type: "select", options: ["200", "300", "400"], required: true },
      { id: "groupSize", label: "Group size", type: "number", required: false }
    ];
    const invalidConfiguration = await fetch(`${baseUrl}/api/events`, {
      method: "POST",
      headers: organizerHeaders,
      body: JSON.stringify({
        title: "Invalid registration form",
        status: "Draft",
        requiresCustomRegistration: true,
        registrationFields: [{ id: "faculty", label: "Faculty", type: "select", options: ["SESE"] }]
      })
    });
    assert.equal(invalidConfiguration.status, 400);

    const createResponse = await fetch(`${baseUrl}/api/events`, {
      method: "POST",
      headers: organizerHeaders,
      body: JSON.stringify({
        title: "Native registration integration",
        status: "Draft",
        requiresCustomRegistration: true,
        registrationFields: fields
      })
    });
    assert.equal(createResponse.status, 201);
    const createdEvent = (await createResponse.json()).event;
    assert.equal(createdEvent.requiresCustomRegistration, true);
    assert.deepEqual(createdEvent.registrationFields, fields.map((field) => ({
      ...field,
      question: field.label,
      answerType: field.type === "select" ? "options" : field.type,
      options: field.options || [],
      required: field.required !== false
    })));

    const canonicalFields = [
      { id: "fullName", question: "Full name", answerType: "text", required: true },
      { id: "level", question: "Level", answerType: "options", options: ["100L", "200L", "300L"], required: true },
      { id: "groupSize", question: "Group size", answerType: "number", required: false }
    ];
    const canonicalStartTime = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
    const canonicalCreateResponse = await fetch(`${baseUrl}/api/events`, {
      method: "POST",
      headers: organizerHeaders,
      body: JSON.stringify({
        title: "Canonical registration integration",
        category: "academic",
        activity: "Canonical registration test",
        date: canonicalStartTime,
        startTime: canonicalStartTime,
        endTime: new Date(Date.now() + 5 * 60 * 60_000).toISOString(),
        venue: "Registration Hall",
        audience: ["all"],
        status: "Published",
        allowSimilar: true,
        requiresRegistration: true,
        registrationFields: canonicalFields
      })
    });
    assert.equal(canonicalCreateResponse.status, 201);
    const canonicalEvent = (await canonicalCreateResponse.json()).event;
    assert.equal(canonicalEvent.requiresRegistration, true);
    assert.equal(canonicalEvent.requiresCustomRegistration, true, "legacy registration flag remains available");
    assert.deepEqual(canonicalEvent.registrationFields, canonicalFields.map((field) => ({
      ...field,
      label: field.question,
      type: field.answerType === "options" ? "select" : field.answerType,
      options: field.options || [],
      required: field.required !== false
    })));
    const feedPage = await fetch(`${baseUrl}/api/events?limit=100`, { headers: attendeeHeaders });
    const feedEvent = (await feedPage.json()).events.find((item) => item.id === canonicalEvent.id);
    assert.ok(feedEvent);
    assert.equal("registrationFields" in feedEvent, false);
    const formResponse = await fetch(`${baseUrl}/api/events/${canonicalEvent.id}/registration-form`, {
      headers: attendeeHeaders
    });
    assert.equal(formResponse.status, 200);
    assert.deepEqual((await formResponse.json()).event.registrationFields, canonicalEvent.registrationFields);
    const canonicalRegistrationResponse = await fetch(`${baseUrl}/api/events/${canonicalEvent.id}/register`, {
      method: "POST",
      headers: attendeeHeaders,
      body: JSON.stringify({ answers: { fullName: "Ada Student", level: "200L", groupSize: 4 } })
    });
    assert.equal(canonicalRegistrationResponse.status, 201);
    const canonicalRegistration = (await canonicalRegistrationResponse.json()).registration;
    assert.deepEqual(canonicalRegistration.answers, [
      { fieldId: "fullName", label: "Full name", answer: "Ada Student" },
      { fieldId: "level", label: "Level", answer: "200L" },
      { fieldId: "groupSize", label: "Group size", answer: 4 }
    ]);

    const invalidUpdate = await fetch(`${baseUrl}/api/events/${createdEvent.id}`, {
      method: "PUT",
      headers: organizerHeaders,
      body: JSON.stringify({
        expectedRevision: createdEvent.revision,
        registrationFields: [{ id: "level", label: "Level", type: "select", options: ["300"] }]
      })
    });
    assert.equal(invalidUpdate.status, 400);

    const updateResponse = await fetch(`${baseUrl}/api/events/${createdEvent.id}`, {
      method: "PUT",
      headers: organizerHeaders,
      body: JSON.stringify({
        expectedRevision: createdEvent.revision,
        registrationFields: fields.map((field) => field.id === "groupSize" ? { ...field, required: true } : field)
      })
    });
    assert.equal(updateResponse.status, 200);
    const updatedEvent = (await updateResponse.json()).event;
    assert.equal(updatedEvent.registrationFields.find((field) => field.id === "groupSize").required, true);

    const startTime = new Date(Date.now() + 60 * 60_000).toISOString();
    const publishResponse = await fetch(`${baseUrl}/api/events/${createdEvent.id}`, {
      method: "PATCH",
      headers: organizerHeaders,
      body: JSON.stringify({
        expectedRevision: updatedEvent.revision,
        title: "Native registration integration",
        category: "social",
        activity: "Custom registration test",
        date: startTime,
        startTime,
        endTime: new Date(Date.now() + 2 * 60 * 60_000).toISOString(),
        venue: "Registration Hall",
        audience: ["all"],
        status: "Published",
        allowSimilar: true
      })
    });
    assert.equal(publishResponse.status, 200);

    const databaseWithLegacyRsvp = JSON.parse(fs.readFileSync(dataFile, "utf8"));
    const publishedRegistrationEvent = databaseWithLegacyRsvp.events.find((event) => event.id === createdEvent.id);
    publishedRegistrationEvent.attendeeUserIds = [attendee.user.id];
    publishedRegistrationEvent.rsvpCount = 1;
    publishedRegistrationEvent.turnoutCount = 1;
    fs.writeFileSync(dataFile, JSON.stringify(databaseWithLegacyRsvp, null, 2));

    const beforeRegistrationFeed = await fetch(`${baseUrl}/api/events`, { headers: attendeeHeaders });
    const beforeRegistrationEvent = (await beforeRegistrationFeed.json()).events
      .find((event) => event.id === createdEvent.id);
    assert.equal(beforeRegistrationEvent.isRegistered, false);
    assert.equal(beforeRegistrationEvent.isGoing, true);
    assert.equal(beforeRegistrationEvent.registrationCount, undefined, "attendees must not receive the organizer-only registration count");
    const organizerEventFeed = await fetch(`${baseUrl}/api/events`, { headers: organizerHeaders });
    const organizerEvent = (await organizerEventFeed.json()).events.find((event) => event.id === createdEvent.id);
    assert.equal(organizerEvent.registrationCount, undefined, "feed cards must not include registration totals");

    const registrationUrl = `${baseUrl}/api/events/${createdEvent.id}/register`;
    const missingAnswer = await fetch(registrationUrl, {
      method: "POST",
      headers: attendeeHeaders,
      body: JSON.stringify({ answers: { department: "EEE", level: "300" } })
    });
    assert.equal(missingAnswer.status, 400);
    const invalidChoice = await fetch(registrationUrl, {
      method: "POST",
      headers: attendeeHeaders,
      body: JSON.stringify({ answers: { department: "EEE", level: "100", groupSize: 2 } })
    });
    assert.equal(invalidChoice.status, 400);

    const bypassRsvp = await fetch(`${baseUrl}/api/events/${createdEvent.id}/engagement`, {
      method: "PATCH",
      headers: attendeeHeaders,
      body: JSON.stringify({ type: "rsvp", attending: true })
    });
    assert.equal(bypassRsvp.status, 409);
    assert.equal((await bypassRsvp.json()).code, "CUSTOM_REGISTRATION_REQUIRED");

    const registrationResponse = await fetch(registrationUrl, {
      method: "POST",
      headers: attendeeHeaders,
      body: JSON.stringify({ answers: { department: " EEE ", level: "300", groupSize: 2 } })
    });
    assert.equal(registrationResponse.status, 201);
    const registrationBody = await registrationResponse.json();
    assert.equal(registrationBody.event.rsvpCount, 1);
    assert.equal(registrationBody.event.isRegistered, true);
    assert.deepEqual(registrationBody.registration.answers, [
      { fieldId: "department", label: "Department", answer: "EEE" },
      { fieldId: "level", label: "Level", answer: "300" },
      { fieldId: "groupSize", label: "Group size", answer: 2 }
    ]);

    const duplicateResponse = await fetch(registrationUrl, {
      method: "POST",
      headers: attendeeHeaders,
      body: JSON.stringify({ answers: { department: "EEE", level: "300", groupSize: 2 } })
    });
    assert.equal(duplicateResponse.status, 409);
    assert.match((await duplicateResponse.json()).error, /already registered/i);

    const cancelAttendance = await fetch(`${baseUrl}/api/events/${createdEvent.id}/engagement`, {
      method: "PATCH",
      headers: attendeeHeaders,
      body: JSON.stringify({ type: "rsvp", attending: false })
    });
    assert.equal(cancelAttendance.status, 200);
    assert.equal((await cancelAttendance.json()).event.rsvpCount, 0);
    const reRegistration = await fetch(registrationUrl, {
      method: "POST",
      headers: attendeeHeaders,
      body: JSON.stringify({ answers: { department: "EEE", level: "300", groupSize: 2 } })
    });
    assert.equal(reRegistration.status, 201);
    assert.equal((await reRegistration.json()).event.rsvpCount, 1);
    const secondRegistration = await fetch(registrationUrl, {
      method: "POST",
      headers: secondAttendeeHeaders,
      body: JSON.stringify({ answers: { department: "EEE", level: "300", groupSize: 1 } })
    });
    assert.equal(secondRegistration.status, 201);

    const attendeeRead = await fetch(`${baseUrl}/api/events/${createdEvent.id}/registrations`, {
      headers: attendeeHeaders
    });
    assert.equal(attendeeRead.status, 403);
    const organizerRead = await fetch(`${baseUrl}/api/events/${createdEvent.id}/registrations?limit=1`, {
      headers: { Authorization: `Bearer ${organizer.token}` }
    });
    assert.equal(organizerRead.status, 200);
    const organizerReadBody = await organizerRead.json();
    assert.equal(organizerReadBody.registrations.length, 1);
    assert.equal(organizerReadBody.hasMore, true);
    assert.deepEqual(organizerReadBody.registrationFields, updatedEvent.registrationFields);
    assert.equal(organizerReadBody.registrations[0].user.username, secondAttendee.user.username);
    assert.equal(organizerReadBody.registrations[0].user.email, undefined);
    const nextRegistrationPage = await fetch(
      `${baseUrl}/api/events/${createdEvent.id}/registrations?limit=1&cursor=${encodeURIComponent(organizerReadBody.nextCursor)}`,
      { headers: { Authorization: `Bearer ${organizer.token}` } }
    );
    assert.equal(nextRegistrationPage.status, 200);
    const nextRegistrationPageBody = await nextRegistrationPage.json();
    assert.equal(nextRegistrationPageBody.registrations.length, 1);
    assert.equal(nextRegistrationPageBody.hasMore, false);
    assert.equal(nextRegistrationPageBody.registrations[0].user.username, attendee.user.username);
    const updatedOrganizerFeed = await fetch(`${baseUrl}/api/events`, { headers: organizerHeaders });
    assert.equal((await updatedOrganizerFeed.json()).events.find((event) => event.id === createdEvent.id).registrationCount, undefined);
  } finally {
    fs.writeFileSync(dataFile, originalDatabase);
  }
});

test("GET /api/events/hot includes every event with RSVPs from over half of profile-complete verified accounts", async () => {
  const originalDatabase = fs.readFileSync(dataFile, "utf8");
  const completeProfile = { name: "Test Student", faculty: "SEET", department: "Computer Science", level: "200", role: "explorer" };
  const users = [
    ...Array.from({ length: 4 }, (_, index) => ({
      id: `hot-eligible-${index}`,
      emailVerified: true,
      profile: { ...completeProfile }
    })),
    { id: "hot-incomplete-profile", emailVerified: true, profile: { name: "Incomplete Student" } },
    { id: "hot-unverified", emailVerified: false, profile: { ...completeProfile } }
  ];
  const hotEvents = [
    ...eventData.map((event) => ({ ...event })),
    ...Array.from({ length: 7 }, (_, index) => createEvent({
      id: `event-extra-hot-${index}`,
      title: `Extra Hot ${index}`,
      rsvpCount: 3,
      reminderCount: 0,
      flameCount: 0
    }))
  ];
  const exactHalf = hotEvents.find((event) => event.id === "event-low");
  exactHalf.rsvpCount = 2;
  exactHalf.reminderCount = 4;
  const endedHot = hotEvents.find((event) => event.id === "event-ended-29m");
  endedHot.rsvpCount = 3;

  try {
    fs.writeFileSync(dataFile, JSON.stringify({ profiles: [], users, events: hotEvents }, null, 2));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/events/hot`);
    assert.equal(response.status, 200);
    const body = await response.json();
    const hotIds = body.events.map((event) => event.id);
    assert.equal(body.events.length, 11, "all qualifying events must be returned, without a top-five cap");
    assert.ok(hotIds.includes("event-high"));
    assert.ok(hotIds.includes("event-mid"));
    assert.ok(hotIds.includes("event-ended-29m"), "events remain eligible during the existing ended grace period");
    assert.ok(hotIds.includes("event-no-end"), "valid no-end events remain eligible through their WAT end of day");
    assert.equal(hotIds.includes("event-low"), false, "exactly half is not more than half, even with high reminders");
    assert.equal(body.events.find((event) => event.id === "event-mid").hotRsvpPercentage, 75);
    assert.ok(body.events.every((event) => event.isHot));
  } finally {
    fs.writeFileSync(dataFile, originalDatabase);
  }
});

test("visible event views are unique, exclude the organizer, and are private owner aggregates", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const owner = await createVerifiedAccount(baseUrl, "event-view-owner@futa.edu.ng", "event_view_owner");
  const viewer = await createVerifiedAccount(baseUrl, "event-viewer@futa.edu.ng", "event_viewer");
  const activeEvent = createEvent({
    id: "event-view-count",
    title: "View-count event",
    createdByUserId: owner.user.id
  });
  const endedEvent = createEvent({
    id: "event-view-dismissal",
    title: "Recap reminder event",
    createdByUserId: owner.user.id,
    date: new Date(Date.now() - 90 * 60_000).toISOString(),
    startTime: new Date(Date.now() - 90 * 60_000).toISOString(),
    endTime: new Date(Date.now() - 5 * 60_000).toISOString()
  });
  const expiredPublicEvent = createEvent({
    id: "event-ended-outside-public-window",
    title: "Private organizer recap access",
    createdByUserId: owner.user.id,
    date: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
    startTime: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
    endTime: new Date(Date.now() - 40 * 60_000).toISOString(),
    recapPhotos: [{ url: "https://images.example.test/recap.webp" }],
    recapPublishedAt: new Date().toISOString()
  });
  const database = JSON.parse(fs.readFileSync(dataFile, "utf8"));
  database.events.push(activeEvent, endedEvent, expiredPublicEvent);
  fs.writeFileSync(dataFile, JSON.stringify(database, null, 2));

  const viewerHeaders = { Authorization: `Bearer ${viewer.token}` };
  const firstView = await fetch(`${baseUrl}/api/events/${activeEvent.id}/views`, { method: "POST", headers: viewerHeaders });
  const duplicateView = await fetch(`${baseUrl}/api/events/${activeEvent.id}/views`, { method: "POST", headers: viewerHeaders });
  const ownerView = await fetch(`${baseUrl}/api/events/${activeEvent.id}/views`, { method: "POST", headers: { Authorization: `Bearer ${owner.token}` } });
  assert.equal(firstView.status, 200);
  assert.deepEqual(await firstView.json(), { recorded: true });
  assert.equal(duplicateView.status, 200);
  assert.deepEqual(await duplicateView.json(), { recorded: false });
  assert.deepEqual(await ownerView.json(), { recorded: false });

  const ownerEventsResponse = await fetch(`${baseUrl}/api/events`, { headers: { Authorization: `Bearer ${owner.token}` } });
  const ownerEvents = (await ownerEventsResponse.json()).events;
  assert.equal(ownerEvents.find((event) => event.id === activeEvent.id).viewCount, 1);
  const ownerEngagementResponse = await fetch(`${baseUrl}/api/events/engagement`, {
    headers: { Authorization: `Bearer ${owner.token}` }
  });
  const ownerEngagement = (await ownerEngagementResponse.json()).updates.find((event) => event.id === activeEvent.id);
  assert.equal(ownerEngagement.viewCount, 1);
  const viewerEventsResponse = await fetch(`${baseUrl}/api/events`, { headers: viewerHeaders });
  const viewerEvent = (await viewerEventsResponse.json()).events.find((event) => event.id === activeEvent.id);
  assert.equal(Object.hasOwn(viewerEvent, "viewCount"), false);
  const viewerEngagementResponse = await fetch(`${baseUrl}/api/events/engagement`, { headers: viewerHeaders });
  const viewerEngagement = (await viewerEngagementResponse.json()).updates.find((event) => event.id === activeEvent.id);
  assert.equal(Object.hasOwn(viewerEngagement, "viewCount"), false);

  const dismissalResponse = await fetch(`${baseUrl}/api/events/${endedEvent.id}/recap-prompt-dismissal`, {
    method: "POST",
    headers: { ...{ "Content-Type": "application/json" }, Authorization: `Bearer ${owner.token}` }
  });
  assert.equal(dismissalResponse.status, 200);
  const refreshedOwnerEvents = await fetch(`${baseUrl}/api/events`, { headers: { Authorization: `Bearer ${owner.token}` } });
  const dismissedEvent = (await refreshedOwnerEvents.json()).events.find((event) => event.id === endedEvent.id);
  assert.equal(dismissedEvent.recapPromptDismissed, true);

  const publicRecapResponse = await fetch(`${baseUrl}/api/events/${expiredPublicEvent.id}`);
  assert.equal(publicRecapResponse.status, 200);
  const publicRecapEvent = (await publicRecapResponse.json()).event;
  assert.equal(publicRecapEvent.recapPhotos.length, 1);
  assert.equal(publicRecapEvent.viewCount, undefined);
  const ownerExpiredEventResponse = await fetch(`${baseUrl}/api/events/${expiredPublicEvent.id}`, {
    headers: { Authorization: `Bearer ${owner.token}` }
  });
  assert.equal(ownerExpiredEventResponse.status, 200);
  const ownerExpiredEvent = (await ownerExpiredEventResponse.json()).event;
  assert.equal(ownerExpiredEvent.viewCount, undefined);
});

test("Google onboarding saves a FUTApulse password that works for username sign-in", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const onboardingToken = jwt.sign({
    email: "google-new@example.com",
    name: "Google New",
    picture: "",
    googleSubject: "google-sub-new",
    tokenUse: "google-onboarding"
  }, process.env.JWT_SECRET, { expiresIn: "10m" });

  const invalid = await fetch(`${baseUrl}/api/auth/google`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ onboardingToken, username: "google_new", password: "weak", remember: false })
  });
  assert.equal(invalid.status, 400);

  const created = await fetch(`${baseUrl}/api/auth/google`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ onboardingToken, username: "google_new", password: "StrongPassword1", remember: false })
  });
  assert.equal(created.status, 200);
  assert.ok((await created.json()).token);

  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "google_new", password: "StrongPassword1", remember: false })
  });
  assert.equal(login.status, 200);
  assert.ok((await login.json()).token);
});

test("legacy Google-only accounts can set their first FUTApulse password using a short-lived setup token", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const legacyId = "legacy-google-account";
  const database = JSON.parse(fs.readFileSync(dataFile, "utf8"));
  database.users.push({
    id: legacyId,
    email: "google-legacy@example.com",
    username: "google_legacy",
    passwordHash: "",
    emailVerified: true,
    googleSubject: "google-sub-legacy",
    sessionVersion: 0,
    profile: { name: "Google Legacy", picture: "", faculty: "", department: "", level: "", role: "explorer" }
  });
  fs.writeFileSync(dataFile, JSON.stringify(database, null, 2));

  const onboardingToken = jwt.sign({
    email: "google-legacy@example.com",
    name: "Google Legacy",
    picture: "",
    googleSubject: "google-sub-legacy",
    tokenUse: "google-onboarding"
  }, process.env.JWT_SECRET, { expiresIn: "10m" });
  const googleSignIn = await fetch(`${baseUrl}/api/auth/google`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ onboardingToken, remember: false })
  });
  assert.equal(googleSignIn.status, 200);
  const googleSignInResult = await googleSignIn.json();
  assert.equal(googleSignInResult.passwordRequired, true);
  assert.equal(googleSignInResult.email, "google-legacy@example.com");
  const setup = await fetch(`${baseUrl}/api/auth/google/password`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ passwordSetupToken: googleSignInResult.passwordSetupToken, password: "LegacyPassword1", remember: false })
  });
  assert.equal(setup.status, 200);

  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "google_legacy", password: "LegacyPassword1", remember: false })
  });
  assert.equal(login.status, 200);
  assert.ok((await login.json()).token);
});

test("GET /api/events/hot applies end-of-day expiry to valid no-end legacy events", async () => {
  const originalDatabase = fs.readFileSync(dataFile, "utf8");
  const profile = { name: "Test Student", faculty: "SEET", department: "Computer Science", level: "200", role: "explorer" };
  const users = Array.from({ length: 4 }, (_, index) => ({
    id: `hot-grace-eligible-${index}`,
    emailVerified: true,
    profile: { ...profile }
  }));
  try {
    const database = JSON.parse(originalDatabase);
    fs.writeFileSync(dataFile, JSON.stringify({ ...database, users }, null, 2));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/events/hot`);
    assert.equal(response.status, 200);
    const { events } = await response.json();
    assert.ok(events.some((event) => event.id === "event-ended-29m"));
    assert.ok(!events.some((event) => event.id === "event-ended-31m"));
    assert.ok(events.some((event) => event.id === "event-no-end"),
      "valid legacy date-only events without an end time use their WAT end-of-day boundary");
    assert.ok(!events.some((event) => event.id === "event-invalid-window"));
  } finally {
    fs.writeFileSync(dataFile, originalDatabase);
  }
});

test("GET /api/events applies end-of-day expiry and omits invalid-time events", async () => {
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/events`);
  assert.equal(response.status, 200);
  const { events } = await response.json();
  const ids = new Set(events.map((event) => event.id));
  assert.ok(ids.has("event-ended-29m"));
  assert.ok(!ids.has("event-ended-31m"));
  assert.ok(ids.has("event-no-end"));
  assert.ok(!ids.has("event-invalid-window"));
});

test("SEO event previews render public metadata, category details, and safe image fallbacks", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const originalDatabase = fs.readFileSync(dataFile, "utf8");
  const now = Date.now();
  const publicEvent = createEvent({
    id: "seo-public-event",
    title: "FUTA Tech & Build Night",
    category: "tech",
    activity: "A student-led night of demos, building, and collaboration.",
    date: new Date(now + 2 * 86400_000).toISOString(),
    startTime: new Date(now + 2 * 86400_000).toISOString(),
    endTime: new Date(now + 2 * 86400_000 + 3_600_000).toISOString(),
    venue: "FUTA Innovation Hub",
    banner: "https://cdn.example.test/futa-tech-banner.webp",
    bannerImages: ["https://cdn.example.test/futa-tech-banner.webp"],
    createdByUserId: "seo-organizer"
  });
  const draftEvent = createEvent({ id: "seo-private-draft", title: "Private draft", status: "Draft" });
  const expiredEvent = createEvent({
    id: "seo-expired-event",
    title: "Expired event",
    date: new Date(now - 2 * 86400_000).toISOString(),
    startTime: new Date(now - 2 * 86400_000).toISOString(),
    endTime: new Date(now - 86400_000).toISOString()
  });
  fs.writeFileSync(dataFile, JSON.stringify({
    profiles: [],
    users: [{
      id: "seo-organizer",
      username: "event_builder",
      profile: { name: "Ada Event Builder", picture: "https://cdn.example.test/ada-profile.webp" }
    }],
    events: [publicEvent, draftEvent, expiredEvent]
  }, null, 2));

  try {
    const previewResponse = await fetch(`${baseUrl}/seo/events/seo-public-event/futa-tech-build-night?category=tech`);
    assert.equal(previewResponse.status, 200);
    const html = await previewResponse.text();
    assert.match(html, /<title>FUTA Tech &amp; Build Night \| Tech &amp; Innovation \| FUTApulse<\/title>/);
    assert.match(html, /property="og:title" content="FUTA Tech &amp; Build Night \| Tech &amp; Innovation \| FUTApulse"/);
    assert.match(html, /property="og:description"[^>]*Tech &amp; Innovation event at FUTA/);
    assert.match(html, /property="og:image" content="https:\/\/cdn\.example\.test\/futa-tech-banner\.webp"/);
    assert.match(html, /rel="canonical" href="https:\/\/www\.futapulse\.com\.ng\/events\/seo-public-event\/futa-tech-build-night"/);
    assert.match(html, /"name":"FUTA Tech & Build Night"/);
    assert.match(html, /FUTA Innovation Hub/);
    assert.match(html, /Ada Event Builder/);
    assert.match(html, /<main class="seo-event-share"/);
    assert.match(html, /View event on FUTApulse/);
    assert.doesNotMatch(html, /FUTA CAMPUS EVENT DISCOVERY/);
    assert.doesNotMatch(html, /attendeeUserIds|hypedUserIds|reminderUserIds/);

    publicEvent.banner = "";
    publicEvent.bannerImages = [];
    fs.writeFileSync(dataFile, JSON.stringify({
      profiles: [],
      users: [{
        id: "seo-organizer",
        username: "event_builder",
        profile: { name: "Ada Event Builder", picture: "https://cdn.example.test/ada-profile.webp" }
      }],
      events: [publicEvent, draftEvent, expiredEvent]
    }, null, 2));
    const fallbackResponse = await fetch(`${baseUrl}/seo/events/seo-public-event/futa-tech-build-night`);
    assert.equal(fallbackResponse.status, 200);
    const fallbackHtml = await fallbackResponse.text();
    assert.match(fallbackHtml, /property="og:image" content="https:\/\/cdn\.example\.test\/ada-profile\.webp"/);

    const draftResponse = await fetch(`${baseUrl}/seo/events/seo-private-draft/private-draft`);
    assert.equal(draftResponse.status, 404);
    assert.match(await draftResponse.text(), /noindex,nofollow/);
    const expiredResponse = await fetch(`${baseUrl}/seo/events/seo-expired-event/expired-event`);
    assert.equal(expiredResponse.status, 404);

    const sitemapResponse = await fetch(`${baseUrl}/sitemap.xml`);
    assert.equal(sitemapResponse.status, 200);
    const sitemap = await sitemapResponse.text();
    assert.match(sitemap, /https:\/\/www\.futapulse\.com\.ng\/events\/seo-public-event\/futa-tech-build-night/);
    assert.doesNotMatch(sitemap, /seo-private-draft|seo-expired-event/);

    const robotsResponse = await fetch(`${baseUrl}/robots.txt`);
    assert.equal(robotsResponse.status, 200);
    const robots = await robotsResponse.text();
    assert.match(robots, /Disallow: \/api\//);
    assert.match(robots, /Sitemap: https:\/\/www\.futapulse\.com\.ng\/sitemap\.xml/);
    assert.match(sitemap, /https:\/\/www\.futapulse\.com\.ng\/contact/);

    const aboutResponse = await fetch(`${baseUrl}/seo/pages/about`);
    assert.equal(aboutResponse.status, 200);
    const aboutHtml = await aboutResponse.text();
    assert.match(aboutHtml, /<title>About FUTApulse \| FUTA Campus Events<\/title>/);
    assert.match(aboutHtml, /rel="canonical" href="https:\/\/www\.futapulse\.com\.ng\/about"/);
    assert.match(aboutHtml, /property="og:description"/);
    assert.match(aboutHtml, /<h1>About FUTApulse \| FUTA Campus Events<\/h1>/);
    assert.doesNotMatch(aboutHtml, /FUTA CAMPUS EVENT DISCOVERY/);
    const unknownPageResponse = await fetch(`${baseUrl}/seo/pages/not-a-page`);
    assert.equal(unknownPageResponse.status, 404);

    const redirectResponse = await fetch(`${baseUrl}/seo/events/seo-public-event/old-event-title?category=tech`, { redirect: "manual" });
    assert.equal(redirectResponse.status, 308);
    assert.equal(redirectResponse.headers.get("location"), "https://www.futapulse.com.ng/events/seo-public-event/futa-tech-build-night?category=tech");
  } finally {
    fs.writeFileSync(dataFile, originalDatabase);
  }
});

test("hype and reminder toggles are account-bound, idempotent, and private to each viewer", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const first = await createVerifiedAccount(baseUrl, "toggle-first@futa.edu.ng", "toggle_first");
  const second = await createVerifiedAccount(baseUrl, "toggle-second@futa.edu.ng", "toggle_second");
  const toggle = (account, type, enabled) => fetch(`${baseUrl}/api/events/event-low/engagement`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${account.token}` },
    body: JSON.stringify({ type, enabled })
  });

  const initial = await fetch(`${baseUrl}/api/events`, { headers: { Authorization: `Bearer ${first.token}` } });
  const initialEvent = (await initial.json()).events.find((event) => event.id === "event-low");
  const initialHypeCount = initialEvent.flameCount;
  const initialReminderCount = initialEvent.reminderCount;

  const hyped = await toggle(first, "flame", true);
  assert.equal(hyped.status, 200);
  assert.equal((await hyped.json()).event.flameCount, initialHypeCount + 1);
  const repeatedHype = await toggle(first, "flame", true);
  assert.equal((await repeatedHype.json()).event.flameCount, initialHypeCount + 1);

  const reminded = await toggle(first, "reminder", true);
  assert.equal(reminded.status, 200);
  assert.equal((await reminded.json()).event.reminderCount, initialReminderCount + 1);
  const repeatedReminder = await toggle(first, "reminder", true);
  assert.equal((await repeatedReminder.json()).event.reminderCount, initialReminderCount + 1);

  const firstEvents = await fetch(`${baseUrl}/api/events`, { headers: { Authorization: `Bearer ${first.token}` } });
  const firstEvent = (await firstEvents.json()).events.find((event) => event.id === "event-low");
  assert.equal(firstEvent.isHyped, true);
  assert.equal(firstEvent.isReminded, true);
  assert.equal("hypedUserIds" in firstEvent, false);
  assert.equal("reminderUserIds" in firstEvent, false);

  const secondEvents = await fetch(`${baseUrl}/api/events`, { headers: { Authorization: `Bearer ${second.token}` } });
  const secondEvent = (await secondEvents.json()).events.find((event) => event.id === "event-low");
  assert.equal(secondEvent.isHyped, false);
  assert.equal(secondEvent.isReminded, false);

  const unHyped = await toggle(first, "flame", false);
  const unReminded = await toggle(first, "reminder", false);
  assert.equal((await unHyped.json()).event.flameCount, initialHypeCount);
  assert.equal((await unReminded.json()).event.reminderCount, initialReminderCount);
});

test("event interaction limits are shared across routes, account-scoped, and allow ordinary retries", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const limitedAccount = await createVerifiedAccount(baseUrl, "interaction-limit@futa.edu.ng", "interaction_limit");
  const otherAccount = await createVerifiedAccount(baseUrl, "interaction-limit-other@futa.edu.ng", "interaction_limit_other");
  const headers = (account) => ({
    "Content-Type": "application/json",
    Authorization: `Bearer ${account.token}`
  });
  const hypeRequest = (account) => fetch(`${baseUrl}/api/events/event-zero/hype`, {
    method: "POST",
    headers: headers(account),
    body: JSON.stringify({ enabled: false })
  });

  for (let attempt = 0; attempt < 120; attempt += 1) {
    assert.equal((await hypeRequest(limitedAccount)).status, 200);
  }
  for (const request of [
    () => hypeRequest(limitedAccount),
    () => fetch(`${baseUrl}/api/events/event-zero/engagement`, {
      method: "PATCH",
      headers: headers(limitedAccount),
      body: JSON.stringify({ type: "rsvp", attending: false })
    }),
    () => fetch(`${baseUrl}/api/events/event-zero/reminders/schedule`, {
      method: "POST",
      headers: headers(limitedAccount),
      body: JSON.stringify({ notifyAt: new Date(Date.now() + 60_000).toISOString() })
    })
  ]) {
    const response = await request();
    assert.equal(response.status, 429);
    assert.match((await response.json()).error, /Too many event interactions/);
  }

  assert.equal((await hypeRequest(otherAccount)).status, 200, "a separate account has its own interaction budget");
  const retryResponse = await hypeRequest(limitedAccount);
  assert.equal(retryResponse.status, 429, "repeated state-setting requests count toward the abuse cap");
});

test("PATCH engagement requires sign-in and applies idempotent attendance changes", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const unauthenticated = await fetch(`${baseUrl}/api/events/event-zero/engagement`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "rsvp", attending: true })
  });
  assert.equal(unauthenticated.status, 401);

  const account = await createVerifiedAccount(baseUrl, "attendance-test@futa.edu.ng", "attendance_test");
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${account.token}` };
  const request = (attending) => fetch(`${baseUrl}/api/events/event-zero/engagement`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ type: "rsvp", attending })
  });
  const firstResponse = await request(true);
  assert.equal(firstResponse.status, 200);
  const firstBody = await firstResponse.json();
  assert.equal(firstBody.event.rsvpCount, 1);
  assert.equal(firstBody.event.turnoutCount, 1);

  const removalResponse = await request(false);
  assert.equal(removalResponse.status, 200);
  const removalBody = await removalResponse.json();
  assert.equal(removalBody.event.rsvpCount, 0);
  assert.equal(removalBody.event.turnoutCount, 0);

  const retryResponse = await request(false);
  assert.equal(retryResponse.status, 200);
  const retryBody = await retryResponse.json();
  assert.equal(retryBody.event.rsvpCount, 0);
  assert.equal(retryBody.event.turnoutCount, 0);
});

test("PATCH engagement initializes RSVP count from legacy turnout count", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const account = await createVerifiedAccount(baseUrl, "legacy-attendance-test@futa.edu.ng", "legacy_attendance_test");
  const response = await fetch(`${baseUrl}/api/events/event-legacy/engagement`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${account.token}` },
    body: JSON.stringify({ type: "rsvp", attending: true })
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.event.rsvpCount, 1);
  assert.equal(body.event.turnoutCount, 1);
});

test("PATCH engagement requires an account for reminder toggles", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const unauthenticated = await fetch(`${baseUrl}/api/events/event-mid/engagement`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "reminder", enabled: true })
  });
  assert.equal(unauthenticated.status, 401);
});

test("PATCH rejects unsupported engagement types", async () => {
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/events/event-low/engagement`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "unknown" })
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "Engagement type must be one of: flame, reminder, rsvp.");
});

test("POST /api/events/:eventId/hype requires sign-in and applies an idempotent account toggle", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const account = await createVerifiedAccount(baseUrl, "route-hype@futa.edu.ng", "route_hype");
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${account.token}` };
  const request = (enabled) => fetch(`${baseUrl}/api/events/event-zero/hype`, {
    method: "POST",
    headers,
    body: JSON.stringify({ enabled })
  });
  const denied = await fetch(`${baseUrl}/api/events/event-zero/hype`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: true }) });
  assert.equal(denied.status, 401);
  const response = await request(true);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.hypeCount, 1);
  assert.equal(body.event.flameCount, 1);
  assert.equal(body.event.isHot, false);
  assert.equal(body.event.isHyped, true);
  const repeated = await request(true);
  assert.equal((await repeated.json()).hypeCount, 1);
  const removed = await request(false);
  assert.equal((await removed.json()).hypeCount, 0);
});

test("login distinguishes an unknown username from an incorrect password", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  await createVerifiedAccount(baseUrl, "auth-test@futa.edu.ng", "auth_test");

  const unknown = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "no_such_user", password: "correct-password" })
  });
  assert.equal(unknown.status, 404);
  assert.match((await unknown.json()).error, /Create an account/);

  const wrongPassword = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "auth_test", password: "incorrect-password" })
  });
  assert.equal(wrongPassword.status, 401);
  assert.match((await wrongPassword.json()).error, /Incorrect password/);
});

test("signing in on another device invalidates the previous account session", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const initialSession = await createVerifiedAccount(baseUrl, "single-session@futa.edu.ng", "single_session");

  const firstLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "single_session", password: "CorrectPassword1" })
  });
  assert.equal(firstLogin.status, 200);
  const firstToken = (await firstLogin.json()).token;

  const initialSessionCheck = await fetch(`${baseUrl}/api/auth/session`, {
    headers: { Authorization: `Bearer ${initialSession.token}` }
  });
  assert.equal(initialSessionCheck.status, 401);

  const secondLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "single_session", password: "CorrectPassword1" })
  });
  assert.equal(secondLogin.status, 200);
  const secondToken = (await secondLogin.json()).token;

  const firstSessionCheck = await fetch(`${baseUrl}/api/auth/session`, {
    headers: { Authorization: `Bearer ${firstToken}` }
  });
  assert.equal(firstSessionCheck.status, 401);

  const currentSessionCheck = await fetch(`${baseUrl}/api/auth/session`, {
    headers: { Authorization: `Bearer ${secondToken}` }
  });
  assert.equal(currentSessionCheck.status, 200);
});

test("signup accepts accented usernames and preserves their exact profile spelling", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const account = await createVerifiedAccount(baseUrl, "unicode-name@futa.edu.ng", "Månûël");
  assert.equal(account.user.username, "månûël");
  assert.equal(account.user.profile.name, "Månûël");

  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "MÅNÛËL", password: "CorrectPassword1" })
  });
  assert.equal(login.status, 200);
  assert.equal((await login.json()).user.profile.name, "Månûël");
});

test("profile username and faculty changes are capped at two server-enforced edits", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const signup = await createVerifiedAccount(baseUrl, "limits-test@futa.edu.ng", "limits_test");
  const authHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${signup.token}` };

  const setupResponse = await fetch(`${baseUrl}/api/profile/setup`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ username: "limits_test", displayName: "Limits Test", faculty: "SEET", department: "EEE", level: "300", role: "explorer" })
  });
  assert.equal(setupResponse.status, 200);

  const update = (username, faculty) => fetch(`${baseUrl}/api/auth/profile`, {
    method: "PATCH",
    headers: authHeaders,
    body: JSON.stringify({
      username,
      profile: { name: "Limits Test", faculty, department: "EEE", level: "300", role: "explorer" }
    })
  });
  assert.equal((await update("limits_one", "SEMS")).status, 200);
  assert.equal((await update("limits_two", "SLS")).status, 200);
  const rejected = await update("limits_three", "SOC");
  assert.equal(rejected.status, 403);
  assert.match((await rejected.json()).error, /two-change limit/);
});

test("legacy SEET profiles can select a current faculty even after reaching the edit cap", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const account = await createVerifiedAccount(baseUrl, "legacy-seet@futa.edu.ng", "legacy_seet");
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${account.token}` };
  const setup = await fetch(`${baseUrl}/api/profile/setup`, {
    method: "POST",
    headers,
    body: JSON.stringify({ username: "legacy_seet", displayName: "Legacy SEET", faculty: "SEET", department: "EEE", level: "300", role: "explorer" })
  });
  assert.equal(setup.status, 200);

  const database = JSON.parse(fs.readFileSync(dataFile, "utf8"));
  const storedUser = database.users.find((item) => item.username === "legacy_seet");
  storedUser.facultyChanges = 2;
  fs.writeFileSync(dataFile, JSON.stringify(database, null, 2));

  const response = await fetch(`${baseUrl}/api/auth/profile`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      username: "legacy_seet",
      profile: { name: "Legacy SEET", faculty: "SESE", department: "EEE", level: "300", role: "explorer" }
    })
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.user.profile.faculty, "SESE");
  assert.equal(body.user.editableFields.facultyChanges, 3);
});

test("event organizer details follow the account's current profile", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const account = await createVerifiedAccount(baseUrl, "event-owner@futa.edu.ng", "event_owner");
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${account.token}` };
  const setup = await fetch(`${baseUrl}/api/profile/setup`, {
    method: "POST",
    headers,
    body: JSON.stringify({ username: "event_owner", displayName: "Event Owner", faculty: "SEET", department: "EEE", level: "300", role: "explorer" })
  });
  assert.equal(setup.status, 200);

  const start = new Date(Date.now() + 30 * 86400000);
  const eventResponse = await fetch(`${baseUrl}/api/events`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      title: "Independent Robotics Showcase",
      category: "tech",
      activity: "A test event for profile synchronization",
      date: start.toISOString(),
      startTime: start.toISOString(),
      endTime: new Date(start.getTime() + 3600000).toISOString(),
      venue: "Sports Complex",
      audience: ["all"],
      status: "Published"
    })
  });
  assert.equal(eventResponse.status, 201);
  const created = await eventResponse.json();
  assert.equal(created.event.organizerUsername, "event_owner");

  const rejectedInlinePhoto = await fetch(`${baseUrl}/api/auth/profile`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      username: "new_event_owner",
      profile: { name: "New Event Owner", faculty: "SEMS", department: "GEM", level: "400", role: "explorer", picture: "data:image/png;base64,bmV3" }
    })
  });
  assert.equal(rejectedInlinePhoto.status, 400);
  const profileUpdate = await fetch(`${baseUrl}/api/auth/profile`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      username: "new_event_owner",
      profile: { name: "New Event Owner", faculty: "SEMS", department: "GEM", level: "400", role: "explorer", picture: "https://cdn.example.test/new-profile.webp" }
    })
  });
  assert.equal(profileUpdate.status, 200);

  const eventListResponse = await fetch(`${baseUrl}/api/events`, { headers });
  assert.equal(eventListResponse.status, 200);
  const eventList = await eventListResponse.json();
  const updatedEvent = eventList.events.find((event) => event.id === created.event.id);
  assert.equal(updatedEvent.organizerName, "New Event Owner");
  assert.equal(updatedEvent.organizerUsername, "new_event_owner");
  assert.equal(updatedEvent.organizerFaculty, "SEMS");
  assert.equal(updatedEvent.organizerPicture, "https://cdn.example.test/new-profile.webp");

  const engagementResponse = await fetch(`${baseUrl}/api/events/${created.event.id}/engagement`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ type: "flame", enabled: true })
  });
  assert.equal(engagementResponse.status, 200);
  const engagement = await engagementResponse.json();
  assert.equal(engagement.event.organizerPicture, "https://cdn.example.test/new-profile.webp");
});

test("event creation retries reuse the original event after a lost response", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const owner = await createVerifiedAccount(baseUrl, "idempotent-event@futa.edu.ng", "idempotent_event");
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${owner.token}` };
  const setup = await fetch(`${baseUrl}/api/profile/setup`, {
    method: "POST",
    headers,
    body: JSON.stringify({ username: "idempotent_event", displayName: "Idempotent Event", faculty: "SEET", department: "EEE", level: "300", role: "explorer" })
  });
  assert.equal(setup.status, 200);

  const clientRequestId = "event-create-retry-123456789";
  const start = new Date(Date.now() + 86400000);
  const payload = {
    clientRequestId,
    title: "Event created once despite retries",
    category: "academic",
    activity: "Retry-safe event submission",
    date: start.toISOString(),
    startTime: start.toISOString(),
    endTime: new Date(start.getTime() + 3600000).toISOString(),
    venue: "Lecture Theatre",
    audience: ["all"],
    status: "Draft"
  };
  const firstResponse = await fetch(`${baseUrl}/api/events`, { method: "POST", headers, body: JSON.stringify(payload) });
  assert.equal(firstResponse.status, 201);
  const firstEvent = (await firstResponse.json()).event;
  assert.equal(firstEvent.clientRequestId, undefined, "internal retry identifiers must not be exposed publicly");
  assert.equal(firstEvent.revision, 1);

  const draftRetryResponse = await fetch(`${baseUrl}/api/events`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ...payload, activity: "Updated details after draft sync retry" })
  });
  assert.equal(draftRetryResponse.status, 201);
  const draftRetryEvent = (await draftRetryResponse.json()).event;
  assert.equal(draftRetryEvent.id, firstEvent.id);
  assert.equal(draftRetryEvent.activity, "Updated details after draft sync retry");
  assert.equal(draftRetryEvent.revision, firstEvent.revision + 1);

  const staleRetryResponse = await fetch(`${baseUrl}/api/events`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      ...payload,
      expectedRevision: firstEvent.revision,
      activity: "Stale retry must not overwrite the latest draft"
    })
  });
  assert.equal(staleRetryResponse.status, 409);
  assert.equal((await staleRetryResponse.json()).code, "EVENT_VERSION_CONFLICT");

  const publishResponse = await fetch(`${baseUrl}/api/events`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ...payload, status: "Published", activity: "Updated details after draft sync retry" })
  });
  assert.equal(publishResponse.status, 201);
  assert.equal((await publishResponse.json()).event.id, firstEvent.id);

  const retryResponse = await fetch(`${baseUrl}/api/events`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ...payload, status: "Published", activity: "Updated details after draft sync retry" })
  });
  assert.equal(retryResponse.status, 200);
  const retryEvent = (await retryResponse.json()).event;
  assert.equal(retryEvent.id, firstEvent.id);

  const ownerEvents = await fetch(`${baseUrl}/api/events`, { headers });
  const matchingEvents = (await ownerEvents.json()).events.filter((event) => event.title === payload.title);
  assert.equal(matchingEvents.length, 1);

  const directPublishStart = new Date(Date.now() + 2 * 86400000);
  const directPublishPayload = {
    ...payload,
    clientRequestId: "event-direct-publish-123456789",
    title: "Publish directly without a draft",
    status: "Published",
    date: directPublishStart.toISOString(),
    startTime: directPublishStart.toISOString(),
    endTime: new Date(directPublishStart.getTime() + 3600000).toISOString()
  };
  const directPublishResponse = await fetch(`${baseUrl}/api/events`, {
    method: "POST",
    headers,
    body: JSON.stringify(directPublishPayload)
  });
  assert.equal(directPublishResponse.status, 201);
  const directPublishedEvent = (await directPublishResponse.json()).event;
  assert.equal(directPublishedEvent.status, "Published",
    "a new event can be published to the feed without first creating a server draft");
  const directEventFeed = await fetch(`${baseUrl}/api/events`, { headers });
  assert.equal((await directEventFeed.json()).events.filter((event) => event.id === directPublishedEvent.id).length, 1);
});

test("event edits enforce allowlisted fields, revision conflicts, shared validation, and cursor pages", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const owner = await createVerifiedAccount(baseUrl, "event-edit-safety@futa.edu.ng", "event_edit_safety");
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${owner.token}` };
  const profile = await fetch(`${baseUrl}/api/profile/setup`, {
    method: "POST",
    headers,
    body: JSON.stringify({ username: "event_edit_safety", displayName: "Event Edit Safety", faculty: "SEET", department: "EEE", level: "300", role: "explorer" })
  });
  assert.equal(profile.status, 200);

  const created = await fetch(`${baseUrl}/api/events`, {
    method: "POST",
    headers,
    body: JSON.stringify({ title: "Safe event draft", category: "academic", activity: "Original", status: "Draft" })
  });
  assert.equal(created.status, 201);
  const original = (await created.json()).event;

  const missingVersion = await fetch(`${baseUrl}/api/events/${original.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ title: "Missing version" })
  });
  assert.equal(missingVersion.status, 428);

  const protectedField = await fetch(`${baseUrl}/api/events/${original.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ expectedRevision: original.revision, createdByUserId: owner.user.id })
  });
  assert.equal(protectedField.status, 400);

  const invalidCategory = await fetch(`${baseUrl}/api/events/${original.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ expectedRevision: original.revision, category: "unrecognized" })
  });
  assert.equal(invalidCategory.status, 400);

  const updatedResponse = await fetch(`${baseUrl}/api/events/${original.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ expectedRevision: original.revision, title: "Updated safe event draft" })
  });
  assert.equal(updatedResponse.status, 200);
  const updated = (await updatedResponse.json()).event;
  assert.equal(updated.revision, original.revision + 1);
  assert.equal(updated.createdByUserId, owner.user.id);

  const staleEdit = await fetch(`${baseUrl}/api/events/${original.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ expectedRevision: original.revision, title: "Stale overwrite" })
  });
  assert.equal(staleEdit.status, 409);

  const tooLongTitle = await fetch(`${baseUrl}/api/events`, {
    method: "POST",
    headers,
    body: JSON.stringify({ title: "x".repeat(121), status: "Draft" })
  });
  assert.equal(tooLongTitle.status, 400);

  const expectedDraftIds = new Set([original.id]);
  for (const title of ["Second safe draft", "Third safe draft"]) {
    const additional = await fetch(`${baseUrl}/api/events`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title, status: "Draft" })
    });
    assert.equal(additional.status, 201);
    expectedDraftIds.add((await additional.json()).event.id);
  }

  const firstPageResponse = await fetch(`${baseUrl}/api/events?limit=1`, { headers });
  assert.equal(firstPageResponse.status, 200);
  const firstPage = await firstPageResponse.json();
  assert.equal(firstPage.events.length, 1);
  assert.equal("registrationFields" in firstPage.events[0], false);
  const etag = firstPageResponse.headers.get("etag");
  assert.ok(etag);
  const cachedPage = await fetch(`${baseUrl}/api/events?limit=1`, {
    headers: { ...headers, "If-None-Match": etag }
  });
  assert.equal(cachedPage.status, 304);
  assert.equal(await cachedPage.text(), "");
  assert.equal(firstPage.hasMore, true);
  const ids = new Set(firstPage.events.map((event) => event.id));
  let cursor = firstPage.nextCursor;
  let hasMore = firstPage.hasMore;
  while (hasMore) {
    const pageResponse = await fetch(`${baseUrl}/api/events?limit=1&cursor=${encodeURIComponent(cursor)}`, { headers });
    assert.equal(pageResponse.status, 200);
    const page = await pageResponse.json();
    assert.equal(page.events.length, 1);
    for (const event of page.events) {
      assert.equal(ids.has(event.id), false, "cursor pages must not repeat events");
      ids.add(event.id);
    }
    cursor = page.nextCursor;
    hasMore = page.hasMore;
  }
  for (const id of expectedDraftIds) assert.equal(ids.has(id), true);

  const compressedFeedUrl = `${baseUrl}/api/events?limit=100`;
  const compressedHeaders = { Authorization: headers.Authorization };
  const brotliFeed = await getRawHttpResponse(compressedFeedUrl, {
    ...compressedHeaders,
    "Accept-Encoding": "br"
  });
  assert.equal(brotliFeed.headers["content-encoding"], "br");
  assert.ok(brotliDecompressSync(brotliFeed.body).length > 1024);
  const gzipFeed = await getRawHttpResponse(compressedFeedUrl, {
    ...compressedHeaders,
    "Accept-Encoding": "gzip"
  });
  assert.equal(gzipFeed.headers["content-encoding"], "gzip");

  const invalidLimit = await fetch(`${baseUrl}/api/events?limit=101`, { headers });
  assert.equal(invalidLimit.status, 400);
  const invalidCursor = await fetch(`${baseUrl}/api/events?cursor=not-a-cursor`, { headers });
  assert.equal(invalidCursor.status, 400);
});

test("drafts are private and only their owner can permanently delete them", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const owner = await createVerifiedAccount(baseUrl, "draft-owner@futa.edu.ng", "draft_owner");
  const ownerHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${owner.token}` };
  const setup = await fetch(`${baseUrl}/api/profile/setup`, {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify({ username: "draft_owner", displayName: "Draft Owner", faculty: "SEET", department: "EEE", level: "300", role: "explorer" })
  });
  assert.equal(setup.status, 200);

  const create = await fetch(`${baseUrl}/api/events`, {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify({ title: "Private draft", category: "academic", activity: "Draft details", status: "Draft" })
  });
  assert.equal(create.status, 201);
  const draft = (await create.json()).event;

  const guestEvents = await fetch(`${baseUrl}/api/events`);
  assert.equal(guestEvents.status, 200);
  assert.ok(!(await guestEvents.json()).events.some((event) => event.id === draft.id));
  const ownerEvents = await fetch(`${baseUrl}/api/events`, { headers: ownerHeaders });
  assert.ok((await ownerEvents.json()).events.some((event) => event.id === draft.id));

  const other = await createVerifiedAccount(baseUrl, "other-user@futa.edu.ng", "other_user");
  const otherHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${other.token}` };
  const forbidden = await fetch(`${baseUrl}/api/events/${draft.id}`, { method: "DELETE", headers: otherHeaders });
  assert.equal(forbidden.status, 403);
  const removed = await fetch(`${baseUrl}/api/events/${draft.id}`, { method: "DELETE", headers: ownerHeaders });
  assert.equal(removed.status, 200);
  const ownerEventsAfterDelete = await fetch(`${baseUrl}/api/events`, { headers: ownerHeaders });
  assert.ok(!(await ownerEventsAfterDelete.json()).events.some((event) => event.id === draft.id));
});

test("event banner data is rejected and direct uploads require configured Cloudinary storage", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const owner = await createVerifiedAccount(baseUrl, "banner-storage@futa.edu.ng", "banner_storage");
  const headers = { "Content-Type": "application/json", Authorization: "Bearer " + owner.token };
  const setup = await fetch(`${baseUrl}/api/profile/setup`, {
    method: "POST",
    headers,
    body: JSON.stringify({ username: "banner_storage", displayName: "Banner Storage", faculty: "SEET", department: "EEE", level: "300", role: "explorer" })
  });
  assert.equal(setup.status, 200);

  const previousVariables = {
    CLOUDINARY_CLOUD_NAME: process.env.CLOUDINARY_CLOUD_NAME,
    CLOUDINARY_API_KEY: process.env.CLOUDINARY_API_KEY,
    CLOUDINARY_API_SECRET: process.env.CLOUDINARY_API_SECRET
  };
  process.env.CLOUDINARY_CLOUD_NAME = "";
  process.env.CLOUDINARY_API_KEY = "";
  process.env.CLOUDINARY_API_SECRET = "";
  try {
    const response = await fetch(`${baseUrl}/api/events`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "Banner storage draft",
        category: "academic",
        activity: "Draft details",
        status: "Draft",
        bannerImages: ["data:image/png;base64,iVBORw0KGgo="]
      })
    });
    assert.equal(response.status, 400);
    const result = await response.json();
    assert.match(result.error, /banner/i);
    const signatureResponse = await fetch(`${baseUrl}/api/media/signature`, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "event-banner" })
    });
    assert.equal(signatureResponse.status, 503);
    const signatureError = await signatureResponse.json();
    assert.match(signatureError.error, /CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET/);
    const eventsResponse = await fetch(`${baseUrl}/api/events`, { headers });
    assert.ok(!(await eventsResponse.json()).events.some((event) => event.title === "Banner storage draft"));
  } finally {
    for (const [key, value] of Object.entries(previousVariables)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("direct media signatures are authenticated, scoped to the user's asset folder, and WebP-only", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const owner = await createVerifiedAccount(baseUrl, "media-signature@futa.edu.ng", "media_signature");
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${owner.token}` };
  const previousVariables = {
    CLOUDINARY_CLOUD_NAME: process.env.CLOUDINARY_CLOUD_NAME,
    CLOUDINARY_API_KEY: process.env.CLOUDINARY_API_KEY,
    CLOUDINARY_API_SECRET: process.env.CLOUDINARY_API_SECRET
  };
  process.env.CLOUDINARY_CLOUD_NAME = "futapulse-test";
  process.env.CLOUDINARY_API_KEY = "test-api-key";
  process.env.CLOUDINARY_API_SECRET = "test-api-secret";
  try {
    const response = await fetch(`${baseUrl}/api/media/signature`, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "profile-photo" })
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.match(result.uploadUrl, /^https:\/\/api\.cloudinary\.com\/v1_1\/futapulse-test\/image\/upload$/);
    assert.equal(result.params.folder, `futapulse/users/${owner.user.id}/profile`);
    assert.equal(result.params.format, "webp");
    assert.equal(result.params.transformation, "w_512,h_512,c_limit");
    assert.match(result.signature, /^[a-f0-9]{40}$/i);
    const unauthorized = await fetch(`${baseUrl}/api/media/signature`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "event-banner" })
    });
    assert.equal(unauthorized.status, 401);
  } finally {
    for (const [key, value] of Object.entries(previousVariables)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("Cloudinary verification is admin-only, checks credentials, and never returns secret values", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const admin = await createVerifiedAccount(baseUrl, "immanuelidowu1@gmail.com", "cloudinary_admin");
  const ordinaryUser = await createVerifiedAccount(baseUrl, "cloudinary-user@futa.edu.ng", "cloudinary_user");
  const previousVariables = {
    CLOUDINARY_CLOUD_NAME: process.env.CLOUDINARY_CLOUD_NAME,
    CLOUDINARY_API_KEY: process.env.CLOUDINARY_API_KEY,
    CLOUDINARY_API_SECRET: process.env.CLOUDINARY_API_SECRET
  };
  const originalPing = cloudinary.api.ping;
  const adminHeaders = { Authorization: `Bearer ${admin.token}` };

  try {
    const unauthenticated = await fetch(`${baseUrl}/api/admin/cloudinary/verify`);
    assert.equal(unauthenticated.status, 401);

    const forbidden = await fetch(`${baseUrl}/api/admin/cloudinary/verify`, {
      headers: { Authorization: `Bearer ${ordinaryUser.token}` }
    });
    assert.equal(forbidden.status, 403);

    process.env.CLOUDINARY_CLOUD_NAME = " ";
    process.env.CLOUDINARY_API_KEY = "";
    process.env.CLOUDINARY_API_SECRET = "";
    const missing = await fetch(`${baseUrl}/api/admin/cloudinary/verify`, { headers: adminHeaders });
    assert.equal(missing.status, 503);
    assert.deepEqual((await missing.json()).missingVariables, [
      "CLOUDINARY_CLOUD_NAME",
      "CLOUDINARY_API_KEY",
      "CLOUDINARY_API_SECRET"
    ]);

    process.env.CLOUDINARY_CLOUD_NAME = "test-cloud";
    process.env.CLOUDINARY_API_KEY = "test-api-key";
    process.env.CLOUDINARY_API_SECRET = "test-api-secret";
    cloudinary.api.ping = async () => ({ status: "ok" });
    const valid = await fetch(`${baseUrl}/api/admin/cloudinary/verify`, { headers: adminHeaders });
    assert.equal(valid.status, 200);
    assert.deepEqual(await valid.json(), { configured: true, valid: true });

    cloudinary.api.ping = async () => {
      const error = new Error("Invalid signature");
      error.http_code = 401;
      throw error;
    };
    const rejected = await fetch(`${baseUrl}/api/admin/cloudinary/verify`, { headers: adminHeaders });
    assert.equal(rejected.status, 502);
    const rejectedBody = await rejected.json();
    assert.equal(rejectedBody.category, "invalid_credentials");
    assert.equal(JSON.stringify(rejectedBody).includes("test-api-secret"), false);
  } finally {
    cloudinary.api.ping = originalPing;
    for (const [key, value] of Object.entries(previousVariables)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("optional end-time publishing, custom audience labels, and organizer event closure work end to end", async () => {
  const originalDatabase = fs.readFileSync(dataFile, "utf8");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const owner = await createVerifiedAccount(baseUrl, "event-studio-owner@futa.edu.ng", "event_studio_owner");
    const viewer = await createVerifiedAccount(baseUrl, "event-studio-viewer@futa.edu.ng", "event_studio_viewer");
    const ownerHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${owner.token}` };
    const viewerHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${viewer.token}` };
    for (const [headers, username, level] of [
      [ownerHeaders, "event_studio_owner", "200"],
      [viewerHeaders, "event_studio_viewer", "500"]
    ]) {
      const profile = await fetch(`${baseUrl}/api/profile/setup`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          username,
          displayName: username,
          faculty: "SEET",
          department: "Computer Science",
          level,
          role: "explorer"
        })
      });
      assert.equal(profile.status, 200);
    }

    const start = new Date(Date.now() + 60 * 60_000);
    const missingStartTime = await fetch(`${baseUrl}/api/events`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({
        title: "Event Studio missing start-time test",
        category: "social",
        activity: "Start time is mandatory",
        date: start.toISOString(),
        venue: "Test Hall",
        audience: ["all"],
        status: "Published"
      })
    });
    assert.equal(missingStartTime.status, 400);

    const createResponse = await fetch(`${baseUrl}/api/events`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({
        title: "Event Studio optional end test",
        category: "social",
        activity: "Verify custom audience and end-of-day behavior",
        date: start.toISOString(),
        startTime: start.toISOString(),
        venue: "Test Hall",
        audience: ["100"],
        audienceLabel: "FUTA Freshers",
        requiresCustomRegistration: true,
        registrationFields: [{ id: "fullName", label: "Full name", type: "text", required: true }],
        status: "Published"
      })
    });
    assert.equal(createResponse.status, 201);
    const createdEvent = (await createResponse.json()).event;
    const campusDateParts = new Intl.DateTimeFormat("en", {
      timeZone: "Africa/Lagos",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(start);
    const campusDate = Object.fromEntries(campusDateParts
      .filter((part) => ["year", "month", "day"].includes(part.type))
      .map(({ type, value }) => [type, value]));
    const expectedEnd = new Date(parseCampusDateTime(
      `${campusDate.year}-${campusDate.month}-${campusDate.day}T23:59`
    ).getTime() + 59_999);
    assert.equal(createdEvent.endTime, undefined);
    assert.equal(createdEvent.effectiveEndTime, expectedEnd.toISOString());
    assert.equal(createdEvent.audienceLabel, "FUTA Freshers");

    const viewerFeed = await fetch(`${baseUrl}/api/events`, { headers: viewerHeaders });
    assert.equal(viewerFeed.status, 200);
    assert.ok((await viewerFeed.json()).events.some((event) => event.id === createdEvent.id),
      "custom audience label events must be visible to students outside the selected level");

    const levelSpecificEventResponse = await fetch(`${baseUrl}/api/events`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({
        title: "Event Studio audience visibility test",
        category: "social",
        activity: "Visible to every campus student",
        date: new Date(start.getTime() + 5 * 60_000).toISOString(),
        startTime: new Date(start.getTime() + 5 * 60_000).toISOString(),
        venue: "Second Test Hall",
        audience: ["100"],
        status: "Published",
        allowSimilar: true
      })
    });
    assert.equal(levelSpecificEventResponse.status, 201);
    const levelSpecificEvent = (await levelSpecificEventResponse.json()).event;
    const levelFilteredFeed = await fetch(`${baseUrl}/api/events?level=500`, { headers: viewerHeaders });
    assert.equal(levelFilteredFeed.status, 200);
    assert.ok((await levelFilteredFeed.json()).events.some((event) => event.id === levelSpecificEvent.id),
      "target audience levels are descriptive only and never hide events from other levels");

    const duplicateResponse = await fetch(`${baseUrl}/api/events`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({
        title: "Event Studio optional end test",
        category: "social",
        activity: "Verify custom audience and end-of-day behavior",
        date: start.toISOString(),
        startTime: start.toISOString(),
        venue: "Test Hall",
        audience: ["100"],
        audienceLabel: "FUTA Freshers",
        requiresCustomRegistration: true,
        registrationFields: [{ id: "fullName", label: "Full name", type: "text", required: true }],
        status: "Published"
      })
    });
    assert.equal(duplicateResponse.status, 409);
    assert.equal((await duplicateResponse.json()).code, "DUPLICATE_EVENT",
      "events with no explicit end should still participate in exact duplicate protection");

    const unauthorizedClose = await fetch(`${baseUrl}/api/events/${createdEvent.id}/end`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({ expectedRevision: createdEvent.revision })
    });
    assert.equal(unauthorizedClose.status, 403);

    const prematureOwnerClose = await fetch(`${baseUrl}/api/events/${createdEvent.id}/end`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ expectedRevision: createdEvent.revision })
    });
    assert.equal(prematureOwnerClose.status, 409);
    assert.equal((await prematureOwnerClose.json()).code, "EVENT_NOT_LIVE");

    const liveStart = new Date(Date.now() - 60_000).toISOString();
    const liveEnd = new Date(Date.now() + 60 * 60_000).toISOString();
    const liveEventResponse = await fetch(`${baseUrl}/api/events`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({
        title: "Event Studio live close test",
        category: "social",
        activity: "Close only after this event has started",
        date: liveStart,
        startTime: liveStart,
        endTime: liveEnd,
        venue: "Test Hall",
        audience: ["all"],
        status: "Published",
        allowSimilar: true
      })
    });
    assert.equal(liveEventResponse.status, 201);
    const liveEvent = (await liveEventResponse.json()).event;

    const closeResponse = await fetch(`${baseUrl}/api/events/${liveEvent.id}/end`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ expectedRevision: liveEvent.revision })
    });
    assert.equal(closeResponse.status, 200);
    const closedEvent = (await closeResponse.json()).event;
    assert.ok(closedEvent.manuallyEndedAt);
    assert.equal(closedEvent.isEnded, true);
    assert.equal(closedEvent.effectiveEndTime, closedEvent.manuallyEndedAt);

    const closedRegistration = await fetch(`${baseUrl}/api/events/${liveEvent.id}/register`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({ answers: [{ fieldId: "fullName", value: "Test Attendee" }] })
    });
    assert.equal(closedRegistration.status, 409);

    const closedRsvp = await fetch(`${baseUrl}/api/events/${liveEvent.id}/engagement`, {
      method: "PATCH",
      headers: viewerHeaders,
      body: JSON.stringify({ type: "rsvp", attending: true })
    });
    assert.equal(closedRsvp.status, 409);

    const updatedViewerFeed = await fetch(`${baseUrl}/api/events`, { headers: viewerHeaders });
    assert.ok(!(await updatedViewerFeed.json()).events.some((event) => event.id === liveEvent.id),
      "manual close removes an event from the active feed immediately");
    const ownerFeed = await fetch(`${baseUrl}/api/events`, { headers: ownerHeaders });
    assert.ok((await ownerFeed.json()).events.some((event) => event.id === liveEvent.id),
      "manually ended events remain in the organizer's recent archive");

    const repeatedClose = await fetch(`${baseUrl}/api/events/${liveEvent.id}/end`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ expectedRevision: closedEvent.revision })
    });
    assert.equal(repeatedClose.status, 409);
  } finally {
    fs.writeFileSync(dataFile, originalDatabase);
  }
});

test("cancelled events leave the public feed, stay in the owner's seven-day profile archive, and can be removed", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const owner = await createVerifiedAccount(baseUrl, "cancelled-archive@futa.edu.ng", "cancelled_archive");
  const ownerHeaders = { Authorization: `Bearer ${owner.token}` };
  const guest = await createVerifiedAccount(baseUrl, "cancelled-viewer@futa.edu.ng", "cancelled_viewer");
  const event = createEvent({
    id: "event-cancelled-owner-archive",
    title: "Cancelled but retained privately",
    createdByUserId: owner.user.id,
    date: new Date(Date.now() + 86400000).toISOString(),
    endTime: new Date(Date.now() + 90000000).toISOString()
  });
  const endedEvent = createEvent({
    id: "event-ended-owner-removal",
    title: "Ended event can be removed directly",
    createdByUserId: owner.user.id,
    date: new Date(Date.now() - 3 * 86400000).toISOString(),
    endTime: new Date(Date.now() - 2 * 86400000).toISOString()
  });
  const database = JSON.parse(fs.readFileSync(dataFile, "utf8"));
  database.events.push(event, endedEvent);
  fs.writeFileSync(dataFile, JSON.stringify(database, null, 2));

  const cancellation = await fetch(`${baseUrl}/api/events/${event.id}`, { method: "DELETE", headers: ownerHeaders });
  assert.equal(cancellation.status, 200);
  assert.equal((await cancellation.json()).cancelled, true);

  const publicEvents = await fetch(`${baseUrl}/api/events`, { headers: { Authorization: `Bearer ${guest.token}` } });
  assert.ok(!(await publicEvents.json()).events.some((item) => item.id === event.id));
  const publicDetails = await fetch(`${baseUrl}/api/events/${event.id}`, { headers: { Authorization: `Bearer ${guest.token}` } });
  assert.equal(publicDetails.status, 200);
  assert.equal((await publicDetails.json()).event.status, "Cancelled");
  const ownerEvents = await fetch(`${baseUrl}/api/events`, { headers: ownerHeaders });
  const archivedEvent = (await ownerEvents.json()).events.find((item) => item.id === event.id);
  assert.equal(archivedEvent.status, "Cancelled");

  const removal = await fetch(`${baseUrl}/api/events/${event.id}`, { method: "DELETE", headers: ownerHeaders });
  assert.equal(removal.status, 200);
  assert.equal((await removal.json()).removed, true);
  const refreshedOwnerEvents = await fetch(`${baseUrl}/api/events`, { headers: ownerHeaders });
  const finalEvents = (await refreshedOwnerEvents.json()).events;
  assert.ok(!finalEvents.some((item) => item.id === event.id));
  assert.ok(finalEvents.some((item) => item.id === endedEvent.id));
  const removeEndedEvent = await fetch(`${baseUrl}/api/events/${endedEvent.id}`, { method: "DELETE", headers: ownerHeaders });
  assert.equal(removeEndedEvent.status, 200);
  const endedRemoval = await removeEndedEvent.json();
  assert.equal(endedRemoval.removed, true);
  assert.equal(endedRemoval.cancelled, undefined);
  const finalOwnerEvents = await fetch(`${baseUrl}/api/events`, { headers: ownerHeaders });
  assert.ok(!(await finalOwnerEvents.json()).events.some((item) => item.id === endedEvent.id));
});

test("event chat enforces its organizer recap window, reactions, pins, moderation, and name-free profiles", async () => {
  const originalDatabase = fs.readFileSync(dataFile, "utf8");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const owner = await createVerifiedAccount(baseUrl, "event-chat-owner@futa.edu.ng", "event_chat_owner");
    const attendee = await createVerifiedAccount(baseUrl, "event-chat-attendee@futa.edu.ng", "event_chat_attendee");
    const ownerHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${owner.token}` };
    const attendeeHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${attendee.token}` };
    for (const [headers, username, faculty, department, displayName] of [
      [ownerHeaders, "event_chat_owner", "SEET", "EEE", "HiddenOwnerName"],
      [attendeeHeaders, "event_chat_attendee", "SOC", "CSC", "HiddenAttendeeName"]
    ]) {
      const setup = await fetch(`${baseUrl}/api/profile/setup`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          username,
          displayName,
          faculty,
          department,
          level: "300",
          role: "explorer"
        })
      });
      assert.equal(setup.status, 200);
    }

    const startsAt = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    const endsAt = new Date(Date.now() + 5 * 60_000).toISOString();
    const event = createEvent({
      id: "event-chat-lifecycle",
      title: "Event Chat Lifecycle Test",
      createdByUserId: owner.user.id,
      date: startsAt,
      startTime: startsAt,
      endTime: endsAt
    });
    const database = JSON.parse(fs.readFileSync(dataFile, "utf8"));
    database.events.push(event);
    fs.writeFileSync(dataFile, JSON.stringify(database, null, 2));

    const initialChatResponse = await fetch(`${baseUrl}/api/events/${event.id}/chat`);
    assert.equal(initialChatResponse.status, 200);
    assert.equal((await initialChatResponse.json()).chatWindow.readOnly, false);
    const oversizedChatPage = await fetch(`${baseUrl}/api/events/${event.id}/chat?limit=41`);
    assert.equal(oversizedChatPage.status, 400);

    const attendeeMessageBody = {
      content: "Question from the Computer Science student.",
      clientMessageId: "attendee-message-request-1"
    };
    const attendeeMessageResponse = await fetch(`${baseUrl}/api/events/${event.id}/chat`, {
      method: "POST",
      headers: attendeeHeaders,
      body: JSON.stringify(attendeeMessageBody)
    });
    assert.equal(attendeeMessageResponse.status, 201);
    const attendeeMessage = await attendeeMessageResponse.json();
    assert.equal(attendeeMessage.message.id, attendeeMessage.messageId);
    assert.equal(attendeeMessage.message.clientMessageId, attendeeMessageBody.clientMessageId);
    assert.equal(attendeeMessage.message.author.isMine, true);
    const attendeeRetryResponse = await fetch(`${baseUrl}/api/events/${event.id}/chat`, {
      method: "POST",
      headers: attendeeHeaders,
      body: JSON.stringify(attendeeMessageBody)
    });
    assert.equal(attendeeRetryResponse.status, 200);
    assert.equal((await attendeeRetryResponse.json()).messageId, attendeeMessage.messageId);
    const conflictingMessageRetry = await fetch(`${baseUrl}/api/events/${event.id}/chat`, {
      method: "POST",
      headers: attendeeHeaders,
      body: JSON.stringify({ ...attendeeMessageBody, content: "Different content with the same retry id." })
    });
    assert.equal(conflictingMessageRetry.status, 409);

    const ownerMessageResponse = await fetch(`${baseUrl}/api/events/${event.id}/chat`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ content: "Organizer update for everyone." })
    });
    assert.equal(ownerMessageResponse.status, 201);
    const ownerMessage = await ownerMessageResponse.json();

    const messagePage = await fetch(`${baseUrl}/api/events/${event.id}/chat`, { headers: attendeeHeaders });
    const pageData = await messagePage.json();
    assert.equal(pageData.messages.length, 2);
    const firstChatPage = await (await fetch(`${baseUrl}/api/events/${event.id}/chat?limit=1`, { headers: attendeeHeaders })).json();
    assert.equal(firstChatPage.messages.length, 1);
    assert.equal(firstChatPage.hasMore, true);
    const olderChatPage = await (await fetch(
      `${baseUrl}/api/events/${event.id}/chat?limit=1&before=${encodeURIComponent(firstChatPage.nextCursor)}`,
      { headers: attendeeHeaders }
    )).json();
    assert.equal(olderChatPage.messages.length, 1);
    assert.equal(olderChatPage.hasMore, false);
    assert.notEqual(firstChatPage.messages[0].id, olderChatPage.messages[0].id);
    const attendeeMessageDto = pageData.messages.find((message) => message.id === attendeeMessage.messageId);
    assert.equal(attendeeMessageDto.author.faculty, "SOC");
    assert.equal(attendeeMessageDto.author.isOrganizer, false);
    assert.equal(attendeeMessageDto.author.isMine, true);
    assert.equal(Object.hasOwn(attendeeMessageDto.author, "username"), false);
    assert.equal(JSON.stringify(pageData).includes("HiddenAttendeeName"), false);
    assert.equal(JSON.stringify(pageData).includes("HiddenOwnerName"), false);
    const organizerMessageDto = pageData.messages.find((message) => message.id === ownerMessage.messageId);
    assert.equal(organizerMessageDto.author.isOrganizer, true);
    assert.equal(organizerMessageDto.author.faculty, "SEET");
    const eventFeed = await (await fetch(`${baseUrl}/api/events`, { headers: attendeeHeaders })).json();
    const eventFeedCard = eventFeed.events.find((item) => item.id === event.id);
    assert.equal(eventFeedCard.discussionSummary.messageCount, 2);
    assert.ok(eventFeedCard.discussionSummary.preview);

    const react = (emoji) => fetch(`${baseUrl}/api/events/${event.id}/chat/${attendeeMessage.messageId}/reactions`, {
      method: "POST",
      headers: attendeeHeaders,
      body: JSON.stringify({ emoji })
    });
    assert.deepEqual(await (await react("👍")).json(), {
      messageId: attendeeMessage.messageId,
      emoji: "👍",
      active: true
    });
    assert.equal((await react("👍")).status, 200);
    assert.deepEqual(await (await react("😂")).json(), {
      messageId: attendeeMessage.messageId,
      emoji: "😂",
      active: true
    });
    const reactionPage = await (await fetch(`${baseUrl}/api/events/${event.id}/chat`, { headers: attendeeHeaders })).json();
    const reactedMessage = reactionPage.messages.find((message) => message.id === attendeeMessage.messageId);
    assert.deepEqual(reactedMessage.reactions, [{ emoji: "😂", count: 1, selected: true }]);

    const unauthorizedPin = await fetch(`${baseUrl}/api/events/${event.id}/chat/${attendeeMessage.messageId}/pin`, {
      method: "PATCH",
      headers: attendeeHeaders,
      body: JSON.stringify({ pinned: true })
    });
    assert.equal(unauthorizedPin.status, 403);
    const pinResponse = await fetch(`${baseUrl}/api/events/${event.id}/chat/${attendeeMessage.messageId}/pin`, {
      method: "PATCH",
      headers: ownerHeaders,
      body: JSON.stringify({ pinned: true })
    });
    assert.equal(pinResponse.status, 200);
    const pinnedPage = await (await fetch(`${baseUrl}/api/events/${event.id}/chat`)).json();
    assert.equal(pinnedPage.pinnedMessage.id, attendeeMessage.messageId);
    assert.equal(pinnedPage.summary.isPinned, true);
    const pinnedFeed = await (await fetch(`${baseUrl}/api/events`, { headers: attendeeHeaders })).json();
    const pinnedSummary = pinnedFeed.events.find((item) => item.id === event.id).discussionSummary;
    assert.equal(pinnedSummary.isPinned, true);
    assert.equal(pinnedSummary.updatedAt, ownerMessage.message.createdAt);

    const databaseBeforeEnd = JSON.parse(fs.readFileSync(dataFile, "utf8"));
    const storedEvent = databaseBeforeEnd.events.find((item) => item.id === event.id);
    storedEvent.endTime = new Date(Date.now() - 60_000).toISOString();
    fs.writeFileSync(dataFile, JSON.stringify(databaseBeforeEnd, null, 2));
    const attendeeAfterEnd = await fetch(`${baseUrl}/api/events/${event.id}/chat`, {
      method: "POST",
      headers: attendeeHeaders,
      body: JSON.stringify({ content: "This attendee message should be rejected." })
    });
    assert.equal(attendeeAfterEnd.status, 409);
    assert.equal((await attendeeAfterEnd.json()).chatWindow.organizerOnly, true);
    const retryAfterEnd = await fetch(`${baseUrl}/api/events/${event.id}/chat`, {
      method: "POST",
      headers: attendeeHeaders,
      body: JSON.stringify(attendeeMessageBody)
    });
    assert.equal(retryAfterEnd.status, 200);
    assert.equal((await retryAfterEnd.json()).messageId, attendeeMessage.messageId);
    const deleteMessage = await fetch(`${baseUrl}/api/events/${event.id}/chat/${attendeeMessage.messageId}`, {
      method: "DELETE",
      headers: ownerHeaders
    });
    assert.equal(deleteMessage.status, 200);
    const afterDelete = await (await fetch(`${baseUrl}/api/events/${event.id}/chat`)).json();
    assert.equal(afterDelete.pinnedMessage, null);
    assert.equal(afterDelete.summary.messageCount, 1);
    assert.ok(afterDelete.messages.some((message) => message.id === ownerMessage.messageId));

    const organizerRecapMessage = await fetch(`${baseUrl}/api/events/${event.id}/chat`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ content: "Final organizer recap message." })
    });
    assert.equal(organizerRecapMessage.status, 201);

    const databaseAfterRecap = JSON.parse(fs.readFileSync(dataFile, "utf8"));
    databaseAfterRecap.events.find((item) => item.id === event.id).endTime = new Date(Date.now() - 31 * 60_000).toISOString();
    fs.writeFileSync(dataFile, JSON.stringify(databaseAfterRecap, null, 2));
    for (const headers of [attendeeHeaders, ownerHeaders]) {
      const readOnlyPost = await fetch(`${baseUrl}/api/events/${event.id}/chat`, {
        method: "POST",
        headers,
        body: JSON.stringify({ content: "Posting is closed now." })
      });
      assert.equal(readOnlyPost.status, 409);
      assert.equal((await readOnlyPost.json()).chatWindow.readOnly, true);
    }
    const retainedHistory = await fetch(`${baseUrl}/api/events/${event.id}/chat`);
    const retainedData = await retainedHistory.json();
    assert.equal(retainedData.messages.length, 2);
    assert.equal(retainedData.summary.messageCount, 2);
  } finally {
    fs.writeFileSync(dataFile, originalDatabase);
  }
});

test("account deletion removes events owned by that account", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const owner = await createVerifiedAccount(baseUrl, "delete-owner@futa.edu.ng", "delete_owner");
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${owner.token}` };
  const setup = await fetch(`${baseUrl}/api/profile/setup`, {
    method: "POST",
    headers,
    body: JSON.stringify({ username: "delete_owner", displayName: "Delete Owner", faculty: "SEET", department: "EEE", level: "300", role: "explorer" })
  });

  assert.equal(setup.status, 200);
  const start = new Date(Date.now() + 86400000);
  const createdResponse = await fetch(`${baseUrl}/api/events`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      title: "Owned event for account deletion",
      category: "academic",
      activity: "Cleanup should remove this event",
      date: start.toISOString(),
      startTime: start.toISOString(),
      endTime: new Date(start.getTime() + 3600000).toISOString(),
      venue: "Library",
      audience: ["all"],
      status: "Published"
    })
  });
  assert.equal(createdResponse.status, 201);
  const eventId = (await createdResponse.json()).event.id;
  const localDatabase = JSON.parse(fs.readFileSync(dataFile, "utf8"));
  localDatabase.pushDevices = [{ userId: owner.user.id, deviceKey: "delete-owner-device" }];
  localDatabase.notificationJobs = [
    { recipientUserId: owner.user.id, eventId: "another-event" },
    { recipientUserId: "another-user", eventId }
  ];
  localDatabase.engagementActions = [{ userId: owner.user.id, eventId: "another-event" }];
  localDatabase.eventChatMessages = [
    { eventId, messageId: "owned-event-chat-message", authorUserId: owner.user.id, content: "Owned event message" },
    { eventId: "another-event", messageId: "authored-chat-message", authorUserId: owner.user.id, content: "Message in another thread" }
  ];
  localDatabase.eventChatReactions = [
    { eventId, messageId: "owned-event-chat-message", userId: "another-user", emoji: "👍" },
    { eventId: "another-event", messageId: "authored-chat-message", userId: owner.user.id, emoji: "😂" }
  ];
  localDatabase.eventChatStates = [
    { eventId, pinnedMessageId: "owned-event-chat-message" },
    { eventId: "another-event", pinnedMessageId: "authored-chat-message" }
  ];
  fs.writeFileSync(dataFile, JSON.stringify(localDatabase));

  const deletion = await fetch(`${baseUrl}/api/auth/account`, {
    method: "DELETE",
    headers,
    body: JSON.stringify({ password: "CorrectPassword1", confirmation: "DELETE" })
  });
  assert.equal(deletion.status, 200);
  const eventsAfterDeletion = await fetch(`${baseUrl}/api/events`);
  assert.ok(!(await eventsAfterDeletion.json()).events.some((event) => event.id === eventId));
  const afterDeletion = JSON.parse(fs.readFileSync(dataFile, "utf8"));
  assert.deepEqual(afterDeletion.pushDevices, []);
  assert.deepEqual(afterDeletion.engagementActions, []);
  assert.deepEqual(afterDeletion.notificationJobs, []);
  assert.deepEqual(afterDeletion.eventChatMessages, []);
  assert.deepEqual(afterDeletion.eventChatReactions, []);
  assert.equal(afterDeletion.eventChatStates.length, 1);
  assert.equal(afterDeletion.eventChatStates[0].pinnedMessageId, "");
});

test("event reports are rate-limited by client IP when the caller is not authenticated", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const headers = { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.220" };
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const response = await fetch(`${baseUrl}/api/events/unknown-event/report`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason: "other" })
    });
    assert.equal(response.status, 401);
  }
  const limitedResponse = await fetch(`${baseUrl}/api/events/unknown-event/report`, {
    method: "POST",
    headers,
    body: JSON.stringify({ reason: "other" })
  });
  assert.equal(limitedResponse.status, 429);
  assert.match((await limitedResponse.json()).error, /Too many event reports/);
});

test("account security supports email/password changes and confirmed deletion", async () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const signup = await createVerifiedAccount(baseUrl, "security-test@futa.edu.ng", "security_test");
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${signup.token}` };

  const emailResponse = await fetch(`${baseUrl}/api/auth/change-email`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: "security-updated@futa.edu.ng", currentPassword: "CorrectPassword1" })
  });
  assert.equal(emailResponse.status, 202);
  const emailCode = deliveredEmails.at(-1)?.match(/code is (\d{6})/)?.[1];
  assert.ok(emailCode, "email change should send a six-digit verification code");
  const confirmEmail = await fetch(`${baseUrl}/api/auth/change-email/confirm`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: "security-updated@futa.edu.ng", code: emailCode })
  });
  assert.equal(confirmEmail.status, 200);
  const confirmedEmail = await confirmEmail.json();
  assert.equal(confirmedEmail.user.email, "security-updated@futa.edu.ng");

  const passwordResponse = await fetch(`${baseUrl}/api/auth/change-password`, {
    method: "POST",
    headers: { ...headers, Authorization: `Bearer ${confirmedEmail.token}` },
    body: JSON.stringify({ currentPassword: "CorrectPassword1", newPassword: "UpdatedPassword2" })
  });
  assert.equal(passwordResponse.status, 200);
  const passwordResult = await passwordResponse.json();
  assert.ok(passwordResult.token);

  const updatedHeaders = { ...headers, Authorization: `Bearer ${passwordResult.token}` };
  const invalidDelete = await fetch(`${baseUrl}/api/auth/account`, {
    method: "DELETE",
    headers: updatedHeaders,
    body: JSON.stringify({ password: "UpdatedPassword2", confirmation: "delete" })
  });
  assert.equal(invalidDelete.status, 400);

  const deleteResponse = await fetch(`${baseUrl}/api/auth/account`, {
    method: "DELETE",
    headers: updatedHeaders,
    body: JSON.stringify({ password: "UpdatedPassword2", confirmation: "DELETE" })
  });
  assert.equal(deleteResponse.status, 200);
});
