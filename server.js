const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const http = require("node:http");
const express = require("express");
require("express-async-errors");
const cors = require("cors");
const compression = require("compression");
const generateETag = require("etag");
const helmet = require("helmet");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const morgan = require("morgan");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { OAuth2Client } = require("google-auth-library");
const { GoogleAuth } = require("google-auth-library");
const { Server: SocketServer } = require("socket.io");
const { createAdapter: createSocketRedisAdapter } = require("@socket.io/redis-adapter");
const { createClient: createRedisClient } = require("redis");
const webPush = require("web-push");
const cloudinary = require("cloudinary").v2;

if (fs.existsSync(path.join(__dirname, ".env"))) process.loadEnvFile(path.join(__dirname, ".env"));

const EMAIL_SEND_TIMEOUT_MS = 15_000;
const EMAIL_DELIVERY_MAX_ATTEMPTS = 3;
const EMAIL_DELIVERY_INITIAL_BACKOFF_MS = 500;
const PORT = Number(process.env.PORT || 3001);
const ROOT = __dirname;
const CLIENT_DIST = path.join(ROOT, "client", "dist");
const DATA_DIR = path.join(ROOT, "data");
const DATA_FILE = process.env.FUTAPULSE_DATA_FILE || path.join(DATA_DIR, "futapulse.json");
const app = express();
const httpServer = http.createServer(app);
let databaseBackend = "local";
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";
const CANONICAL_FRONTEND_URL = "https://www.futapulse.com.ng";
const LEGACY_VERCEL_ORIGIN = "https://fut-apulse.vercel.app";
const DEFAULT_FRONTEND_URL = process.env.NODE_ENV === "production"
  ? CANONICAL_FRONTEND_URL
  : "http://localhost:5173";
const configuredFrontendUrl = String(process.env.FRONTEND_URL || DEFAULT_FRONTEND_URL).replace(/\/$/, "");
if (process.env.NODE_ENV === "production" && configuredFrontendUrl !== CANONICAL_FRONTEND_URL) {
  throw new Error(`FRONTEND_URL must be ${CANONICAL_FRONTEND_URL} in production.`);
}
const FRONTEND_URL = process.env.NODE_ENV === "production" ? CANONICAL_FRONTEND_URL : configuredFrontendUrl;
function normalizeConfiguredOrigin(value) {
  try {
    const parsedOrigin = new URL(String(value).trim());
    if (!["http:", "https:"].includes(parsedOrigin.protocol)) return "";
    const isLocalOrigin = ["localhost", "127.0.0.1"].includes(parsedOrigin.hostname);
    if (process.env.NODE_ENV === "production" && parsedOrigin.protocol !== "https:" && !isLocalOrigin) return "";
    return parsedOrigin.origin;
  } catch {
    return "";
  }
}

const configuredCorsOrigins = [process.env.CORS_ORIGIN, process.env.CORS_ORIGINS]
  .flatMap((value) => String(value || "").split(","));
const CORS_ORIGINS = [...new Set([
  FRONTEND_URL,
  "https://futapulse.com.ng",
  "https://www.futapulse.com.ng",
  ...configuredCorsOrigins,
  "http://localhost:5173",
  "http://127.0.0.1:5173"
].map(normalizeConfiguredOrigin).filter((origin) => Boolean(origin) && origin !== LEGACY_VERCEL_ORIGIN))];
// GIS popup code flow must exchange the code using the requesting app origin.
// Keep this default for non-browser flows, but select the allowlisted request
// origin for each popup exchange below.
const configuredGoogleRedirectUri = String(process.env.GOOGLE_REDIRECT_URI || FRONTEND_URL).replace(/\/$/, "");
if (process.env.NODE_ENV === "production" && configuredGoogleRedirectUri !== CANONICAL_FRONTEND_URL) {
  throw new Error(`GOOGLE_REDIRECT_URI must be ${CANONICAL_FRONTEND_URL} in production.`);
}
const GOOGLE_REDIRECT_URI = process.env.NODE_ENV === "production"
  ? CANONICAL_FRONTEND_URL
  : configuredGoogleRedirectUri;
const GOOGLE_ALLOWED_ORIGINS = new Set([
  FRONTEND_URL,
  GOOGLE_REDIRECT_URI,
  ...CORS_ORIGINS,
  ...(process.env.NODE_ENV === "production" ? [] : ["http://localhost:5173", "http://127.0.0.1:5173"])
].map(normalizeConfiguredOrigin).filter(Boolean));
const JWT_SECRET = process.env.JWT_SECRET || (process.env.NODE_ENV === "production" ? "" : "futapulse-dev-only-change-this-secret");
const REFRESH_COOKIE = "futapulse_refresh";
const REFRESH_TOKEN_MAX_AGE = 30 * 24 * 60 * 60 * 1000;
const FEEDBACK_EMAIL = "immanuelidowu1@gmail.com";
const FUTAPULSE_ADMIN_EMAIL = String(process.env.FUTAPULSE_ADMIN_EMAIL || FEEDBACK_EMAIL).trim().toLowerCase();
const EMAIL_CHALLENGE_TTL = 15 * 60 * 1000;
const EVENT_REPORT_REVIEW_THRESHOLD = 5;
const EVENT_CHAT_REACTIONS = ["👍", "👎", "😂", "😢"];
const EVENT_CHAT_RECAP_WINDOW_MS = 30 * 60_000;
const googleOAuthClient = new OAuth2Client(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI);

function getGooglePopupRedirectUri(request) {
  const requestedOrigin = String(request.get("origin") || request.body?.origin || "").trim();
  if (!requestedOrigin) return GOOGLE_REDIRECT_URI;
  try {
    const parsedOrigin = new URL(requestedOrigin);
    if (parsedOrigin.origin !== requestedOrigin || !GOOGLE_ALLOWED_ORIGINS.has(parsedOrigin.origin)) return "";
    return parsedOrigin.origin;
  } catch {
    return "";
  }
}

const ALLOWED_CATEGORIES = new Set(["academic", "tech", "social", "religious", "sports", "seminars"]);
const ALLOWED_EVENT_AUDIENCE = new Set(["all", "100", "200", "300", "400", "500"]);
const EVENT_EDITABLE_FIELDS = new Set([
  "title", "category", "activity", "date", "startTime", "endTime", "venue",
  "venueLandmark", "meetingUrl", "infoUrl", "audience", "audienceLabel", "status", "banner",
  "bannerImages", "clientRequestId", "expectedRevision", "allowSimilar",
  "requiresRegistration", "requiresCustomRegistration", "registrationFields"
]);
const NOTIFICATION_CATEGORIES = ["academic", "tech", "social", "religious", "sports", "seminars"];
const DEFAULT_NOTIFICATION_PREFERENCES = Object.freeze(Object.fromEntries(NOTIFICATION_CATEGORIES.map((category) => [category, true])));
const ALLOWED_WEB_PUSH_HOSTS = new Set([
  "fcm.googleapis.com",
  "updates.push.services.mozilla.com",
  "web.push.apple.com"
]);
const MICROSOFT_WEB_PUSH_HOST = "notify.windows.com";

function normalizeNotificationPreferences(value) {
  return Object.fromEntries(NOTIFICATION_CATEGORIES.map((category) => [
    category,
    typeof value?.[category] === "boolean" ? value[category] : true
  ]));
}

function parseCampusDateTime(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") {
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) ? parsed : null;
  }
  const candidate = value.trim();
  if (!candidate) return null;
  const localDateTime = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?)?$/.test(candidate);
  const parsed = new Date(localDateTime
    ? `${candidate.includes("T") ? candidate : `${candidate}T00:00:00`}+01:00`
    : candidate);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function notificationCategory(event) {
  const category = String(event?.category || "").trim().toLowerCase();
  return NOTIFICATION_CATEGORIES.includes(category) ? category : "";
}

function isNotificationProfileEligible(user, event) {
  const category = notificationCategory(event);
  return Boolean(category)
    && user?.emailVerified === true
    && user?.profile?.hasCompletedTour === true
    && user?.profile?.notificationPreferences?.[category] !== false;
}

function notificationEligibilityFilter(event) {
  const category = notificationCategory(event);
  if (!category) return null;
  return {
    emailVerified: true,
    "profile.hasCompletedTour": true,
    [`profile.notificationPreferences.${category}`]: { $ne: false }
  };
}
const USERNAME_PATTERN = /^(?=.*\p{L})[\p{L}\p{M}\p{N}_ .'-]{3,24}$/u;

function normalizeUsername(value) {
  return typeof value === "string"
    ? value.trim().normalize("NFC").toLowerCase().normalize("NFC")
    : "";
}

function isValidUsername(value) {
  return typeof value === "string" && USERNAME_PATTERN.test(value.trim());
}

function ensureDatabase() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  if (!fs.existsSync(DATA_FILE)) {
    fs.writeFileSync(DATA_FILE, JSON.stringify({ profiles: [], users: [], emailChallenges: [], eventReports: [], eventRegistrations: [], events: [] }, null, 2));
    return;
  }
  try {
    const raw = fs.readFileSync(DATA_FILE, "utf8");
    const data = JSON.parse(raw);
    let changed = false;
    if (!Array.isArray(data.events)) {
      data.events = [];
      changed = true;
    }
    if (!Array.isArray(data.profiles)) {
      data.profiles = [];
      changed = true;
    }
    if (!Array.isArray(data.users)) {
      data.users = [];
      changed = true;
    }
    if (!Array.isArray(data.emailChallenges)) {
      data.emailChallenges = [];
      changed = true;
    }
    if (!Array.isArray(data.eventReports)) {
      data.eventReports = [];
      changed = true;
    }
    if (!Array.isArray(data.eventRegistrations)) {
      data.eventRegistrations = [];
      changed = true;
    }
    if (changed) fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
  } catch {
    fs.writeFileSync(DATA_FILE, JSON.stringify({ profiles: [], users: [], emailChallenges: [], eventReports: [], eventRegistrations: [], events: [] }, null, 2));
  }
}

function assertLocalStorageAvailable() {
  if (databaseBackend === "mongodb" && mongoose.connection.readyState !== 1) {
    const error = new Error("MongoDB is temporarily unavailable; refusing to use stale local JSON data.");
    error.code = "MONGO_UNAVAILABLE";
    throw error;
  }
}

function readDatabase() {
  assertLocalStorageAvailable();
  ensureDatabase();
  return JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
}

function writeDatabase(database) {
  assertLocalStorageAvailable();
  ensureDatabase();
  const temporaryFile = `${DATA_FILE}.tmp`;
  fs.writeFileSync(temporaryFile, JSON.stringify(database, null, 2));
  fs.renameSync(temporaryFile, DATA_FILE);
}

function validateProfile(profile) {
  const requiredFields = ["name", "faculty", "department", "level", "role"];
  return requiredFields.every((field) => typeof profile[field] === "string" && profile[field].trim());
}

function isValidNewPassword(password) {
  return typeof password === "string"
    && password.length > 6
    && password.length <= 128
    && /[A-Z]/.test(password)
    && /\d/.test(password);
}

function validateEvent(event) {
  const textLimits = {
    title: 120,
    category: 40,
    activity: 3000,
    venue: 120,
    venueLandmark: 240,
    audienceLabel: 48
  };
  for (const [field, maximum] of Object.entries(textLimits)) {
    if (event[field] !== undefined && (typeof event[field] !== "string" || event[field].length > maximum)) {
      return `${field} must be a string no longer than ${maximum} characters.`;
    }
  }
  if (event.category && !ALLOWED_CATEGORIES.has(event.category)) return "Choose a supported event category.";
  if (event.status !== "Draft" && !["Published", "Live"].includes(event.status)) return "Choose Draft or a publishable event status.";
  for (const field of ["date", "startTime", "endTime"]) {
    if (event[field] !== undefined && event[field] !== ""
      && (typeof event[field] !== "string" || !parseCampusDateTime(event[field]))) {
      return `The event ${field === "endTime" ? "end" : "start"} time is invalid.`;
    }
  }
  if (event.audience !== undefined) {
    if (!Array.isArray(event.audience) || event.audience.length > ALLOWED_EVENT_AUDIENCE.size
      || event.audience.some((level) => typeof level !== "string"
        || !ALLOWED_EVENT_AUDIENCE.has(level.trim().toLowerCase().replace(/^(\d+)l$/, "$1")))
      || new Set(event.audience.map((level) => String(level).trim().toLowerCase().replace(/^(\d+)l$/, "$1"))).size !== event.audience.length) {
      return "Choose one or more valid audience levels.";
    }
  }
  for (const field of ["meetingUrl", "infoUrl"]) {
    const value = event[field] === undefined ? "" : event[field];
    if (typeof value !== "string" || value.length > 2048) return `${field} must be a URL no longer than 2048 characters.`;
    if (!value.trim()) continue;
    try {
      const parsed = new URL(value.trim());
      if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
        return `${field} must be a safe HTTP or HTTPS URL.`;
      }
    } catch {
      return `${field} must be a valid HTTP or HTTPS URL.`;
    }
  }
  const banners = event.bannerImages === undefined ? [] : event.bannerImages;
  if (!Array.isArray(banners) || banners.length > 5
    || banners.some((image) => typeof image !== "string" || image.length > 2048
      || image && !image.startsWith("/") && !/^https:\/\//i.test(image))) {
    return "An event may contain at most five valid banner images.";
  }
  if (event.banner !== undefined && (typeof event.banner !== "string" || event.banner.length > 2048
    || event.banner && !event.banner.startsWith("/") && !/^https:\/\//i.test(event.banner))) {
    return "The event banner is invalid.";
  }
  if (event.clientRequestId !== undefined
    && (typeof event.clientRequestId !== "string" || !/^[a-zA-Z0-9_-]{12,128}$/.test(event.clientRequestId))) {
    return "The event submission identifier is invalid.";
  }
  if (event.status === "Draft") return null;
  const requiredFields = ["title", "category", "activity", "date", "startTime", "venue"];
  if (!requiredFields.every((field) => typeof event[field] === "string" && event[field].trim())) {
    return "Published events require a title, category, activity, start date, start time, and venue.";
  }
  if (!Array.isArray(event.audience) || event.audience.length === 0) return "Choose at least one target audience level.";
  const start = parseCampusDateTime(event.startTime || event.date)?.getTime() ?? NaN;
  if (!Number.isFinite(start)) return "Published events require a valid start date and time.";
  if (event.endTime) {
    const end = parseCampusDateTime(event.endTime)?.getTime() ?? NaN;
    if (!Number.isFinite(end)) return "The event end time is invalid.";
    if (end <= start) return "The event end time must be later than the start time.";
  } else if ((eventScheduledEndDate(event)?.getTime() ?? NaN) <= start) {
    return "An event without an end time must start before 11:59 PM WAT.";
  }
  return null;
}

function registrationIsRequired(event) {
  return typeof event?.requiresRegistration === "boolean"
    ? event.requiresRegistration
    : event?.requiresCustomRegistration === true;
}

function registrationAnswerType(field) {
  if (field?.answerType !== undefined) return field.answerType;
  return field?.type === "select" ? "options" : field?.type;
}

function normalizeStoredRegistrationConfiguration(event) {
  const requiresRegistration = registrationIsRequired(event);
  const registrationFields = (Array.isArray(event?.registrationFields) ? event.registrationFields : [])
    .map((field) => {
      const question = field.question ?? field.label ?? "";
      const answerType = registrationAnswerType(field);
      return {
        ...field,
        question,
        answerType,
        label: question,
        type: answerType === "options" ? "select" : answerType,
        options: Array.isArray(field.options) ? field.options : [],
        required: field.required !== false
      };
    });
  return {
    requiresRegistration,
    requiresCustomRegistration: requiresRegistration,
    registrationFields
  };
}

function validateRegistrationConfiguration(event) {
  const requiresRegistration = event.requiresRegistration === undefined
    ? event.requiresCustomRegistration === undefined ? false : event.requiresCustomRegistration
    : event.requiresRegistration;
  const fields = event.registrationFields === undefined ? [] : event.registrationFields;
  if (typeof requiresRegistration !== "boolean") {
    return { error: "requiresRegistration must be true or false." };
  }
  if (event.requiresCustomRegistration !== undefined && typeof event.requiresCustomRegistration !== "boolean") {
    return { error: "requiresCustomRegistration must be true or false." };
  }
  if (!Array.isArray(fields) || fields.length > 30) {
    return { error: "registrationFields must contain no more than 30 fields." };
  }
  const ids = new Set();
  const normalizedFields = [];
  for (const field of fields) {
    if (!field || typeof field !== "object" || Array.isArray(field)) {
      return { error: "Each registration field must be an object." };
    }
    const id = typeof field.id === "string" ? field.id.trim() : "";
    const rawQuestion = field.question === undefined ? field.label : field.question;
    const question = typeof rawQuestion === "string" ? rawQuestion.trim() : "";
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id) || ids.has(id)) {
      return { error: "Each registration field must have a unique valid id." };
    }
    if (!question || question.length > 120) {
      return { error: "Each registration field needs a question no longer than 120 characters." };
    }
    const answerType = registrationAnswerType(field);
    if (!["text", "options", "number"].includes(answerType)) {
      return { error: "Registration answerType must be text, number, or options." };
    }
    if (field.required !== undefined && typeof field.required !== "boolean") {
      return { error: `The required setting for "${question}" must be true or false.` };
    }
    const options = field.options === undefined ? [] : field.options;
    if (!Array.isArray(options) || options.length > 30
      || options.some((option) => typeof option !== "string" || !option.trim() || option.trim().length > 120)) {
      return { error: `Options for "${question}" must be non-empty strings no longer than 120 characters.` };
    }
    const normalizedOptions = options.map((option) => option.trim());
    if (new Set(normalizedOptions.map((option) => option.toLowerCase())).size !== normalizedOptions.length) {
      return { error: `Options for "${question}" must be unique.` };
    }
    if (answerType === "options" && normalizedOptions.length < 2) {
      return { error: `Options question "${question}" must have at least two options.` };
    }
    if (answerType !== "options" && normalizedOptions.length) {
      return { error: `Only options questions may define options ("${question}").` };
    }
    ids.add(id);
    normalizedFields.push({
      id,
      question,
      answerType,
      label: question,
      type: answerType === "options" ? "select" : answerType,
      options: normalizedOptions,
      required: field.required !== false
    });
  }
  if (requiresRegistration && !normalizedFields.length) {
    return { error: "Add at least one registration field or turn off custom registration." };
  }
  return {
    value: {
      requiresRegistration,
      requiresCustomRegistration: requiresRegistration,
      registrationFields: normalizedFields
    }
  };
}

function validateRegistrationAnswers(fields, submittedAnswers) {
  const answersById = new Map();
  if (Array.isArray(submittedAnswers)) {
    for (const item of submittedAnswers) {
      if (!item || typeof item !== "object" || Array.isArray(item)
        || typeof item.fieldId !== "string" || answersById.has(item.fieldId)) {
        return { error: "Answers must contain one entry per registration field." };
      }
      answersById.set(item.fieldId, item.answer);
    }
  } else if (submittedAnswers && typeof submittedAnswers === "object") {
    for (const [fieldId, answer] of Object.entries(submittedAnswers)) answersById.set(fieldId, answer);
  } else {
    return { error: "Provide answers for the event's registration fields." };
  }
  const knownFields = new Map(fields.map((field) => [field.id, field]));
  if ([...answersById.keys()].some((fieldId) => !knownFields.has(fieldId))) {
    return { error: "Answers include a field that is not part of this event's registration form." };
  }
  const answers = [];
  for (const field of fields) {
    const submitted = answersById.get(field.id);
    const question = field.question || field.label;
    const answerType = registrationAnswerType(field);
    const isEmpty = submitted === undefined || submitted === null
      || typeof submitted === "string" && !submitted.trim();
    if (isEmpty) {
      if (field.required) return { error: `Please answer "${question}".` };
      continue;
    }
    let answer;
    if (answerType === "text") {
      if (typeof submitted !== "string" || submitted.trim().length > 2000) {
        return { error: `"${question}" must be text no longer than 2000 characters.` };
      }
      answer = submitted.trim();
      if (!answer && field.required) return { error: `Please answer "${question}".` };
      if (!answer) continue;
    } else if (answerType === "number") {
      answer = typeof submitted === "number" ? submitted
        : typeof submitted === "string" && submitted.trim() ? Number(submitted) : NaN;
      if (!Number.isFinite(answer)) return { error: `"${question}" must be a valid number.` };
    } else {
      if (typeof submitted !== "string" || !field.options.includes(submitted.trim())) {
        return { error: `Choose a valid option for "${question}".` };
      }
      answer = submitted.trim();
    }
    answers.push({ fieldId: field.id, label: question, answer });
  }
  return { value: answers };
}

function getUnsupportedEventFields(payload) {
  return Object.keys(payload || {}).filter((field) => !EVENT_EDITABLE_FIELDS.has(field));
}

function stripInlineImageData(value) {
  if (typeof value === "string") return value.startsWith("data:image/") ? "" : value;
  if (Array.isArray(value)) return value.map(stripInlineImageData);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, stripInlineImageData(item)]));
  }
  return value;
}

function sendConditionallyCachedJson(request, response, payload, cacheControl) {
  const serialized = JSON.stringify(payload);
  const etag = generateETag(serialized);
  response.set("Cache-Control", cacheControl);
  response.vary("Authorization");
  response.set("ETag", etag);
  const requestTags = String(request.get("if-none-match") || "").split(",").map((tag) => tag.trim());
  const matches = requestTags.some((tag) => tag === "*" || tag === etag
    || tag.replace(/^W\//, "") === etag.replace(/^W\//, ""));
  if (matches) {
    response.status(304).end();
    return true;
  }
  return false;
}

function isValidEventRevision(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function getCurrentOrganizerMetadata(user) {
  const profile = user.profile || {};
  const faculty = String(profile.faculty || "SEET").toUpperCase();
  const logoFaculty = faculty === "SIMME" || faculty === "SESE" ? "SEET" : faculty;
  return {
    organizerName: profile.name || user.username || "Campus Organizer",
    organizerUsername: user.username,
    organizerFaculty: profile.faculty || "",
    organizerPicture: typeof profile.picture === "string" && !profile.picture.startsWith("data:image/")
      ? profile.picture
      : `/Faculty%20Logo/${encodeURIComponent(logoFaculty)}.png`
  };
}

async function decorateEventsWithCurrentOrganizers(events, database) {
  const creatorIds = [...new Set(events.map((event) => event.createdByUserId).filter(Boolean).map(String))];
  if (creatorIds.length === 0) return events;

  let users;
  if (isMongoConnected()) {
    const validIds = creatorIds.filter((id) => mongoose.isValidObjectId(id));
    users = validIds.length
      ? await User.find({ _id: { $in: validIds } }).select("username profile").lean().exec()
      : [];
  } else {
    users = (database.users || []).filter((user) => creatorIds.includes(String(user.id)));
  }

  const usersById = new Map(users.map((user) => [String(user._id || user.id), user]));
  return events.map((event) => {
    const owner = usersById.get(String(event.createdByUserId));
    return owner ? { ...event, ...getCurrentOrganizerMetadata(owner) } : event;
  });
}

function normalizeMatchText(value) {
  return String(value || "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function diceTokenSimilarity(firstValue, secondValue) {
  const first = normalizeMatchText(firstValue).split(" ").filter(Boolean);
  const second = normalizeMatchText(secondValue).split(" ").filter(Boolean);
  if (!first.length || !second.length) return 0;
  const firstCounts = new Map();
  const secondCounts = new Map();
  first.forEach((token) => firstCounts.set(token, (firstCounts.get(token) || 0) + 1));
  second.forEach((token) => secondCounts.set(token, (secondCounts.get(token) || 0) + 1));
  let overlap = 0;
  firstCounts.forEach((count, token) => {
    overlap += Math.min(count, secondCounts.get(token) || 0);
  });
  return (2 * overlap) / (first.length + second.length);
}

function eventSimilarityScore(first, second) {
  const titleScore = diceTokenSimilarity(first.title, second.title);
  const firstVenue = normalizeMatchText(first.venue);
  const secondVenue = normalizeMatchText(second.venue);
  const venueScore = firstVenue && firstVenue === secondVenue ? 1 : diceTokenSimilarity(first.venue, second.venue);
  const firstStart = new Date(first.date || first.startTime).getTime();
  const secondStart = new Date(second.date || second.startTime).getTime();
  const firstEnd = eventScheduledEndDate(first)?.getTime() ?? NaN;
  const secondEnd = eventScheduledEndDate(second)?.getTime() ?? NaN;
  let startScore = 0;
  let endScore = 0;
  if (Number.isFinite(firstStart) && Number.isFinite(secondStart)) {
    const minutesApart = Math.abs(firstStart - secondStart) / 60_000;
    if (minutesApart === 0) startScore = 1;
    else if (minutesApart <= 30) startScore = 0.9;
    else if (minutesApart < 24 * 60) startScore = (24 * 60 - minutesApart) / (24 * 60 - 30);
  }
  if (Number.isFinite(firstEnd) && Number.isFinite(secondEnd)) {
    const minutesApart = Math.abs(firstEnd - secondEnd) / 60_000;
    if (minutesApart === 0) endScore = 1;
    else if (minutesApart <= 30) endScore = 0.9;
    else if (minutesApart < 24 * 60) endScore = (24 * 60 - minutesApart) / (24 * 60 - 30);
  }
  const categoryScore = normalizeMatchText(first.category) === normalizeMatchText(second.category) ? 1 : 0;
  const activityScore = diceTokenSimilarity(first.activity, second.activity);
  const isExactDuplicate = normalizeMatchText(first.title) === normalizeMatchText(second.title)
    && normalizeMatchText(first.category) === normalizeMatchText(second.category)
    && normalizeMatchText(first.venue) === normalizeMatchText(second.venue)
    && firstStart === secondStart
    && firstEnd === secondEnd
    && normalizeMatchText(first.activity) === normalizeMatchText(second.activity);
  const similarity = Math.round((titleScore * 35) + (venueScore * 20) + (startScore * 15) + (endScore * 15) + (categoryScore * 10) + (activityScore * 5));
  return isExactDuplicate ? 100 : Math.min(99, similarity);
}

function isWithinEventDisplayWindow(event, now = Date.now()) {
  const startTime = eventStartDate(event)?.getTime() ?? NaN;
  const endTime = eventEndDate(event)?.getTime() ?? NaN;
  if (event.manuallyEndedAt || !event.endTime) {
    return Number.isFinite(startTime)
      && Number.isFinite(endTime)
      && endTime > now;
  }
  return Number.isFinite(startTime)
    && Number.isFinite(endTime)
    && endTime > startTime
    && endTime + (30 * 60 * 1000) > now;
}

function isPublicRecapVisible(event, now = Date.now()) {
  const eventEnd = eventEndDate(event)?.getTime() ?? NaN;
  const publishedAt = new Date(event?.recapPublishedAt || "").getTime();
  return ["Published", "Live"].includes(event?.status)
    && Number.isFinite(eventEnd)
    && eventEnd <= now
    && Array.isArray(event?.recapPhotos)
    && event.recapPhotos.length > 0
    && Number.isFinite(publishedAt)
    && publishedAt <= now
    && now - publishedAt <= 30 * 60_000;
}

function toPublicEvent(event, viewerId = "") {
  const {
    attendeeUserIds = [],
    hypedUserIds = [],
    reminderUserIds = [],
    viewCount,
    recapPromptDismissed,
    clientRequestId,
    clientRequestFingerprint,
    ...publicEvent
  } = event;
  const effectiveEndTime = eventEndDate(event);
  if (effectiveEndTime) publicEvent.effectiveEndTime = effectiveEndTime.toISOString();
  const endAt = eventEndDate(event);
  publicEvent.isEnded = Boolean(endAt && endAt.getTime() <= Date.now());
  if (viewerId && String(event.createdByUserId || "") === String(viewerId)) {
    if (Number.isFinite(Number(viewCount))) publicEvent.viewCount = Number(viewCount);
    if (typeof recapPromptDismissed === "boolean") publicEvent.recapPromptDismissed = recapPromptDismissed;
  }
  if (viewerId) {
    publicEvent.isGoing = Array.isArray(attendeeUserIds) && attendeeUserIds.includes(String(viewerId));
    publicEvent.isHyped = Array.isArray(hypedUserIds) && hypedUserIds.includes(String(viewerId));
    publicEvent.isReminded = Array.isArray(reminderUserIds) && reminderUserIds.includes(String(viewerId));
  }
  return stripInlineImageData(publicEvent);
}

function toPublicFeedEvent(event, viewerId = "") {
  const { registrationFields, registrationCount, ...feedEvent } = toPublicEvent(event, viewerId);
  return feedEvent;
}

const FEED_EVENT_SELECT = [
  "eventId", "revision", "ownerUserId", "status", "category", "startsAt", "endsAt",
  "manuallyEndedAt", "requiresRegistration", "requiresCustomRegistration", "createdAt", "updatedAt",
  "record.id", "record.title", "record.category", "record.activity", "record.date", "record.startTime",
  "record.endTime", "record.effectiveEndTime", "record.status", "record.createdByUserId",
  "record.organizerName", "record.organizerPicture", "record.organizerFaculty", "record.faculty",
  "record.venue", "record.venueLandmark", "record.meetingUrl", "record.infoUrl", "record.banner",
  "record.bannerImages", "record.audience", "record.audienceLabel", "record.turnoutCount",
  "record.rsvpCount", "record.flameCount", "record.reminderCount", "record.turnoutBreakdown",
  "record.recapPhotos", "record.recapPublishedAt", "record.cancelledAt", "record.cancellationExpiresAt",
  "record.manuallyEndedAt", "record.updatedAt", "record.createdAt", "record.revision"
].join(" ");

function getEventDuplicateMatches(database, candidate, excludedEventId = "") {
  return database.events
    .filter((event) => ["Published", "Live"].includes(event.status) && String(event.id) !== String(excludedEventId))
    .map((event) => ({ event, score: eventSimilarityScore(candidate, event) }))
    .filter(({ score }) => score >= 60)
    .sort((first, second) => second.score - first.score)
    .slice(0, 5);
}

const userSchema = new mongoose.Schema({
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  emailVerified: { type: Boolean, default: false },
  username: { type: String, required: true, unique: true, lowercase: true, trim: true },
  passwordHash: { type: String, default: "" },
  profile: { type: mongoose.Schema.Types.Mixed, default: {} },
  postingBanUntil: { type: Date, default: null },
  googleSubject: { type: String, default: "" },
  usernameChanges: { type: Number, default: 0 },
  facultyChanges: { type: Number, default: 0 },
  passwordResetTokenHash: { type: String, default: "" },
  passwordResetExpires: { type: Date, default: null },
  sessionVersion: { type: Number, default: 0 }
}, { timestamps: true });
const User = mongoose.models.FutapulseUser || mongoose.model("FutapulseUser", userSchema);
const emailChallengeSchema = new mongoose.Schema({
  email: { type: String, required: true, lowercase: true, trim: true },
  purpose: { type: String, required: true },
  codeHash: { type: String, required: true },
  expiresAt: { type: Date, required: true },
  attempts: { type: Number, default: 0 },
  payload: { type: mongoose.Schema.Types.Mixed, default: {} }
}, { timestamps: true });
emailChallengeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
emailChallengeSchema.index({ email: 1, purpose: 1 }, { unique: true });
const EmailChallenge = mongoose.models.FutapulseEmailChallenge || mongoose.model("FutapulseEmailChallenge", emailChallengeSchema);
const eventRecordSchema = new mongoose.Schema({
  eventId: { type: String, required: true, unique: true },
  revision: { type: Number, default: 1 },
  ownerUserId: { type: String, required: true, index: true },
  status: { type: String, required: true, index: true },
  category: { type: String, required: true, index: true },
  startsAt: { type: Date, default: null, index: true },
  endsAt: { type: Date, default: null, index: true },
  manuallyEndedAt: { type: Date, default: null },
  lastAnnouncementAt: { type: Date, default: null },
  requiresRegistration: { type: Boolean, default: false },
  requiresCustomRegistration: { type: Boolean, default: false },
  registrationFields: {
    type: [{
      _id: false,
      id: { type: String, required: true },
      question: { type: String },
      answerType: { type: String, enum: ["text", "number", "options"] },
      label: { type: String },
      type: { type: String, enum: ["text", "select", "number"] },
      options: { type: [String], default: [] },
      required: { type: Boolean, default: true }
    }],
    default: []
  },
  record: { type: mongoose.Schema.Types.Mixed, required: true }
}, { timestamps: true, minimize: false });
eventRecordSchema.index({ status: 1, endsAt: 1 });
eventRecordSchema.index({ category: 1, status: 1, startsAt: 1 });
eventRecordSchema.index({ createdAt: -1, eventId: -1 });
const EventRecord = mongoose.models.FutapulseEvent || mongoose.model("FutapulseEvent", eventRecordSchema, "events");
const eventRegistrationSchema = new mongoose.Schema({
  eventId: { type: mongoose.Schema.Types.ObjectId, ref: "FutapulseEvent", required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "FutapulseUser", required: true },
  answers: {
    type: [{
      _id: false,
      fieldId: { type: String, required: true },
      label: { type: String, required: true },
      answer: { type: mongoose.Schema.Types.Mixed, required: true }
    }],
    default: []
  },
  createdAt: { type: Date, default: Date.now }
}, { versionKey: false });
eventRegistrationSchema.index({ eventId: 1, userId: 1 }, { unique: true });
const EventRegistration = mongoose.models.FutapulseEventRegistration
  || mongoose.model("FutapulseEventRegistration", eventRegistrationSchema, "event_registrations");

const engagementActionSchema = new mongoose.Schema({
  eventId: { type: String, required: true },
  userId: { type: String, required: true },
  type: { type: String, enum: ["rsvp", "flame", "reminder"], required: true },
  faculty: { type: String, default: "" },
  department: { type: String, default: "" },
  customReminderAt: { type: Date, default: null }
}, { timestamps: true });
engagementActionSchema.index({ eventId: 1, userId: 1, type: 1 }, { unique: true });
engagementActionSchema.index({ userId: 1, type: 1, updatedAt: -1 });
engagementActionSchema.index({ eventId: 1, type: 1, updatedAt: 1 });
const EngagementAction = mongoose.models.FutapulseEngagementAction
  || mongoose.model("FutapulseEngagementAction", engagementActionSchema, "engagement_actions");
const eventViewSchema = new mongoose.Schema({
  eventId: { type: String, required: true },
  userId: { type: String, required: true }
}, { timestamps: true });
eventViewSchema.index({ eventId: 1, userId: 1 }, { unique: true });
eventViewSchema.index({ eventId: 1, createdAt: -1 });
const EventView = mongoose.models.FutapulseEventView
  || mongoose.model("FutapulseEventView", eventViewSchema, "event_views");
const eventChatMessageSchema = new mongoose.Schema({
  messageId: { type: String, required: true, unique: true },
  eventId: { type: String, required: true },
  authorUserId: { type: String, required: true },
  clientMessageId: { type: String },
  content: { type: String, required: true, maxlength: 1000 },
  createdAt: { type: Date, default: Date.now },
  deletedAt: { type: Date, default: null }
}, { versionKey: false });
eventChatMessageSchema.index({ eventId: 1, createdAt: -1, messageId: -1 });
eventChatMessageSchema.index({ eventId: 1, deletedAt: 1, createdAt: -1 });
eventChatMessageSchema.index(
  { eventId: 1, authorUserId: 1, clientMessageId: 1 },
  { unique: true, partialFilterExpression: { clientMessageId: { $type: "string" } } }
);
const EventChatMessage = mongoose.models.FutapulseEventChatMessage
  || mongoose.model("FutapulseEventChatMessage", eventChatMessageSchema, "event_chat_messages");
const eventChatReactionSchema = new mongoose.Schema({
  eventId: { type: String, required: true },
  messageId: { type: String, required: true },
  userId: { type: String, required: true },
  emoji: { type: String, enum: ["👍", "👎", "😂", "😢"], required: true }
}, { timestamps: true, versionKey: false });
eventChatReactionSchema.index({ messageId: 1, userId: 1 }, { unique: true });
eventChatReactionSchema.index({ eventId: 1, messageId: 1, emoji: 1 });
const EventChatReaction = mongoose.models.FutapulseEventChatReaction
  || mongoose.model("FutapulseEventChatReaction", eventChatReactionSchema, "event_chat_reactions");
const eventChatStateSchema = new mongoose.Schema({
  eventId: { type: String, required: true, unique: true },
  pinnedMessageId: { type: String, default: "" }
}, { timestamps: true, versionKey: false });
const EventChatState = mongoose.models.FutapulseEventChatState
  || mongoose.model("FutapulseEventChatState", eventChatStateSchema, "event_chat_states");
const recapPromptDismissalSchema = new mongoose.Schema({
  eventId: { type: String, required: true },
  userId: { type: String, required: true },
  dismissedAt: { type: Date, required: true }
}, { timestamps: true });
recapPromptDismissalSchema.index({ eventId: 1, userId: 1 }, { unique: true });
const RecapPromptDismissal = mongoose.models.FutapulseRecapPromptDismissal
  || mongoose.model("FutapulseRecapPromptDismissal", recapPromptDismissalSchema, "recap_prompt_dismissals");
const pushDeviceSchema = new mongoose.Schema({
  userId: { type: String, required: true, index: true },
  deviceKey: { type: String, required: true, unique: true },
  platform: { type: String, enum: ["web", "fcm"], required: true },
  endpoint: { type: String, default: "" },
  token: { type: String, default: "" },
  subscription: { type: mongoose.Schema.Types.Mixed, default: null },
  enabled: { type: Boolean, default: true, index: true }
}, { timestamps: true, minimize: false });
pushDeviceSchema.index({ userId: 1, enabled: 1 });
const PushDevice = mongoose.models.FutapulsePushDevice
  || mongoose.model("FutapulsePushDevice", pushDeviceSchema, "push_devices");
const notificationJobSchema = new mongoose.Schema({
  idempotencyKey: { type: String, required: true, unique: true },
  recipientUserId: { type: String, required: true, index: true },
  eventId: { type: String, default: "" },
  kind: { type: String, required: true, index: true },
  payload: { type: mongoose.Schema.Types.Mixed, required: true },
  dueAt: { type: Date, required: true, index: true },
  expiresAt: { type: Date, required: true },
  status: { type: String, enum: ["pending", "processing", "sent", "failed", "cancelled", "undeliverable"], default: "pending", index: true },
  attempts: { type: Number, default: 0 },
  deliveredDeviceKeys: { type: [String], default: [] },
  socketDelivered: { type: Boolean, default: false },
  deactivatedDeviceCount: { type: Number, default: 0 },
  leaseToken: { type: String, default: "" },
  nextAttemptAt: { type: Date, default: Date.now, index: true },
  leaseUntil: { type: Date, default: null, index: true },
  processingStartedAt: { type: Date, default: null },
  deliveryLatencyMs: { type: Number, default: null },
  completedAt: { type: Date, default: null },
  sentAt: { type: Date, default: null },
  lastError: { type: String, default: "" }
}, { timestamps: true, minimize: false });
notificationJobSchema.index({ status: 1, nextAttemptAt: 1, dueAt: 1 });
notificationJobSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
const NotificationJob = mongoose.models.FutapulseNotificationJob
  || mongoose.model("FutapulseNotificationJob", notificationJobSchema, "notification_jobs");
const notificationOutboxSchema = new mongoose.Schema({
  outboxKey: { type: String, required: true, unique: true },
  eventId: { type: String, required: true, index: true },
  type: { type: String, required: true, index: true },
  payload: { type: mongoose.Schema.Types.Mixed, required: true },
  status: { type: String, enum: ["pending", "processing", "completed", "failed"], default: "pending", index: true },
  attempts: { type: Number, default: 0 },
  nextAttemptAt: { type: Date, default: Date.now, index: true },
  leaseUntil: { type: Date, default: null, index: true },
  leaseToken: { type: String, default: "" },
  lastError: { type: String, default: "" }
}, { timestamps: true, minimize: false });
notificationOutboxSchema.index({ status: 1, nextAttemptAt: 1, createdAt: 1 });
const NotificationOutbox = mongoose.models.FutapulseNotificationOutbox
  || mongoose.model("FutapulseNotificationOutbox", notificationOutboxSchema, "notification_outbox");
const notificationDeadLetterSchema = new mongoose.Schema({
  sourceJobId: { type: mongoose.Schema.Types.ObjectId, required: true, unique: true },
  idempotencyKey: { type: String, required: true, index: true },
  recipientUserId: { type: String, required: true, index: true },
  payload: { type: mongoose.Schema.Types.Mixed, required: true },
  attempts: { type: Number, required: true },
  lastError: { type: String, default: "" },
  failedAt: { type: Date, required: true },
  replayedAt: { type: Date, default: null },
  replayCount: { type: Number, default: 0 }
}, { timestamps: true, minimize: false });
const NotificationDeadLetter = mongoose.models.FutapulseNotificationDeadLetter
  || mongoose.model("FutapulseNotificationDeadLetter", notificationDeadLetterSchema, "notification_dead_letters");
let realtimeServer = null;
let notificationWorkerTimer = null;
let notificationWorkerInFlight = false;
let lastNotificationCleanupAt = 0;
let firebaseAccessTokenCache = null;
let activeFcmSendCount = 0;
const fcmSendWaiters = [];
const NOTIFICATION_WORKER_CONCURRENCY = 5;
const FCM_MAX_CONCURRENT_SENDS = 5;
let socketRedisClients = [];

function notificationEventLink(event) {
  const link = new URL(FRONTEND_URL);
  link.searchParams.set("event", String(event.id));
  link.searchParams.set("category", String(event.category || "all"));
  link.searchParams.set("notification", "1");
  link.hash = "home";
  return link.toString();
}

function isAllowedWebPushEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    const hostname = url.hostname.toLowerCase();
    return url.protocol === "https:"
      && !url.username
      && !url.password
      && (!url.port || url.port === "443")
      && (ALLOWED_WEB_PUSH_HOSTS.has(hostname)
        || hostname === MICROSOFT_WEB_PUSH_HOST
        || hostname.endsWith(`.${MICROSOFT_WEB_PUSH_HOST}`));
  } catch {
    return false;
  }
}

async function saveNotificationJob({
  idempotencyKey,
  recipientUserId,
  event,
  kind,
  title,
  message,
  dueAt = new Date(),
  universal = false,
  reactivateCancelled = false
}) {
  if (!recipientUserId || !event?.id || !idempotencyKey) return null;
  const now = new Date();
  const due = new Date(dueAt);
  if (!Number.isFinite(due.getTime())) throw new Error("Notification dueAt must be a valid date.");
  const payload = {
    notificationId: idempotencyKey,
    kind,
    title: String(title).slice(0, 100),
    message: String(message).slice(0, 240),
    eventId: String(event.id),
    eventTitle: String(event.title || ""),
    category: String(event.category || ""),
    venue: String(event.venue || ""),
    url: notificationEventLink(event),
    universal: universal === true
  };
  try {
    const insertFields = {
      idempotencyKey,
      recipientUserId: String(recipientUserId),
      eventId: String(event.id),
      kind,
      payload,
      dueAt: due,
      expiresAt: new Date(Math.max(now.getTime(), due.getTime()) + (8 * 24 * 60 * 60 * 1000)),
      status: "pending",
      attempts: 0,
      deliveredDeviceKeys: [],
      socketDelivered: false,
      deactivatedDeviceCount: 0,
      leaseToken: "",
      nextAttemptAt: due,
      leaseUntil: null,
      processingStartedAt: null,
      deliveryLatencyMs: null,
      completedAt: null,
      sentAt: null,
      lastError: ""
    };
    if (reactivateCancelled) {
      const reactivated = await NotificationJob.findOneAndUpdate(
        { idempotencyKey, status: { $in: ["cancelled", "failed", "undeliverable"] } },
        { $set: insertFields },
        { new: true }
      ).exec();
      if (reactivated) return reactivated;
    }
    return await NotificationJob.findOneAndUpdate(
      { idempotencyKey },
      { $setOnInsert: insertFields },
      { upsert: true, new: true }
    ).exec();
  } catch (error) {
    if (error.code === 11000) return null;
    throw error;
  }
}

async function isNotificationRecipientEligible(recipientUserId, event) {
  const eligibilityFilter = notificationEligibilityFilter(event);
  if (!eligibilityFilter || !recipientUserId) return false;
  const recipient = await User.findOne({
    _id: recipientUserId,
    ...eligibilityFilter
  }).select("_id").lean().exec();
  return Boolean(recipient);
}

async function enqueueNotification(details) {
  if (!isMongoConnected() || !details?.recipientUserId || !details?.event?.id || !details?.idempotencyKey) return null;
  if (!await isNotificationRecipientEligible(details.recipientUserId, details.event)) return null;
  return saveNotificationJob(details);
}

async function enqueueNotifications(userIds, details) {
  if (!isMongoConnected()) return;
  const uniqueIds = [...new Set((userIds || []).map(String).filter(Boolean))];
  if (!uniqueIds.length) return;
  const eligibilityFilter = notificationEligibilityFilter(details.event);
  if (!eligibilityFilter) return;
  const eligibleUsers = await User.find({
    _id: { $in: uniqueIds },
    ...eligibilityFilter
  }).select("_id").lean().exec();
  const eligibleIds = new Set(eligibleUsers.map((user) => String(user._id)));
  const recipients = uniqueIds.filter((recipientUserId) => eligibleIds.has(recipientUserId));
  const batchSize = 50;
  for (let index = 0; index < recipients.length; index += batchSize) {
    await Promise.all(recipients.slice(index, index + batchSize).map((recipientUserId) => saveNotificationJob({
      ...details,
      recipientUserId,
      idempotencyKey: `${details.idempotencyKey}:${recipientUserId}`
    })));
  }
}

async function enqueueCategoryAlert(event, kind = "new-event") {
  if (!isMongoConnected() || !event?.category) return;
  const category = String(event.category).toLowerCase();
  if (!NOTIFICATION_CATEGORIES.includes(category)) return;
  const users = await User.find({
    emailVerified: true,
    "profile.hasCompletedTour": true,
    [`profile.notificationPreferences.${category}`]: { $ne: false }
  }).select("_id").lean().exec();
  const categoryName = ({
    academic: "Academic",
    tech: "Tech & Innovation",
    social: "Social & Vibes",
    religious: "Religious & Fellowship",
    sports: "Sports & Athletics",
    seminars: "Seminars"
  })[category];
  await enqueueNotifications(users.map((item) => item._id), {
    idempotencyKey: `${kind}:${event.id}`,
    event,
    kind,
    title: `New ${categoryName} Event Uploaded!`,
    message: `A new ${categoryName} event is now on campus. Tap to check it out.`
  });
}

async function scheduleEventEndedRecapPrompt(event) {
  if (!isMongoConnected() || !event?.id) return;
  const eventId = String(event.id);
  if (!event.createdByUserId || !["Published", "Live"].includes(event.status)) {
    await cancelEventEndedRecapPrompts(eventId);
    return;
  }
  const endTime = eventEndDate(event);
  if (!endTime || Date.now() - endTime.getTime() > 7 * 24 * 60 * 60_000) {
    await cancelEventEndedRecapPrompts(eventId);
    return;
  }
  const recipientUserId = String(event.createdByUserId);
  if (!await isNotificationRecipientEligible(recipientUserId, event)) return;
  const idempotencyKey = `event-ended-recap:${eventId}:${endTime.toISOString()}`;
  const existing = await NotificationJob.findOne({ idempotencyKey }).exec();
  if (existing?.status === "sent") return;

  const dueAt = endTime.getTime() > Date.now() ? endTime : new Date();
  const payload = {
    notificationId: idempotencyKey,
    kind: "event-ended-recap-prompt",
    title: "Your event has ended",
    message: `${String(event.title || "Your event").slice(0, 100)} has ended. Upload look-back photos to share the recap.`,
    eventId,
    eventTitle: String(event.title || ""),
    category: String(event.category || ""),
    venue: String(event.venue || ""),
    url: notificationEventLink(event),
    universal: false
  };

  await NotificationJob.updateMany({
    eventId,
    kind: "event-ended-recap-prompt",
    idempotencyKey: { $ne: idempotencyKey },
    status: { $in: ["pending", "processing"] }
  }, { $set: { status: "cancelled", leaseUntil: null } }).exec();

  if (existing) {
    existing.payload = payload;
    existing.dueAt = dueAt;
    existing.expiresAt = new Date(Math.max(Date.now(), dueAt.getTime()) + (8 * 24 * 60 * 60_000));
    existing.nextAttemptAt = dueAt;
    existing.status = "pending";
    existing.attempts = 0;
    existing.deliveredDeviceKeys = [];
    existing.socketDelivered = false;
    existing.deactivatedDeviceCount = 0;
    existing.leaseToken = "";
    existing.leaseUntil = null;
    existing.processingStartedAt = null;
    existing.deliveryLatencyMs = null;
    existing.completedAt = null;
    existing.lastError = "";
    await existing.save();
    return;
  }
  await enqueueNotification({
    idempotencyKey,
    recipientUserId,
    event,
    kind: "event-ended-recap-prompt",
    title: payload.title,
    message: payload.message,
    dueAt
  });
}

async function cancelEventEndedRecapPrompts(eventId) {
  if (!isMongoConnected()) {
    const database = readDatabase();
    database.notificationJobs = (database.notificationJobs || []).map((job) => (
      String(job.eventId) === String(eventId) && job.kind === "event-ended-recap-prompt"
        && ["pending", "processing"].includes(job.status)
        ? { ...job, status: "cancelled", leaseUntil: null }
        : job
    ));
    writeDatabase(database);
    return;
  }
  await NotificationJob.updateMany({
    eventId: String(eventId),
    kind: "event-ended-recap-prompt",
    status: { $in: ["pending", "processing"] }
  }, { $set: { status: "cancelled", leaseUntil: null } }).exec();
}

function validateVapidCredentials(publicKeyValue, privateKeyValue) {
  if (typeof publicKeyValue !== "string" || typeof privateKeyValue !== "string"
    || !publicKeyValue.trim() || !privateKeyValue.trim()) {
    return { valid: false, error: "Both Web Push VAPID keys must be configured." };
  }

  const publicKey = publicKeyValue.trim();
  const privateKey = privateKeyValue.trim();
  if (!/^[A-Za-z0-9_-]+$/.test(publicKey) || !/^[A-Za-z0-9_-]+$/.test(privateKey)) {
    return { valid: false, error: "Web Push VAPID keys must be unpadded base64url values." };
  }

  const decodedPublicKey = Buffer.from(publicKey, "base64url");
  const decodedPrivateKey = Buffer.from(privateKey, "base64url");
  if (decodedPublicKey.toString("base64url") !== publicKey || decodedPrivateKey.toString("base64url") !== privateKey) {
    return { valid: false, error: "Web Push VAPID keys are not valid canonical base64url values." };
  }
  if (decodedPublicKey.length !== 65 || decodedPublicKey[0] !== 0x04 || decodedPrivateKey.length !== 32) {
    return { valid: false, error: "The VAPID public key must be a 65-byte uncompressed P-256 point and the private key must be 32 bytes." };
  }

  try {
    const ecdh = crypto.createECDH("prime256v1");
    ecdh.setPrivateKey(decodedPrivateKey);
    const derivedPublicKey = ecdh.getPublicKey(undefined, "uncompressed");
    crypto.ECDH.convertKey(decodedPublicKey, "prime256v1", undefined, undefined, "uncompressed");
    if (!crypto.timingSafeEqual(derivedPublicKey, decodedPublicKey)) {
      return { valid: false, error: "The Web Push VAPID public and private keys do not match." };
    }
  } catch {
    return { valid: false, error: "The Web Push VAPID public key is not a valid point on the P-256 curve, or the private key is invalid." };
  }

  return { valid: true, error: "" };
}

function getVapidConfiguration() {
  return validateVapidCredentials(process.env.WEB_PUSH_PUBLIC_KEY, process.env.WEB_PUSH_PRIVATE_KEY);
}

function initializePushProviders() {
  const configuration = getVapidConfiguration();
  if (!configuration.valid) {
    if (process.env.WEB_PUSH_PUBLIC_KEY || process.env.WEB_PUSH_PRIVATE_KEY) {
      console.error(`Web Push configuration is invalid: ${configuration.error}`);
    }
    return configuration;
  }
  webPush.setVapidDetails(
    process.env.WEB_PUSH_SUBJECT || "mailto:notifications@futapulse.app",
    process.env.WEB_PUSH_PUBLIC_KEY.trim(),
    process.env.WEB_PUSH_PRIVATE_KEY.trim()
  );
  return configuration;
}

function configureCloudinary() {
  const CLOUDINARY_CLOUD_NAME = String(process.env.CLOUDINARY_CLOUD_NAME || "").trim();
  const CLOUDINARY_API_KEY = String(process.env.CLOUDINARY_API_KEY || "").trim();
  const CLOUDINARY_API_SECRET = String(process.env.CLOUDINARY_API_SECRET || "").trim();
  if (!CLOUDINARY_CLOUD_NAME || !CLOUDINARY_API_KEY || !CLOUDINARY_API_SECRET) return false;
  cloudinary.config({
    cloud_name: CLOUDINARY_CLOUD_NAME,
    api_key: CLOUDINARY_API_KEY,
    api_secret: CLOUDINARY_API_SECRET,
    secure: true
  });
  return true;
}

function getCloudinaryUploadConfiguration(type, userId, eventId = "") {
  const cloudName = String(process.env.CLOUDINARY_CLOUD_NAME || "").trim();
  const apiKey = String(process.env.CLOUDINARY_API_KEY || "").trim();
  const apiSecret = String(process.env.CLOUDINARY_API_SECRET || "").trim();
  const typeFolder = type === "event-banner" ? "event-banners"
    : type === "event-recap" ? `event-recaps/${eventId}`
      : "profile";
  const folder = `futapulse/users/${String(userId)}/${typeFolder}`;
  const transformation = type === "profile-photo"
    ? "w_512,h_512,c_limit"
    : type === "event-recap" ? "w_1600,h_1600,c_limit" : "w_1280,h_1280,c_limit";
  const timestamp = Math.floor(Date.now() / 1000);
  const params = {
    folder,
    format: "webp",
    quality: "auto",
    timestamp,
    transformation
  };
  return {
    apiKey,
    cloudName,
    params,
    signature: cloudinary.utils.api_sign_request(params, apiSecret),
    uploadUrl: `https://api.cloudinary.com/v1_1/${cloudName}/image/upload`
  };
}

function isOwnedCloudinaryImageUrl(value, userId, assetType, eventId = "") {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.hostname !== "res.cloudinary.com") return false;
    const cloudName = String(process.env.CLOUDINARY_CLOUD_NAME || "").trim();
    const expectedFolder = assetType === "event-banner" ? "event-banners"
      : assetType === "event-recap" ? `event-recaps/${eventId}`
        : "profile";
    const path = decodeURIComponent(url.pathname);
    return path.startsWith(`/${cloudName}/image/upload/`)
      && path.includes(`/futapulse/users/${String(userId)}/${expectedFolder}/`);
  } catch {
    return false;
  }
}

function getMissingCloudinaryVariables() {
  return ["CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"]
    .filter((variable) => !String(process.env[variable] || "").trim());
}

function classifyCloudinaryError(error) {
  const status = Number(error?.http_code || error?.statusCode || error?.status);
  const message = String(error?.message || error?.error?.message || "").toLowerCase();
  if (error?.code === "ETIMEDOUT" || error?.code === "ECONNRESET" || error?.code === "ENOTFOUND") return "network_error";
  if (status === 401 || /invalid[_\s-]+(?:api[_\s-]+)?key|invalid[_\s-]+signature|authentication failed/.test(message)) return "invalid_credentials";
  if (status === 403) return "access_denied";
  if (status === 404 || /cloud name.*(invalid|not found)|unknown cloud/.test(message)) return "invalid_cloud_name";
  if (status >= 500) return "provider_unavailable";
  return "upload_rejected";
}

function cloudinaryErrorMessage(error, assetLabel) {
  const category = classifyCloudinaryError(error);
  if (category === "network_error") return `The connection to ${assetLabel} storage timed out. Check your internet connection and try again.`;
  if (category === "invalid_credentials") {
    const subject = assetLabel === "Cloudinary" ? "Cloudinary" : `${assetLabel} storage`;
    return `${subject} rejected the configured credentials. Check the cloud name, API key, and API secret on the API host.`;
  }
  if (category === "invalid_cloud_name") return `Cloudinary could not find the configured cloud. Check CLOUDINARY_CLOUD_NAME on the API host.`;
  if (category === "access_denied") return `Cloudinary denied this ${assetLabel} upload. Check the API key permissions and account upload settings.`;
  if (category === "provider_unavailable") return `${assetLabel} storage is temporarily unavailable. Please try again shortly.`;
  return `The ${assetLabel} could not be saved to Cloudinary. Please try again.`;
}

async function externalizeEventBanners(event, userId, trustedExisting = []) {
  const sourceImages = Array.isArray(event.bannerImages) && event.bannerImages.length
    ? event.bannerImages
    : event.banner ? [event.banner] : [];
  if (sourceImages.length > 5) throw new Error("An event can contain at most five banner images.");
  if (sourceImages.some((image) => typeof image !== "string")) throw new Error("An event banner image is invalid.");
  if (sourceImages.some((image) => image.startsWith("data:image/")
    || image && !image.startsWith("/Faculty%20Logo/")
      && !trustedExisting.includes(image)
      && !isOwnedCloudinaryImageUrl(image, userId, "event-banner"))) {
    const error = new Error("Upload event banners directly to your image storage before saving the event.");
    error.code = "EVENT_BANNER_DIRECT_UPLOAD_REQUIRED";
    throw error;
  }
  return { ...event, bannerImages: sourceImages, banner: sourceImages[0] || "" };
}

function describeWebPushFailure(error, endpoint) {
  let endpointHost = "unknown push service";
  try {
    endpointHost = new URL(endpoint).host;
  } catch {
    // Keep the diagnostic useful without ever logging the subscription endpoint.
  }
  const statusCode = Number.isInteger(error?.statusCode) ? ` HTTP ${error.statusCode}` : "";
  const providerMessage = String(error?.body || error?.message || "Unknown push service error")
    .replace(/[\r\n\t]+/g, " ")
    .slice(0, 300);
  return `${endpointHost} returned${statusCode}: ${providerMessage}`;
}

async function mapWithConcurrency(items, concurrency, callback) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(items.length, Math.max(1, concurrency));
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await callback(items[index], index);
    }
  }));
  return results;
}

async function dispatchNotificationJob(job) {
  const recipient = await User.findById(job.recipientUserId)
    .select("emailVerified profile")
    .lean()
    .exec();
  if (!isNotificationProfileEligible(recipient, { category: job.payload?.category })) {
    await NotificationJob.updateOne({ _id: job._id, status: "processing", leaseToken: job.leaseToken }, {
      $set: { status: "cancelled", leaseUntil: null, lastError: "Recipient is no longer eligible for notifications." }
    }).exec();
    return "cancelled";
  }

  const payload = {
    ...job.payload,
    recipientUserId: String(job.recipientUserId),
    createdAt: new Date().toISOString()
  };
  const recipientRoom = `user:${job.recipientUserId}`;
  const recipientSockets = realtimeServer
    ? await realtimeServer.in(recipientRoom).fetchSockets()
    : [];
  const activeSocketCount = recipientSockets.filter((socket) => socket.data.notificationForeground === true).length;
  if (realtimeServer && activeSocketCount > 0 && job.socketDelivered !== true) {
    realtimeServer.to(recipientRoom).emit("home-notification", payload);
    await NotificationJob.updateOne({ _id: job._id, status: "processing", leaseToken: job.leaseToken }, {
      $set: { socketDelivered: true }
    }).exec();
  }
  const devices = await PushDevice.find({ userId: job.recipientUserId, platform: { $in: ["web", "fcm"] }, enabled: true }).lean().exec();
  const failures = [];
  const deliveredDeviceKeys = new Set(job.deliveredDeviceKeys || []);
  let deliveredToDeviceCount = deliveredDeviceKeys.size;
  let expiredDeviceCount = 0;
  await mapWithConcurrency(devices, NOTIFICATION_WORKER_CONCURRENCY, async (device) => {
    if (deliveredDeviceKeys.has(device.deviceKey)) return;
    if (device.platform === "web" && !isAllowedWebPushEndpoint(device.endpoint)) {
      try {
        await PushDevice.updateOne({ deviceKey: device.deviceKey }, { $set: { enabled: false } }).exec();
        await NotificationJob.updateOne({ _id: job._id, status: "processing", leaseToken: job.leaseToken }, {
          $inc: { deactivatedDeviceCount: 1 }
        }).exec();
        expiredDeviceCount += 1;
      } catch (error) {
        failures.push({
          statusCode: Number.isInteger(error?.statusCode) ? error.statusCode : null,
          code: error?.code || "",
          message: "An invalid Web Push endpoint could not be deactivated."
        });
      }
      return;
    }
    try {
      if (device.platform === "web") {
        const vapidConfiguration = getVapidConfiguration();
        if (!vapidConfiguration.valid) {
          const configurationError = new Error(vapidConfiguration.error);
          configurationError.code = "WEB_PUSH_CONFIGURATION_ERROR";
          throw configurationError;
        }
        await sendWebPushWithRetry(device.subscription, JSON.stringify(payload), {
          TTL: 60 * 60 * 24 * 7,
          urgency: "high",
          topic: crypto.createHash("sha256").update(job.idempotencyKey).digest("base64url").slice(0, 32)
        });
        await NotificationJob.updateOne({ _id: job._id, status: "processing", leaseToken: job.leaseToken }, {
          $addToSet: { deliveredDeviceKeys: device.deviceKey }
        }).exec();
        deliveredDeviceKeys.add(device.deviceKey);
        deliveredToDeviceCount += 1;
      } else if (device.platform === "fcm") {
        await sendFcmWithinLimit(device.token, payload);
        await NotificationJob.updateOne({ _id: job._id, status: "processing", leaseToken: job.leaseToken }, {
          $addToSet: { deliveredDeviceKeys: device.deviceKey }
        }).exec();
        deliveredDeviceKeys.add(device.deviceKey);
        deliveredToDeviceCount += 1;
      }
    } catch (error) {
      if (device.platform === "web" && [404, 410].includes(error.statusCode)
        || device.platform === "fcm" && isInvalidFcmTokenError(error)) {
        try {
          await PushDevice.updateOne({ deviceKey: device.deviceKey }, { $set: { enabled: false } }).exec();
          await NotificationJob.updateOne({ _id: job._id, status: "processing", leaseToken: job.leaseToken }, {
            $inc: { deactivatedDeviceCount: 1 }
          }).exec();
          expiredDeviceCount += 1;
        } catch (deactivationError) {
          failures.push({
            statusCode: Number.isInteger(deactivationError?.statusCode) ? deactivationError.statusCode : null,
            code: deactivationError?.code || "",
            message: device.platform === "fcm"
              ? "An invalid FCM token could not be deactivated."
              : "An expired Web Push subscription could not be deactivated."
          });
        }
      } else {
        failures.push({
          statusCode: Number.isInteger(error?.statusCode) ? error.statusCode : null,
          code: error?.code || "",
          message: device.platform === "web"
            ? describeWebPushFailure(error, device.endpoint)
            : String(error?.message || "FCM delivery failed").slice(0, 300)
        });
      }
    }
  });
  job.runExpiredDeviceCount = expiredDeviceCount;
  if (activeSocketCount > 0 || deliveredToDeviceCount > 0 || job.socketDelivered === true) {
    if (failures.length) {
      console.warn(`Notification ${job.idempotencyKey} reached at least one recipient channel, but ${failures.length} push device(s) failed.`);
      throw createWebPushDispatchError(failures);
    }
    return "sent";
  }
  if (failures.length) throw createWebPushDispatchError(failures);
  if (activeSocketCount === 0 && deliveredToDeviceCount === 0) {
    const reason = expiredDeviceCount
      ? `${expiredDeviceCount} expired Web Push subscription(s) were disabled.`
      : "Recipient has no active FUTApulse session or registered Web Push device.";
    const error = new Error(reason);
    error.code = "NO_NOTIFICATION_DELIVERY_CHANNEL";
    throw error;
  }
}

function createWebPushDispatchError(failures) {
  const error = new Error(failures.map((failure) => failure.message).join("; "));
  error.code = failures.every((failure) => ["WEB_PUSH_CONFIGURATION_ERROR", "FCM_CONFIGURATION_ERROR"].includes(failure.code))
    ? "PUSH_CONFIGURATION_ERROR"
    : failures.every((failure) => failure.statusCode !== null
      && failure.statusCode >= 400 && failure.statusCode < 500
      && ![408, 425, 429].includes(failure.statusCode))
      ? "WEB_PUSH_PERMANENT_FAILURE"
      : "WEB_PUSH_RETRYABLE_FAILURE";
  return error;
}

function isTransientPushFailure(error) {
  const statusCode = Number(error?.statusCode || error?.response?.status);
  if ([408, 425, 429].includes(statusCode) || statusCode >= 500 && statusCode <= 599) return true;
  const transientCodes = new Set([
    "ECONNRESET",
    "ETIMEDOUT",
    "EAI_AGAIN",
    "ECONNREFUSED",
    "ECONNABORTED",
    "ENETUNREACH",
    "EHOSTUNREACH",
    "ENOTFOUND",
    "EPIPE",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_SOCKET"
  ]);
  for (let current = error; current; current = current.cause) {
    if (transientCodes.has(current.code) || current.name === "AbortError" || current.name === "TimeoutError" || current instanceof TypeError) return true;
  }
  return false;
}

async function sendWebPushWithRetry(subscription, payload, options) {
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await webPush.sendNotification(subscription, payload, options);
    } catch (error) {
      if (!isTransientPushFailure(error) || attempt === maxAttempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500 * (2 ** (attempt - 1))));
    }
  }
}

function getFirebaseConfiguration() {
  const rawCredentials = String(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "").trim();
  if (!rawCredentials) {
    const error = new Error("Firebase Admin credentials are not configured.");
    error.code = "FCM_CONFIGURATION_ERROR";
    throw error;
  }
  let credentials;
  try {
    credentials = JSON.parse(rawCredentials);
  } catch (cause) {
    const error = new Error("FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON.", { cause });
    error.code = "FCM_CONFIGURATION_ERROR";
    throw error;
  }
  const projectId = String(process.env.FIREBASE_PROJECT_ID || credentials.project_id || "").trim();
  if (!projectId || !/^[a-z0-9][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId)
    || typeof credentials.client_email !== "string"
    || typeof credentials.private_key !== "string"
    || !credentials.client_email || !credentials.private_key) {
    const error = new Error("Firebase project ID and service-account credentials are required.");
    error.code = "FCM_CONFIGURATION_ERROR";
    throw error;
  }
  return { credentials, projectId };
}

async function getFirebaseAccessToken() {
  if (typeof app.locals.fcmAccessTokenFactory === "function") {
    return app.locals.fcmAccessTokenFactory();
  }
  const { credentials, projectId } = getFirebaseConfiguration();
  const cacheKey = crypto.createHash("sha256")
    .update(`${projectId}:${credentials.client_email}:${credentials.private_key}`)
    .digest("hex");
  if (firebaseAccessTokenCache?.cacheKey === cacheKey
    && firebaseAccessTokenCache.expiresAt > Date.now() + 60_000) {
    return firebaseAccessTokenCache.token;
  }
  const auth = new GoogleAuth({
    credentials,
    scopes: ["https://www.googleapis.com/auth/firebase.messaging"]
  });
  const client = await auth.getClient();
  const tokenResult = await client.getAccessToken();
  const token = typeof tokenResult === "string" ? tokenResult : tokenResult?.token;
  if (!token) {
    const error = new Error("Google authentication did not return an FCM access token.");
    error.code = "FCM_CONFIGURATION_ERROR";
    throw error;
  }
  firebaseAccessTokenCache = {
    cacheKey,
    token,
    expiresAt: Number(client.credentials?.expiry_date) || Date.now() + (45 * 60_000)
  };
  return token;
}

function isInvalidFcmTokenError(error) {
  return ["UNREGISTERED", "SENDER_ID_MISMATCH"].includes(String(error?.providerCode || error?.code || ""));
}

async function sendFcmOnce(token, payload) {
  const { projectId } = getFirebaseConfiguration();
  const accessToken = await getFirebaseAccessToken();
  const data = Object.fromEntries(Object.entries(payload).map(([key, value]) => [
    key,
    typeof value === "string" ? value : JSON.stringify(value)
  ]));
  const fetcher = app.locals.fcmApiFetch || fetch;
  let response;
  try {
    response = await fetcher(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        message: {
          token,
          notification: { title: payload.title, body: payload.message },
          data,
          android: {
            priority: "HIGH",
            notification: { tag: String(payload.notificationId || "") }
          },
          webpush: {
            headers: { TTL: "604800" },
            notification: { title: payload.title, body: payload.message, tag: String(payload.notificationId || "") }
          }
        }
      }),
      signal: AbortSignal.timeout(15_000)
    });
  } catch (cause) {
    const error = new Error("The connection to Firebase Cloud Messaging failed.", { cause });
    error.code = "FCM_RETRYABLE_FAILURE";
    throw error;
  }
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = result.error || {};
    const providerCode = detail.details?.find((item) => item.errorCode)?.errorCode || detail.status || "";
    const error = new Error(`Firebase Cloud Messaging rejected the message (HTTP ${response.status}${providerCode ? `, ${providerCode}` : ""}).`);
    error.statusCode = response.status;
    error.providerCode = providerCode;
    error.code = providerCode === "UNREGISTERED" || providerCode === "SENDER_ID_MISMATCH"
      ? providerCode
      : response.status === 401 || response.status === 403
        ? "FCM_CONFIGURATION_ERROR"
        : "FCM_DELIVERY_FAILED";
    throw error;
  }
  if (!result.name) {
    const error = new Error("Firebase Cloud Messaging did not confirm message acceptance.");
    error.code = "FCM_RETRYABLE_FAILURE";
    throw error;
  }
  return result;
}

async function sendFcmWithRetry(token, payload) {
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await sendFcmOnce(token, payload);
    } catch (error) {
      if (isInvalidFcmTokenError(error) || error.code === "FCM_CONFIGURATION_ERROR"
        || !isTransientPushFailure(error) && error.statusCode < 500 && ![408, 425, 429].includes(error.statusCode)
        || attempt === maxAttempts) {
        throw error;
      }
      const base = 500 * (2 ** (attempt - 1));
      await new Promise((resolve) => setTimeout(resolve, Math.round(base * (0.8 + Math.random() * 0.4))));
    }
  }
}

async function sendFcmWithinLimit(token, payload) {
  if (activeFcmSendCount >= FCM_MAX_CONCURRENT_SENDS) {
    await new Promise((resolve) => fcmSendWaiters.push(resolve));
  } else {
    activeFcmSendCount += 1;
  }
  try {
    return await sendFcmWithRetry(token, payload);
  } finally {
    const nextWaiter = fcmSendWaiters.shift();
    if (nextWaiter) nextWaiter();
    else activeFcmSendCount -= 1;
  }
}

async function claimDueNotificationJob(now = new Date()) {
  const leaseToken = crypto.randomUUID();
  return NotificationJob.findOneAndUpdate({
    dueAt: { $lte: now },
    nextAttemptAt: { $lte: now },
    expiresAt: { $gt: now },
    $or: [
      { status: "pending" },
      { status: "processing", leaseUntil: { $lte: now } }
    ]
  }, {
    $set: {
      status: "processing",
      leaseUntil: new Date(now.getTime() + 60_000),
      leaseToken,
      processingStartedAt: now
    },
    $inc: { attempts: 1 }
  }, { new: true, sort: { dueAt: 1, createdAt: 1 } }).exec();
}

async function finalizeNotificationJobWithDeadLetter(job, {
  status,
  attempts,
  lastError,
  expiresAt
}) {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const update = await NotificationJob.updateOne({
        _id: job._id,
        status: "processing",
        leaseToken: job.leaseToken
      }, {
        $set: {
          status,
          leaseUntil: null,
          leaseToken: "",
          lastError,
          ...(expiresAt ? { expiresAt } : {})
        }
      }, { session }).exec();
      if (!update.matchedCount) throw new Error("Notification job lease was lost before dead-letter state could be saved.");
      await NotificationDeadLetter.updateOne({ sourceJobId: job._id       }, {
        $set: { attempts, lastError, failedAt: new Date() },
        $setOnInsert: {
          sourceJobId: job._id,
          idempotencyKey: job.idempotencyKey,
          recipientUserId: job.recipientUserId,
          payload: job.payload
        }
      }, { upsert: true, session }).exec();
    });
  } finally {
    await session.endSession();
  }
}

async function processClaimedNotificationJob(job) {
  const leaseInterval = setInterval(() => {
    void NotificationJob.updateOne({
      _id: job._id,
      status: "processing",
      leaseToken: job.leaseToken
    }, { $set: { leaseUntil: new Date(Date.now() + 60_000) } }).exec()
      .catch((error) => console.error(`Notification lease renewal failed for ${job.idempotencyKey}.`, error));
  }, 15_000);
  leaseInterval.unref?.();
  try {
    const result = await dispatchNotificationJob(job);
    if (result === "cancelled") return result;
    const completedAt = new Date();
    const completion = await NotificationJob.updateOne({ _id: job._id, status: "processing", leaseToken: job.leaseToken }, {
      $set: {
        status: "sent",
        sentAt: completedAt,
        completedAt,
        deliveryLatencyMs: Math.max(0, completedAt.getTime() - new Date(job.createdAt || completedAt).getTime()),
        leaseUntil: null,
        leaseToken: "",
        lastError: ""
      }
    }).exec();
    if (!completion.matchedCount) throw new Error("Notification job lease was lost before completion.");
    return "sent";
  } catch (error) {
    const attempts = Number(job.attempts) || 1;
    const permanentFailure = ["WEB_PUSH_PERMANENT_FAILURE", "PUSH_CONFIGURATION_ERROR"].includes(error.code);
    const exhausted = permanentFailure || attempts >= 8;
    const baseRetryDelay = Math.min(60 * 60_000, 15_000 * (2 ** Math.min(attempts - 1, 7)));
    const retryDelay = Math.round(baseRetryDelay * (0.8 + Math.random() * 0.4));
    console.error(`Notification delivery failed for ${job.idempotencyKey}.`, error);
    if (error.code === "NO_NOTIFICATION_DELIVERY_CHANNEL") {
      await finalizeNotificationJobWithDeadLetter(job, {
        status: "undeliverable",
        attempts,
        lastError: String(error.message || error).slice(0, 500),
        expiresAt: new Date(Date.now() + (30 * 24 * 60 * 60_000))
      });
      return "undeliverable";
    }

    if (exhausted) {
      await finalizeNotificationJobWithDeadLetter(job, {
        status: "failed",
        attempts,
        lastError: String(error.message || error).slice(0, 500),
        expiresAt: new Date(Date.now() + (30 * 24 * 60 * 60_000))
      });
      console.error(`Notification ${job.idempotencyKey} moved to the dead-letter queue after ${attempts} attempts.`);
      return "failed";
    }

    const update = await NotificationJob.updateOne({ _id: job._id, status: "processing", leaseToken: job.leaseToken }, {
      $set: {
        status: "pending",
        nextAttemptAt: new Date(Date.now() + retryDelay),
        leaseUntil: null,
        leaseToken: "",
        lastError: String(error.message || error).slice(0, 500)
      }
    }).exec();
    if (!update.matchedCount) throw new Error("Notification job lease was lost before retry state could be saved.");
    return "retried";
  } finally {
    clearInterval(leaseInterval);
  }
}

async function cleanupStaleNotificationJobs(now = new Date()) {
  const cleanupIntervalMs = 5 * 60_000;
  if (now.getTime() - lastNotificationCleanupAt < cleanupIntervalMs) {
    return { purged: 0, cancelled: 0 };
  }
  lastNotificationCleanupAt = now.getTime();
  const purged = await NotificationJob.deleteMany({ expiresAt: { $lte: now } }).exec();
  const reminderKinds = ["rsvp-reminder-1h", "rsvp-reminder-30m", "rsvp-reminder-start", "custom-reminder"];
  const staleCandidates = await NotificationJob.find({
    kind: { $in: reminderKinds },
    status: { $in: ["pending", "processing"] },
    dueAt: { $lte: now }
  }).select("eventId").limit(500).lean().exec();
  const candidateEventIds = [...new Set(staleCandidates.map((job) => job.eventId).filter(Boolean))];
  let cancelled = 0;
  if (candidateEventIds.length) {
    const endedEventIds = await EventRecord.find({
      eventId: { $in: candidateEventIds },
      status: { $in: ["Published", "Live"] },
      endsAt: { $lte: now }
    }).distinct("eventId").exec();
    if (endedEventIds.length) {
      const result = await NotificationJob.updateMany({
        eventId: { $in: endedEventIds },
        kind: { $in: reminderKinds },
        status: { $in: ["pending", "processing"] }
      }, { $set: { status: "cancelled", leaseUntil: null, lastError: "Event has ended; reminder is stale." } }).exec();
      cancelled = result.modifiedCount || 0;
    }
  }
  return { purged: purged.deletedCount || 0, cancelled };
}

async function claimDueNotificationOutbox(now = new Date()) {
  const leaseToken = crypto.randomUUID();
  return NotificationOutbox.findOneAndUpdate({
    nextAttemptAt: { $lte: now },
    $or: [
      { status: "pending" },
      { status: "processing", leaseUntil: { $lte: now } }
    ]
  }, {
    $set: { status: "processing", leaseUntil: new Date(now.getTime() + 60_000), leaseToken },
    $inc: { attempts: 1 }
  }, { new: true, sort: { createdAt: 1 } }).exec();
}

async function processNotificationOutboxEntry(entry) {
  const { event, previous } = entry.payload || {};
  if (!event?.id) throw new Error("Notification outbox entry is missing its event snapshot.");
  switch (entry.type) {
    case "new-event":
      await enqueueCategoryAlert(event);
      await scheduleEventEndedRecapPrompt(event);
      break;
    case "event-critical-update":
      await notifyCriticalEventUpdate(previous || {}, event);
      await scheduleEventEndedRecapPrompt(event);
      break;
    case "event-state-changed":
      if (["Published", "Live"].includes(event.status)) await scheduleEventEndedRecapPrompt(event);
      else await cancelEventEndedRecapPrompts(event.id);
      break;
    case "event-cancelled": {
      await cancelEventEndedRecapPrompts(event.id);
      await NotificationJob.updateMany({
        eventId: String(event.id),
        status: { $in: ["pending", "processing"] },
        kind: { $in: ["rsvp-reminder-1h", "rsvp-reminder-30m", "rsvp-reminder-start", "custom-reminder"] }
      }, {
        $set: { status: "cancelled", leaseUntil: null, leaseToken: "", lastError: "Event was cancelled." }
      }).exec();
      const recipients = await getEventNotificationAudience(event, true);
      await enqueueNotifications(recipients, {
        idempotencyKey: `event-cancelled:${event.id}`,
        event,
        kind: "event-cancellation",
        title: "Event cancellation notice",
        message: `⚠️ CANCELLATION NOTICE: ${event.title} has been called off. Tap to view details.`
      });
      break;
    }
    case "event-recap-published": {
      const recipients = await User.find({ emailVerified: true }).select("_id").lean().exec();
      await enqueueNotifications(recipients.map((recipient) => recipient._id), {
        idempotencyKey: `event-recap:${event.id}`,
        event,
        kind: "event-recap",
        title: "Relive the vibe!",
        message: `Relive the vibe! Photos from ${event.title} are now live. Tap to check out the recap.`,
        universal: true
      });
      break;
    }
    default:
      throw new Error(`Unknown notification outbox type: ${entry.type}`);
  }
}

async function processClaimedNotificationOutbox(entry) {
  const leaseToken = entry.leaseToken;
  const leaseInterval = setInterval(() => {
    void NotificationOutbox.updateOne({
      _id: entry._id,
      status: "processing",
      leaseToken
    }, { $set: { leaseUntil: new Date(Date.now() + 60_000) } }).exec()
      .catch((error) => console.error(`Notification outbox lease renewal failed for ${entry.outboxKey}.`, error));
  }, 15_000);
  leaseInterval.unref?.();
  try {
    await processNotificationOutboxEntry(entry);
    const updated = await NotificationOutbox.updateOne({
      _id: entry._id,
      status: "processing",
      leaseToken
    }, { $set: { status: "completed", leaseUntil: null, leaseToken: "", lastError: "" } }).exec();
    if (!updated.matchedCount) throw new Error("Notification outbox lease was lost before completion.");
    return "completed";
  } catch (error) {
    const attempts = Number(entry.attempts) || 1;
    const failed = attempts >= 10;
    const delay = Math.min(60 * 60_000, 10_000 * (2 ** Math.min(attempts - 1, 7)));
    const jitteredDelay = Math.round(delay * (0.8 + Math.random() * 0.4));
    await NotificationOutbox.updateOne({
      _id: entry._id,
      status: "processing",
      leaseToken
    }, {
      $set: {
        status: failed ? "failed" : "pending",
        nextAttemptAt: new Date(Date.now() + jitteredDelay),
        leaseUntil: null,
        leaseToken: "",
        lastError: String(error.message || error).slice(0, 500)
      }
    }).exec();
    console.error(`Notification outbox ${entry.outboxKey} ${failed ? "exhausted retries" : "will retry"}.`, error);
    return failed ? "failed" : "retried";
  } finally {
    clearInterval(leaseInterval);
  }
}

async function getOldestNotificationAgeMs(now = new Date()) {
  const oldest = await NotificationJob.findOne({
    status: { $in: ["pending", "processing"] },
    dueAt: { $lte: now },
    nextAttemptAt: { $lte: now },
    expiresAt: { $gt: now }
  }).sort({ dueAt: 1 }).select("dueAt").lean().exec();
  return oldest ? Math.max(0, now.getTime() - new Date(oldest.dueAt).getTime()) : 0;
}

async function runNotificationWorker({ limit = 20 } = {}) {
  if (!isMongoConnected()) return { processed: 0, sent: 0, retried: 0, failed: 0, undeliverable: 0, hasMore: false, unavailable: true };
  let cleanup = { purged: 0, cancelled: 0 };
  let cleanupFailed = false;
  try {
    cleanup = await cleanupStaleNotificationJobs();
  } catch (error) {
    cleanupFailed = true;
    console.error("Notification job cleanup failed; dispatch will continue.", error);
  }
  const batchLimit = Math.min(50, Math.max(1, Number.isInteger(limit) ? limit : 1));
  const outboxEntries = [];
  while (outboxEntries.length < batchLimit) {
    const entry = await claimDueNotificationOutbox();
    if (!entry) break;
    outboxEntries.push(entry);
  }
  const outboxResults = await mapWithConcurrency(outboxEntries, NOTIFICATION_WORKER_CONCURRENCY, async (entry) => {
    try {
      return await processClaimedNotificationOutbox(entry);
    } catch (error) {
      console.error(`Notification outbox ${entry.outboxKey} processing crashed.`, error);
      return "failed";
    }
  });
  const claimedJobs = [];
  while (claimedJobs.length < batchLimit) {
    const job = await claimDueNotificationJob();
    if (!job) break;
    claimedJobs.push(job);
  }

  const outcomes = await mapWithConcurrency(claimedJobs, NOTIFICATION_WORKER_CONCURRENCY, async (job) => {
    try {
      return await processClaimedNotificationJob(job);
    } catch (error) {
      console.error(`Notification job ${job.idempotencyKey} could not be finalized; its lease will allow recovery.`, error);
      return "failed";
    }
  });
  const sent = outcomes.filter((outcome) => outcome === "sent").length;
  const retried = outcomes.filter((outcome) => outcome === "retried").length;
  const failed = outcomes.filter((outcome) => outcome === "failed").length;
  const undeliverable = outcomes.filter((outcome) => outcome === "undeliverable").length;
  const now = new Date();
  const jobsRemain = Boolean(await NotificationJob.exists({
    dueAt: { $lte: now },
    nextAttemptAt: { $lte: now },
    expiresAt: { $gt: now },
    $or: [
      { status: "pending" },
      { status: "processing", leaseUntil: { $lte: now } }
    ]
  }).exec());
  const outboxRemains = Boolean(await NotificationOutbox.exists({
    nextAttemptAt: { $lte: now },
    $or: [
      { status: "pending" },
      { status: "processing", leaseUntil: { $lte: now } }
    ]
  }).exec());
  const hasMore = jobsRemain || outboxRemains;
  const cancelled = outcomes.filter((outcome) => outcome === "cancelled").length;
  const oldestDueAgeMs = await getOldestNotificationAgeMs(now);
  if (oldestDueAgeMs >= 5 * 60_000) {
    console.warn(`Notification queue lag is ${Math.round(oldestDueAgeMs / 1000)} seconds.`);
  }
  return {
    processed: claimedJobs.length,
    outboxProcessed: outboxEntries.length,
    outboxRetried: outboxResults.filter((result) => result === "retried").length,
    outboxFailed: outboxResults.filter((result) => result === "failed").length,
    sent,
    retried,
    failed,
    undeliverable,
    cancelled: cancelled + cleanup.cancelled,
    purged: cleanup.purged,
    cleanupFailed,
    expiredDevicesDeactivated: claimedJobs.reduce((total, job) => total + (Number(job.runExpiredDeviceCount) || 0), 0),
    oldestDueAgeMs,
    hasMore,
    unavailable: false
  };
}

const eventReportSchema = new mongoose.Schema({
  eventId: { type: String, required: true, unique: true },
  posterUserId: { type: String, required: true, index: true },
  reporterIds: { type: [String], default: [] },
  reports: { type: [mongoose.Schema.Types.Mixed], default: [] },
  status: { type: String, default: "collecting", index: true },
  record: { type: mongoose.Schema.Types.Mixed, default: {} }
}, { timestamps: true, minimize: false });
eventReportSchema.index({ status: 1, updatedAt: -1 });
const EventReport = mongoose.models.FutapulseEventReport
  || mongoose.model("FutapulseEventReport", eventReportSchema, "event_reports");
const apiRateLimitBucketSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  keyHash: { type: String, required: true },
  totalHits: { type: Number, required: true },
  expiresAt: { type: Date, required: true }
}, { versionKey: false, collection: "api_rate_limit_buckets" });
apiRateLimitBucketSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
const ApiRateLimitBucket = mongoose.models.FutapulseApiRateLimitBucket
  || mongoose.model("FutapulseApiRateLimitBucket", apiRateLimitBucketSchema);

// Production remains gated until the local migration has been applied and the
// Mongo-backed auth, events, reports, and engagement paths have been smoke-tested.
// This is an explicit deployment acknowledgment, not an automatic migration.
const OPERATIONAL_MONGO_CUTOVER_COMPLETE = process.env.FUTAPULSE_MONGO_CUTOVER_COMPLETE === "true";

function isMongoConnected() {
  return mongoose.connection.readyState === 1;
}

class MongoAwareRateLimitStore {
  constructor() {
    this.windowMs = 60_000;
    this.memoryBuckets = new Map();
    this.incrementCount = 0;
  }

  init(options) {
    this.windowMs = options.windowMs;
  }

  async increment(key) {
    const now = Date.now();
    const windowStart = Math.floor(now / this.windowMs) * this.windowMs;
    const resetTime = new Date(windowStart + this.windowMs);
    const keyHash = crypto.createHash("sha256").update(String(key)).digest("hex");
    const bucketId = `${windowStart}:${keyHash}`;

    if (isMongoConnected()) {
      try {
        await ApiRateLimitBucket.updateOne({ _id: bucketId }, {
          $inc: { totalHits: 1 },
          $setOnInsert: { keyHash, expiresAt: new Date(resetTime.getTime() + this.windowMs) }
        }, { upsert: true }).exec();
      } catch (error) {
        if (error.code !== 11000) throw error;
        await ApiRateLimitBucket.updateOne({ _id: bucketId }, { $inc: { totalHits: 1 } }).exec();
      }
      const bucket = await ApiRateLimitBucket.findById(bucketId).select("totalHits").lean().exec();
      if (!bucket) throw new Error("Rate-limit counter was not persisted.");
      return { totalHits: bucket.totalHits, resetTime };
    }

    const existing = this.memoryBuckets.get(bucketId);
    const totalHits = (existing?.totalHits || 0) + 1;
    this.memoryBuckets.set(bucketId, { totalHits, resetTime });
    this.incrementCount += 1;
    if (this.incrementCount % 256 === 0) {
      for (const [id, bucket] of this.memoryBuckets) {
        if (bucket.resetTime.getTime() <= now) this.memoryBuckets.delete(id);
      }
    }
    return { totalHits, resetTime };
  }

  async decrement(key) {
    return this.updateHits(key, -1);
  }

  async resetKey(key) {
    const keyHash = crypto.createHash("sha256").update(String(key)).digest("hex");
    this.memoryBuckets.forEach((_, id) => {
      if (id.endsWith(`:${keyHash}`)) this.memoryBuckets.delete(id);
    });
    if (isMongoConnected()) await ApiRateLimitBucket.deleteMany({ keyHash }).exec();
  }

  async updateHits(key, amount) {
    const now = Date.now();
    const windowStart = Math.floor(now / this.windowMs) * this.windowMs;
    const keyHash = crypto.createHash("sha256").update(String(key)).digest("hex");
    const bucketId = `${windowStart}:${keyHash}`;
    if (isMongoConnected()) {
      await ApiRateLimitBucket.updateOne({ _id: bucketId }, { $inc: { totalHits: amount } }).exec();
      return;
    }
    const bucket = this.memoryBuckets.get(bucketId);
    if (bucket) bucket.totalHits = Math.max(0, bucket.totalHits + amount);
  }
}

mongoose.connection.on("disconnected", () => {
  if (databaseBackend === "mongodb") console.error("MongoDB connection dropped; API requests will return a temporary service error until it reconnects.");
});
mongoose.connection.on("error", (error) => {
  console.error("MongoDB connection error.", error.message || "Database connection unavailable.");
});

function buildFacultyTurnoutBreakdown(attendees, facultyByUserId = new Map()) {
  const turnoutBreakdown = new Map();
  for (const action of attendees) {
    const faculty = String(facultyByUserId.get(String(action.userId)) || action.faculty || "").trim();
    if (faculty) turnoutBreakdown.set(faculty, (turnoutBreakdown.get(faculty) || 0) + 1);
  }
  return [...turnoutBreakdown].map(([faculty, count]) => ({ faculty, count }));
}

function eventDocumentFromRecord(event) {
  const startsAt = eventStartDate(event);
  const endsAt = eventEndDate(event);
  const registrationConfiguration = validateRegistrationConfiguration(event).value
    || { requiresRegistration: false, requiresCustomRegistration: false, registrationFields: [] };
  return {
    eventId: String(event.id),
    revision: isValidEventRevision(event.revision) ? event.revision : 1,
    ownerUserId: String(event.createdByUserId || ""),
    status: String(event.status || "Draft"),
    category: String(event.category || ""),
    startsAt,
    endsAt,
    manuallyEndedAt: parseCampusDateTime(event.manuallyEndedAt),
    ...registrationConfiguration,
    record: event
  };
}

function parseEventPageCursor(value) {
  if (typeof value !== "string" || value.length > 512) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    const createdAt = new Date(parsed.createdAt);
    if (!Number.isFinite(createdAt.getTime()) || typeof parsed.eventId !== "string" || !parsed.eventId) return null;
    return { createdAt, eventId: parsed.eventId };
  } catch {
    return null;
  }
}

function createEventPageCursor(record) {
  return Buffer.from(JSON.stringify({
    createdAt: new Date(record.createdAt).toISOString(),
    eventId: String(record.eventId)
  })).toString("base64url");
}

function isEventVisibleToFeed(event, viewerId, now = Date.now()) {
  const isOwnerDraft = Boolean(viewerId && event.status === "Draft" && String(event.createdByUserId || "") === String(viewerId));
  const endedAt = eventEndDate(event)?.getTime() ?? NaN;
  const isOwnerRecentEndedEvent = Boolean(viewerId
    && event.status !== "Cancelled"
    && String(event.createdByUserId || "") === String(viewerId)
    && Number.isFinite(endedAt)
    && endedAt <= now
    && now - endedAt <= 7 * 24 * 60 * 60_000);
  const cancelledAt = new Date(event.cancelledAt || "").getTime();
  const isOwnerRecentCancellation = Boolean(viewerId
    && event.status === "Cancelled"
    && String(event.createdByUserId || "") === String(viewerId)
    && Number.isFinite(cancelledAt)
    && now - cancelledAt <= 7 * 24 * 60 * 60_000);
  return isOwnerDraft
    || isOwnerRecentEndedEvent
    || isOwnerRecentCancellation
    || ["Published", "Live"].includes(event.status)
      && (isWithinEventDisplayWindow(event, now) || isPublicRecapVisible(event, now));
}

async function listStoredEvents(viewerId = "", onlyVisible = false, pageOptions = null, feedOnly = false) {
  if (!isMongoConnected()) {
    const database = readDatabase();
    const eventRegistrations = database.eventRegistrations || [];
    const registeredEventIds = new Set(eventRegistrations
      .filter((registration) => viewerId && String(registration.userId) === String(viewerId))
      .map((registration) => String(registration.eventId)));
    const facultyByUserId = new Map((database.users || [])
      .map((user) => [String(user.id), String(user.profile?.faculty || "").trim()])
      .filter(([, faculty]) => faculty));
    const localEvents = database.events.map((event) => {
      const eventWithRegistrationConfiguration = {
        ...event,
        ...normalizeStoredRegistrationConfiguration(event)
      };
      const requiresRegistration = registrationIsRequired(eventWithRegistrationConfiguration);
      const attendees = Array.isArray(event.attendeeUserIds)
        ? [...new Set(event.attendeeUserIds.map(String))].map((userId) => ({ userId }))
        : [];
      const eventWithRegistration = viewerId
        ? {
          ...eventWithRegistrationConfiguration,
          isRegistered: Boolean(requiresRegistration && registeredEventIds.has(String(event.id))),
          ...(requiresRegistration && String(event.createdByUserId || "") === String(viewerId)
            ? { registrationCount: eventRegistrations.filter((registration) => String(registration.eventId) === String(event.id)).length }
            : {})
        }
        : eventWithRegistrationConfiguration;
      return attendees.length
        ? {
          ...eventWithRegistration,
          turnoutBreakdown: buildFacultyTurnoutBreakdown(attendees, facultyByUserId)
        }
        : eventWithRegistration;
    });
    if (!pageOptions) return localEvents;
    const selected = localEvents
      .filter((event) => !pageOptions.category || pageOptions.category === "all" || event.category === pageOptions.category)
      .filter((event) => !onlyVisible || isEventVisibleToFeed(event, viewerId))
      .map((event) => ({
        event,
        createdAt: new Date(event.createdAt || event.updatedAt || 0),
        eventId: String(event.id)
      }))
      .sort((first, second) => second.createdAt.getTime() - first.createdAt.getTime()
        || second.eventId.localeCompare(first.eventId));
    const afterCursor = pageOptions.cursor
      ? selected.filter((item) => item.createdAt < pageOptions.cursor.createdAt
        || item.createdAt.getTime() === pageOptions.cursor.createdAt.getTime()
          && item.eventId.localeCompare(pageOptions.cursor.eventId) < 0)
      : selected;
    const page = afterCursor.slice(0, pageOptions.limit);
    return {
      events: page.map((item) => ({ ...item.event, revision: isValidEventRevision(item.event.revision) ? item.event.revision : 1 })),
      nextCursor: afterCursor.length > pageOptions.limit && page.length
        ? createEventPageCursor({ createdAt: page.at(-1).createdAt, eventId: page.at(-1).eventId })
        : null,
      hasMore: afterCursor.length > pageOptions.limit
    };
  }
  let filter = {};
  if (onlyVisible) {
    const now = Date.now();
    const visibleEventStart = new Date(now - (30 * 60_000));
    const recentOwnerHistoryStart = new Date(now - (7 * 24 * 60 * 60_000));
    const visibilityFilters = [
      {
        status: { $in: ["Published", "Live"] },
        startsAt: { $ne: null },
        endsAt: { $gt: visibleEventStart },
        $expr: { $gt: ["$endsAt", "$startsAt"] }
      },
      {
        status: { $in: ["Published", "Live"] },
        startsAt: { $gte: recentOwnerHistoryStart },
        endsAt: null,
        "record.endTime": { $in: [null, ""] }
      },
      {
        status: { $in: ["Published", "Live"] },
        endsAt: { $lte: new Date(now) },
        startsAt: { $ne: null },
        $expr: { $gt: ["$endsAt", "$startsAt"] },
        "record.recapPhotos.0": { $exists: true },
        "record.recapPublishedAt": { $gte: new Date(now - (30 * 60_000)).toISOString(), $lte: new Date(now).toISOString() }
      }
    ];
    if (viewerId) {
      visibilityFilters.push(
        { ownerUserId: String(viewerId), status: "Draft" },
        { ownerUserId: String(viewerId), status: { $ne: "Cancelled" }, startsAt: { $ne: null }, endsAt: { $gt: recentOwnerHistoryStart, $lte: new Date(now) }, $expr: { $gt: ["$endsAt", "$startsAt"] } },
        { ownerUserId: String(viewerId), status: { $ne: "Cancelled" }, startsAt: { $gte: recentOwnerHistoryStart, $lte: new Date(now) }, endsAt: null, "record.endTime": { $in: [null, ""] } },
        { ownerUserId: String(viewerId), status: "Cancelled", "record.cancelledAt": { $gte: recentOwnerHistoryStart.toISOString() } }
      );
    }
    filter = { $or: visibilityFilters };
  }
  let records;
  let pageResult = null;
  if (pageOptions) {
    const conditions = [filter];
    if (pageOptions.category && pageOptions.category !== "all") conditions.push({ category: pageOptions.category });
    if (pageOptions.cursor) {
      conditions.push({
        $or: [
          { createdAt: { $lt: pageOptions.cursor.createdAt } },
          { createdAt: pageOptions.cursor.createdAt, eventId: { $lt: pageOptions.cursor.eventId } }
        ]
      });
    }
    let query = EventRecord.find(conditions.length > 1 ? { $and: conditions } : filter)
      .sort({ createdAt: -1, eventId: -1 })
      .limit(pageOptions.limit + 1);
    if (feedOnly) query = query.select(FEED_EVENT_SELECT);
    const candidates = await query.lean().exec();
    const hasMore = candidates.length > pageOptions.limit;
    records = candidates.slice(0, pageOptions.limit);
    pageResult = {
      nextCursor: hasMore && records.length ? createEventPageCursor(records[records.length - 1]) : null,
      hasMore
    };
  } else {
    let query = EventRecord.find(filter);
    if (feedOnly) query = query.select(FEED_EVENT_SELECT);
    records = await query.lean().exec();
  }
  const events = records.map((item) => item.record && ({
    ...item.record,
    manuallyEndedAt: item.manuallyEndedAt || item.record.manuallyEndedAt || null,
    ...normalizeStoredRegistrationConfiguration({
      ...item.record,
      requiresRegistration: item.requiresRegistration
        ?? item.record.requiresRegistration
        ?? item.requiresCustomRegistration
        ?? item.record.requiresCustomRegistration,
      registrationFields: feedOnly ? [] : item.registrationFields ?? item.record.registrationFields
    }),
    revision: isValidEventRevision(item.revision) ? item.revision : isValidEventRevision(item.record.revision) ? item.record.revision : 1
  })).filter(Boolean);
  if (!events.length) return pageOptions
    ? { events: [], ...pageResult }
    : events;
  const eventIds = events.map((event) => String(event.id));
  const customEventRecords = records.filter((record) => (
    record.requiresRegistration
      ?? record.record?.requiresRegistration
      ?? record.requiresCustomRegistration
      ?? record.record?.requiresCustomRegistration
  ));
  const customRecordIds = customEventRecords.map((record) => record._id).filter(Boolean);
  const ownerCustomEventRecords = customEventRecords.filter((record) => (
    viewerId && String(record.ownerUserId || record.record?.createdByUserId || "") === String(viewerId)
  ));
  const ownerCustomRecordIds = ownerCustomEventRecords.map((record) => record._id).filter(Boolean);
  const [actions, registrations, registrationCounts] = await Promise.all([
    EngagementAction.find({ eventId: { $in: eventIds } })
      .select("eventId userId type faculty department")
      .lean()
      .exec(),
    viewerId && mongoose.isValidObjectId(viewerId) && customRecordIds.length
      ? EventRegistration.find({
        eventId: { $in: customRecordIds },
        userId: new mongoose.Types.ObjectId(viewerId)
      }).select("eventId").lean().exec()
      : Promise.resolve([]),
    !feedOnly && ownerCustomRecordIds.length
      ? EventRegistration.aggregate([
        { $match: { eventId: { $in: ownerCustomRecordIds } } },
        { $group: { _id: "$eventId", count: { $sum: 1 } } }
      ]).exec()
      : Promise.resolve([])
  ]);
  const eventIdByRecordId = new Map(customEventRecords.map((record) => [String(record._id), String(record.eventId)]));
  const registeredEventIds = new Set(registrations
    .map((registration) => eventIdByRecordId.get(String(registration.eventId)))
    .filter(Boolean));
  const eventIdByOwnerRecordId = new Map(ownerCustomEventRecords.map((record) => [String(record._id), String(record.eventId)]));
  const registrationCountsByEventId = new Map(registrationCounts.map((item) => [
    eventIdByOwnerRecordId.get(String(item._id)),
    item.count
  ]));
  const actionsByEvent = new Map();
  for (const action of actions) {
    if (!actionsByEvent.has(action.eventId)) actionsByEvent.set(action.eventId, []);
    actionsByEvent.get(action.eventId).push(action);
  }
  const attendees = actions.filter((action) => action.type === "rsvp");
  const attendeeUserIds = attendees
    .map((action) => String(action.userId || ""));
  const currentFacultyUserIds = [...new Set(attendeeUserIds)].filter((id) => mongoose.isValidObjectId(id));
  const facultyByUserId = new Map();
  if (currentFacultyUserIds.length) {
    const attendeeUsers = await User.find({ _id: { $in: currentFacultyUserIds } })
      .select("_id profile.faculty")
      .lean()
      .exec();
    for (const attendee of attendeeUsers) {
      const faculty = String(attendee.profile?.faculty || "").trim();
      if (faculty) facultyByUserId.set(String(attendee._id), faculty);
    }
  }
  const decoratedEvents = events.map((event) => {
    const eventActions = actionsByEvent.get(String(event.id)) || [];
    const matching = (type) => eventActions.filter((action) => action.type === type);
    const attendees = matching("rsvp");
    const hyped = matching("flame");
    const reminders = matching("reminder");
    return {
      ...event,
      rsvpCount: attendees.length,
      turnoutCount: attendees.length,
      flameCount: hyped.length,
      reminderCount: reminders.length,
      turnoutBreakdown: buildFacultyTurnoutBreakdown(attendees, facultyByUserId),
      attendeeUserIds: viewerId && attendees.some((action) => String(action.userId) === String(viewerId)) ? [String(viewerId)] : [],
      hypedUserIds: viewerId && hyped.some((action) => String(action.userId) === String(viewerId)) ? [String(viewerId)] : [],
      reminderUserIds: viewerId && reminders.some((action) => String(action.userId) === String(viewerId)) ? [String(viewerId)] : [],
      ...(viewerId ? { isRegistered: registeredEventIds.has(String(event.id)) } : {}),
      ...(registrationCountsByEventId.has(String(event.id))
        ? { registrationCount: registrationCountsByEventId.get(String(event.id)) }
        : {})
    };
  });
  return pageOptions
    ? { events: decoratedEvents, ...pageResult }
    : decoratedEvents;
}

async function getEventViewCounts(eventIds) {
  const ids = [...new Set((eventIds || []).map(String).filter(Boolean))];
  if (!ids.length) return new Map();
  if (!isMongoConnected()) {
    const database = readDatabase();
    const counts = new Map();
    const requestedIds = new Set(ids);
    for (const view of database.eventViews || []) {
      if (requestedIds.has(String(view.eventId))) {
        counts.set(String(view.eventId), (counts.get(String(view.eventId)) || 0) + 1);
      }
    }
    return counts;
  }
  const grouped = await EventView.aggregate([
    { $match: { eventId: { $in: ids } } },
    { $group: { _id: "$eventId", count: { $sum: 1 } } }
  ]).exec();
  return new Map(grouped.map((item) => [String(item._id), Number(item.count) || 0]));
}

async function decorateOwnerEventViews(events, viewerId) {
  if (!viewerId || !events.length) return events;
  const ownedEvents = events.filter((event) => String(event.createdByUserId || "") === String(viewerId));
  if (!ownedEvents.length) return events;
  const counts = await getEventViewCounts(ownedEvents.map((event) => event.id));
  return events.map((event) => String(event.createdByUserId || "") === String(viewerId)
    ? { ...event, viewCount: counts.get(String(event.id)) || 0 }
    : event);
}

async function decorateOwnerRecapDismissals(events, viewerId) {
  if (!viewerId || !events.length) return events;
  const ownedEvents = events.filter((event) => String(event.createdByUserId || "") === String(viewerId));
  if (!ownedEvents.length) return events;
  const eventIds = ownedEvents.map((event) => String(event.id));
  let dismissedIds;
  if (isMongoConnected()) {
    const dismissals = await RecapPromptDismissal.find({
      userId: String(viewerId),
      eventId: { $in: eventIds }
    }).select("eventId").lean().exec();
    dismissedIds = new Set(dismissals.map((item) => String(item.eventId)));
  } else {
    const dismissals = readDatabase().recapPromptDismissals || [];
    dismissedIds = new Set(dismissals
      .filter((item) => String(item.userId) === String(viewerId) && eventIds.includes(String(item.eventId)))
      .map((item) => String(item.eventId)));
  }
  return events.map((event) => String(event.createdByUserId || "") === String(viewerId)
    ? { ...event, recapPromptDismissed: dismissedIds.has(String(event.id)) }
    : event);
}

async function findStoredEvent(eventId) {
  if (!isMongoConnected()) {
    const event = readDatabase().events.find((item) => String(item.id) === String(eventId));
    return event ? { ...event, ...normalizeStoredRegistrationConfiguration(event) } : null;
  }
  const record = await EventRecord.findOne({ eventId: String(eventId) }).lean().exec();
  return record ? {
    ...record.record,
    requiresCustomRegistration: record.requiresCustomRegistration ?? record.record?.requiresCustomRegistration ?? false,
    ...normalizeStoredRegistrationConfiguration({
      ...record.record,
      requiresRegistration: record.requiresRegistration
        ?? record.record?.requiresRegistration
        ?? record.requiresCustomRegistration
        ?? record.record?.requiresCustomRegistration,
      registrationFields: record.registrationFields ?? record.record?.registrationFields
    })
  } : null;
}

function getIdempotentEventId(ownerUserId, clientRequestId) {
  return `event-${crypto.createHash("sha256").update(`${ownerUserId}:${clientRequestId}`).digest("hex")}`;
}

function getEventSubmissionFingerprint(payload) {
  const { allowSimilar, expectedRevision, ...submission } = payload || {};
  return crypto.createHash("sha256").update(JSON.stringify(submission)).digest("hex");
}

function createNotificationOutboxIntent(type, event, details = {}) {
  const version = details.version || event.updatedAt || event.createdAt || "initial";
  const outboxKey = details.outboxKey || `${type}:${event.id}:${version}`;
  return {
    outboxKey,
    eventId: String(event.id),
    type,
    payload: { event, ...details.payload }
  };
}

async function storeEvent(event, notificationIntents = [], { expectedRevision } = {}) {
  if (!isMongoConnected()) {
    const database = readDatabase();
    const index = database.events.findIndex((item) => String(item.id) === String(event.id));
    if (expectedRevision !== undefined) {
      const currentRevision = isValidEventRevision(database.events[index]?.revision) ? database.events[index].revision : 1;
      if (index < 0 || currentRevision !== expectedRevision) {
        const conflict = new Error("This event changed after you opened it. Reload the latest version before saving again.");
        conflict.code = "EVENT_VERSION_CONFLICT";
        conflict.currentRevision = currentRevision;
        throw conflict;
      }
    }
    event.revision = expectedRevision === undefined
      ? isValidEventRevision(event.revision) ? event.revision : 1
      : expectedRevision + 1;
    if (index < 0) database.events.push(event);
    else database.events[index] = event;
    if (notificationIntents.length) {
      database.notificationOutbox = Array.isArray(database.notificationOutbox) ? database.notificationOutbox : [];
      const knownKeys = new Set(database.notificationOutbox.map((item) => item.outboxKey));
      for (const intent of notificationIntents) {
        if (knownKeys.has(intent.outboxKey)) continue;
        database.notificationOutbox.push({
          ...intent,
          status: "pending",
          attempts: 0,
          nextAttemptAt: new Date().toISOString(),
          createdAt: new Date().toISOString()
        });
      }
    }
    writeDatabase(database);
    return event;
  }
  event.revision = expectedRevision === undefined
    ? isValidEventRevision(event.revision) ? event.revision : 1
    : expectedRevision + 1;
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const eventFilter = expectedRevision === undefined
        ? { eventId: String(event.id) }
        : {
          eventId: String(event.id),
          ...(expectedRevision === 1
            ? { $or: [{ revision: expectedRevision }, { revision: { $exists: false } }] }
            : { revision: expectedRevision })
        };
      const eventWrite = await EventRecord.updateOne(
        eventFilter,
        { $set: eventDocumentFromRecord(event) },
        { upsert: expectedRevision === undefined, session }
      ).exec();
      if (expectedRevision !== undefined && !eventWrite.matchedCount) {
        const conflict = new Error("This event changed after you opened it. Reload the latest version before saving again.");
        conflict.code = "EVENT_VERSION_CONFLICT";
        throw conflict;
      }
      if (notificationIntents.length) {
        await NotificationOutbox.bulkWrite(notificationIntents.map((intent) => ({
          updateOne: {
            filter: { outboxKey: intent.outboxKey },
            update: { $setOnInsert: { ...intent, status: "pending", attempts: 0, nextAttemptAt: new Date() } },
            upsert: true
          }
        })), { session, ordered: true });
      }
    });
  } finally {
    await session.endSession();
  }
  return event;
}

async function listStoredReports() {
  if (!isMongoConnected()) return readDatabase().eventReports || [];
  const records = await EventReport.find({}).lean().exec();
  return records.map((item) => item.record || {
    eventId: item.eventId,
    posterUserId: item.posterUserId,
    reporterIds: item.reporterIds || [],
    reports: item.reports || [],
    status: item.status || "collecting",
    createdAt: item.createdAt,
    updatedAt: item.updatedAt
  });
}

async function storeReport(reportCase) {
  if (!isMongoConnected()) {
    const database = readDatabase();
    const reports = database.eventReports || [];
    const index = reports.findIndex((item) => String(item.eventId) === String(reportCase.eventId));
    if (index < 0) reports.push(reportCase);
    else reports[index] = reportCase;
    database.eventReports = reports;
    writeDatabase(database);
    return reportCase;
  }
  await EventReport.updateOne({ eventId: String(reportCase.eventId) }, { $set: {
    eventId: String(reportCase.eventId),
    posterUserId: String(reportCase.posterUserId || ""),
    reporterIds: reportCase.reporterIds || [],
    reports: reportCase.reports || [],
    status: reportCase.status || "collecting",
    record: reportCase
  } }, { upsert: true }).exec();
  return reportCase;
}

async function deleteStoredEvent(eventId) {
  if (!isMongoConnected()) {
    const database = readDatabase();
    database.events = database.events.filter((item) => String(item.id) !== String(eventId));
    database.eventRegistrations = (database.eventRegistrations || []).filter((item) => String(item.eventId) !== String(eventId));
    database.eventReports = (database.eventReports || []).filter((item) => String(item.eventId) !== String(eventId));
    database.eventViews = (database.eventViews || []).filter((item) => String(item.eventId) !== String(eventId));
    const deletedMessageIds = new Set((database.eventChatMessages || [])
      .filter((item) => String(item.eventId) === String(eventId))
      .map((item) => String(item.messageId)));
    database.eventChatMessages = (database.eventChatMessages || []).filter((item) => String(item.eventId) !== String(eventId));
    database.eventChatReactions = (database.eventChatReactions || []).filter((item) => (
      String(item.eventId) !== String(eventId) && !deletedMessageIds.has(String(item.messageId))
    ));
    database.eventChatStates = (database.eventChatStates || []).filter((item) => String(item.eventId) !== String(eventId));
    database.recapPromptDismissals = (database.recapPromptDismissals || []).filter((item) => String(item.eventId) !== String(eventId));
    database.engagementActionIds = (database.engagementActionIds || []).filter((actionKey) => {
      const separator = String(actionKey).indexOf(":");
      return separator < 0 || String(actionKey).slice(0, separator) !== String(eventId);
    });
    writeDatabase(database);
    await cancelEventEndedRecapPrompts(eventId);
    return;
  }
  const eventRecord = await EventRecord.findOne({ eventId: String(eventId) }).select("_id").lean().exec();
  await Promise.all([
    EventRecord.deleteOne({ eventId: String(eventId) }).exec(),
    eventRecord ? EventRegistration.deleteMany({ eventId: eventRecord._id }).exec() : Promise.resolve(),
    EventReport.deleteOne({ eventId: String(eventId) }).exec(),
    EngagementAction.deleteMany({ eventId: String(eventId) }).exec(),
    EventView.deleteMany({ eventId: String(eventId) }).exec(),
    EventChatMessage.deleteMany({ eventId: String(eventId) }).exec(),
    EventChatReaction.deleteMany({ eventId: String(eventId) }).exec(),
    EventChatState.deleteOne({ eventId: String(eventId) }).exec(),
    RecapPromptDismissal.deleteMany({ eventId: String(eventId) }).exec(),
    cancelEventEndedRecapPrompts(eventId),
    NotificationJob.updateMany({
      eventId: String(eventId),
      status: { $in: ["pending", "processing"] }
    }, { $set: { status: "cancelled", leaseUntil: null } }).exec()
  ]);
}

async function deleteStoredEventsForOwner(ownerUserId) {
  const ownerId = String(ownerUserId);
  if (!isMongoConnected()) {
    const database = readDatabase();
    const ownedIds = new Set(database.events.filter((event) => String(event.createdByUserId || "") === ownerId).map((event) => String(event.id)));
    const authoredMessageIds = new Set((database.eventChatMessages || [])
      .filter((message) => String(message.authorUserId) === ownerId)
      .map((message) => String(message.messageId)));
    database.events = database.events.filter((event) => !ownedIds.has(String(event.id)));
    database.eventRegistrations = (database.eventRegistrations || []).filter((item) => !ownedIds.has(String(item.eventId)) && String(item.userId) !== ownerId);
    database.eventReports = (database.eventReports || []).filter((item) => !ownedIds.has(String(item.eventId)));
    database.notificationJobs = (database.notificationJobs || []).filter((item) => !ownedIds.has(String(item.eventId)));
    database.eventViews = (database.eventViews || []).filter((item) => !ownedIds.has(String(item.eventId)) && String(item.userId) !== ownerId);
    database.eventChatMessages = (database.eventChatMessages || []).filter((message) => (
      !ownedIds.has(String(message.eventId)) && String(message.authorUserId) !== ownerId
    ));
    database.eventChatReactions = (database.eventChatReactions || []).filter((reaction) => (
      !ownedIds.has(String(reaction.eventId))
      && String(reaction.userId) !== ownerId
      && !authoredMessageIds.has(String(reaction.messageId))
    ));
    for (const state of database.eventChatStates || []) {
      if (authoredMessageIds.has(String(state.pinnedMessageId))) state.pinnedMessageId = "";
    }
    database.eventChatStates = (database.eventChatStates || []).filter((state) => !ownedIds.has(String(state.eventId)));
    database.recapPromptDismissals = (database.recapPromptDismissals || []).filter((item) => !ownedIds.has(String(item.eventId)) && String(item.userId) !== ownerId);
    database.engagementActionIds = (database.engagementActionIds || []).filter((key) => {
      const separator = String(key).indexOf(":");
      return separator < 0 || !ownedIds.has(String(key).slice(0, separator));
    });
    writeDatabase(database);
    return;
  }
  const ownedRecords = await EventRecord.find({ ownerUserId }).select("eventId").lean().exec();
  const eventIds = ownedRecords.map((item) => item.eventId);
  const authoredMessages = await EventChatMessage.find({ authorUserId: ownerId }).select("messageId").lean().exec();
  const authoredMessageIds = authoredMessages.map((message) => String(message.messageId));
  const ownedEventDocuments = eventIds.length
    ? await EventRecord.find({ eventId: { $in: eventIds } }).select("_id").lean().exec()
    : [];
  const registrationFilters = [
    ...(mongoose.isValidObjectId(ownerId) ? [{ userId: new mongoose.Types.ObjectId(ownerId) }] : []),
    ...(ownedEventDocuments.length ? [{ eventId: { $in: ownedEventDocuments.map((item) => item._id) } }] : [])
  ];
  await Promise.all([
    eventIds.length ? EventRecord.deleteMany({ eventId: { $in: eventIds } }).exec() : Promise.resolve(),
    eventIds.length ? EventReport.deleteMany({ eventId: { $in: eventIds } }).exec() : Promise.resolve(),
    eventIds.length ? NotificationJob.deleteMany({ eventId: { $in: eventIds } }).exec() : Promise.resolve(),
    EventView.deleteMany({ $or: [
      { userId: ownerId },
      ...(eventIds.length ? [{ eventId: { $in: eventIds } }] : [])
    ] }).exec(),
    RecapPromptDismissal.deleteMany({ $or: [
      { userId: ownerId },
      ...(eventIds.length ? [{ eventId: { $in: eventIds } }] : [])
    ] }).exec(),
    EngagementAction.deleteMany({ $or: [
      { userId: ownerId },
      ...(eventIds.length ? [{ eventId: { $in: eventIds } }] : [])
    ] }).exec(),
    EventChatMessage.deleteMany({ $or: [
      { authorUserId: ownerId },
      ...(eventIds.length ? [{ eventId: { $in: eventIds } }] : [])
    ] }).exec(),
    EventChatReaction.deleteMany({ $or: [
      { userId: ownerId },
      ...(eventIds.length ? [{ eventId: { $in: eventIds } }] : []),
      ...(authoredMessageIds.length ? [{ messageId: { $in: authoredMessageIds } }] : [])
    ] }).exec(),
    eventIds.length ? EventChatState.deleteMany({ eventId: { $in: eventIds } }).exec() : Promise.resolve(),
    authoredMessageIds.length
      ? EventChatState.updateMany({ pinnedMessageId: { $in: authoredMessageIds } }, { $set: { pinnedMessageId: "" } }).exec()
      : Promise.resolve(),
    registrationFilters.length ? EventRegistration.deleteMany({ $or: registrationFilters }).exec() : Promise.resolve()
  ]);
}

function normalizeUser(user) {
  const profile = user.profile || { name: user.username };
  return {
    id: String(user._id || user.id),
    email: user.email,
    emailVerified: user.emailVerified === true,
    postingBanUntil: user.postingBanUntil ? new Date(user.postingBanUntil).toISOString() : null,
    username: user.username,
    hasPassword: Boolean(user.passwordHash),
    editableFields: {
      usernameChanges: Number(user.usernameChanges) || 0,
      facultyChanges: Number(user.facultyChanges) || 0
    },
    profile: {
      ...profile,
      picture: typeof profile.picture === "string" && !profile.picture.startsWith("data:image/") ? profile.picture : "",
      hasCompletedTour: profile.hasCompletedTour === true,
      notificationPreferences: normalizeNotificationPreferences(profile.notificationPreferences),
      notificationPreferencesOnboardingComplete: profile.notificationPreferencesOnboardingComplete === true
    }
  };
}

function createSession(user) {
  if (!JWT_SECRET) throw new Error("JWT_SECRET must be configured in production.");
  const safeUser = normalizeUser(user);
  return {
    token: jwt.sign({ sub: safeUser.id, username: safeUser.username, sessionVersion: user.sessionVersion || 0, tokenUse: "access" }, JWT_SECRET, { expiresIn: "15m" }),
    user: safeUser
  };
}

function sendSession(response, user, remember = false) {
  const session = createSession(user);
  const refreshToken = jwt.sign({
    sub: session.user.id,
    sessionVersion: user.sessionVersion || 0,
    persistent: remember,
    tokenUse: "refresh"
  }, JWT_SECRET, { expiresIn: remember ? "30d" : "7d" });
  response.cookie(REFRESH_COOKIE, refreshToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/api/auth",
    ...(remember ? { maxAge: REFRESH_TOKEN_MAX_AGE } : {})
  });
  return session;
}

async function advanceUserSessionVersion(user) {
  const userId = String(user._id || user.id);
  if (isMongoConnected()) {
    const updatedUser = await User.findByIdAndUpdate(userId, { $inc: { sessionVersion: 1 } }, { new: true }).exec();
    if (!updatedUser) throw new Error("The account could not be found while starting a new session.");
    user.sessionVersion = updatedUser.sessionVersion;
  } else {
    const database = readDatabase();
    const storedUser = database.users.find((item) => String(item.id) === userId);
    if (!storedUser) throw new Error("The account could not be found while starting a new session.");
    storedUser.sessionVersion = (Number(storedUser.sessionVersion) || 0) + 1;
    user.sessionVersion = storedUser.sessionVersion;
    writeDatabase(database);
  }

  if (realtimeServer) {
    const sessions = await realtimeServer.in(`user:${userId}`).fetchSockets();
    for (const socket of sessions) {
      if (socket.data.sessionVersion !== user.sessionVersion) {
        socket.emit("session-revoked", { reason: "signed-in-elsewhere" });
        socket.disconnect(true);
      }
    }
  }
}

function clearRefreshCookie(response) {
  response.clearCookie(REFRESH_COOKIE, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/api/auth"
  });
}

function getRefreshCookie(request) {
  const cookie = (request.get("cookie") || "").split(";").map((part) => part.trim())
    .find((part) => part.startsWith(`${REFRESH_COOKIE}=`));
  return cookie ? decodeURIComponent(cookie.slice(REFRESH_COOKIE.length + 1)) : "";
}

function refreshSessionIsPersistent(request) {
  try {
    const token = getRefreshCookie(request);
    const claims = token ? jwt.verify(token, JWT_SECRET) : null;
    return claims?.tokenUse === "refresh" && claims.persistent === true;
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) return false;
    throw error;
  }
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function createGmailOAuthClient(signal) {
  const clientId = String(process.env.GOOGLE_CLIENT_ID || "").trim();
  const clientSecret = String(process.env.GOOGLE_CLIENT_SECRET || "").trim();
  const refreshToken = String(process.env.GMAIL_REFRESH_TOKEN || "").trim();
  if (!clientId || !clientSecret || !refreshToken) return null;
  const clientOptions = {
    clientId,
    clientSecret,
    transporterOptions: { timeout: EMAIL_SEND_TIMEOUT_MS, signal }
  };
  const client = typeof app.locals.gmailOAuthClientFactory === "function"
    ? app.locals.gmailOAuthClientFactory(clientOptions)
    : new OAuth2Client(clientOptions);
  client.setCredentials({ refresh_token: refreshToken });
  return client;
}

function encodeMimeBody(value) {
  const encoded = Buffer.from(String(value), "utf8").toString("base64");
  return encoded.match(/.{1,76}/g)?.join("\r\n") || "";
}

function encodeMimeHeader(value) {
  return `=?UTF-8?B?${Buffer.from(String(value), "utf8").toString("base64")}?=`;
}

function isSafeEmailAddress(value) {
  return typeof value === "string"
    && !/[\s<>\r\n]/.test(value)
    && /^[^@]+@[^@]+\.[^@]+$/.test(value);
}

function buildRawEmail({ to, from, subject, text, html, replyTo }) {
  const boundary = `futapulse_${crypto.randomBytes(12).toString("hex")}`;
  const headers = [
    `To: ${to}`,
    `From: FUTApulse <${from}>`,
    `Subject: ${encodeMimeHeader(subject)}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`
  ];
  if (replyTo) headers.splice(2, 0, `Reply-To: ${replyTo}`);
  const mime = [
    ...headers,
    "",
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    encodeMimeBody(text),
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    encodeMimeBody(html),
    `--${boundary}--`,
    ""
  ].join("\r\n");
  return Buffer.from(mime, "utf8").toString("base64url");
}

function safeProviderError(error) {
  const details = getGmailProviderDetails(error);
  let message = details.message
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]")
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]");
  for (const secret of [process.env.GOOGLE_CLIENT_SECRET, process.env.GMAIL_REFRESH_TOKEN]) {
    if (secret && secret.length > 4) message = message.replaceAll(secret, "[redacted]");
  }
  return {
    name: String(error?.name || "Error").slice(0, 80),
    code: details.code,
    reason: details.reason,
    statusCode: details.statusCode,
    message: message.slice(0, 300)
  };
}

function getGmailProviderDetails(error) {
  const providerError = error?.response?.data?.error
    || error?.cause?.response?.data?.error
    || error?.providerError
    || null;
  const providerErrors = Array.isArray(providerError?.errors) ? providerError.errors : [];
  return {
    statusCode: Number.isInteger(error?.statusCode)
      ? error.statusCode
      : Number.isInteger(error?.response?.status)
        ? error.response.status
        : Number.isInteger(error?.cause?.response?.status) ? error.cause.response.status : null,
    code: String(typeof providerError === "string"
      ? providerError
      : providerError?.status || providerError?.code || error?.code || "").slice(0, 80),
    reason: String(providerErrors[0]?.reason || error?.providerReason || "").slice(0, 80),
    message: String(providerError?.message
      || providerError?.error_description
      || error?.message
      || "No provider message.").slice(0, 500)
  };
}

function gmailDeliveryErrorMessage(error) {
  const details = getGmailProviderDetails(error);
  const code = details.code.toLowerCase();
  const reason = details.reason.toLowerCase();
  if (code === "invalid_grant" || /invalid_grant/i.test(details.message)) {
    return "Google rejected GMAIL_REFRESH_TOKEN (invalid_grant). Re-authorize the sender account with the gmail.send scope and replace the refresh token in Render.";
  }
  if (reason === "accessnotconfigured" || code === "accessnotconfigured") {
    return "Gmail API is not enabled for the Google Cloud project used by GOOGLE_CLIENT_ID. Enable Gmail API in that same project and redeploy.";
  }
  if (reason === "insufficientpermissions" || code === "insufficientpermissions") {
    return "The Gmail authorization lacks the gmail.send permission. Create a new refresh token for https://www.googleapis.com/auth/gmail.send and update Render.";
  }
  if (reason === "domainpolicy" || code === "domainpolicy") {
    return "The sender account's Google Workspace policy blocks Gmail API access. Use an allowed sender account or ask its administrator to permit Gmail API.";
  }
  if (details.statusCode === 401) {
    return "Google rejected the Gmail access token. Re-authorize the sender account and update GMAIL_REFRESH_TOKEN in Render.";
  }
  if (details.statusCode === 429 || details.statusCode === 403 && /rate|limit/i.test(`${code} ${reason} ${details.message}`)) {
    return "Gmail has temporarily limited this sender or project. Check Gmail sending limits and Google API quotas before retrying.";
  }
  if (details.statusCode) {
    return `Gmail API rejected the verification email (HTTP ${details.statusCode}). Check Render logs for the sanitized Google error details.`;
  }
  return "Gmail API email delivery failed or timed out. Check the OAuth refresh token, Gmail API access, and sender-account configuration.";
}

function isEmailDeliveryConfigured() {
  const sender = String(process.env.GMAIL_SENDER_EMAIL || "").trim();
  return typeof app.locals.emailSender === "function"
    || Boolean(
      String(process.env.GOOGLE_CLIENT_ID || "").trim()
      && String(process.env.GOOGLE_CLIENT_SECRET || "").trim()
      && String(process.env.GMAIL_REFRESH_TOKEN || "").trim()
      && isSafeEmailAddress(sender)
    );
}

async function deliverEmail({ to, subject, text, replyTo }) {
  if (typeof app.locals.emailSender === "function") {
    await app.locals.emailSender({ to, subject, text });
    return;
  }

  const toEmail = String(to || "").trim();
  const replyToEmail = replyTo ? String(replyTo).trim() : "";
  if (!isSafeEmailAddress(toEmail) || !subject || !text || (replyTo && !isSafeEmailAddress(replyToEmail))) {
    throw new Error("Email delivery requires a recipient, subject, and message.");
  }

  const from = String(process.env.GMAIL_SENDER_EMAIL || "").trim();
  if (!isEmailDeliveryConfigured()) {
    const error = new Error("Email delivery is not configured. Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GMAIL_REFRESH_TOKEN, and a valid GMAIL_SENDER_EMAIL on the server.");
    error.code = "EMAIL_NOT_CONFIGURED";
    throw error;
  }
  try {
    const timeoutSignal = AbortSignal.timeout(EMAIL_SEND_TIMEOUT_MS);
    const oauthClient = createGmailOAuthClient(timeoutSignal);
    const tokenResult = await oauthClient.getAccessToken();
    const accessToken = typeof tokenResult === "string" ? tokenResult : tokenResult?.token;
    if (!accessToken) {
      const error = new Error("Google OAuth did not return a Gmail API access token.");
      error.code = "EMAIL_DELIVERY_FAILED";
      throw error;
    }
    const html = `<div style="font-family:Arial,sans-serif;line-height:1.6;color:#172033"><p>${escapeHtml(text).replace(/\r?\n/g, "<br>")}</p></div>`;
    const fetcher = app.locals.gmailApiFetch || fetch;
    const response = await fetcher("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ raw: buildRawEmail({ to: toEmail, from, subject, text, html, replyTo: replyToEmail }) }),
      signal: timeoutSignal
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const providerError = result.error || {};
      const error = new Error(providerError.message || `Gmail API rejected the message (${response.status}).`);
      error.code = "EMAIL_DELIVERY_FAILED";
      error.statusCode = response.status;
      error.providerError = providerError;
      throw error;
    }
    if (!result.id) {
      const error = new Error("Gmail API did not confirm that the message was accepted.");
      error.code = "EMAIL_DELIVERY_FAILED";
      throw error;
    }
  } catch (cause) {
    console.error("Gmail API email delivery failed.", safeProviderError(cause?.cause || cause));
    if (cause && cause.code === "EMAIL_DELIVERY_FAILED") {
      const error = new Error(gmailDeliveryErrorMessage(cause));
      error.code = "EMAIL_DELIVERY_FAILED";
      error.statusCode = cause.statusCode;
      throw error;
    }
    const error = new Error(gmailDeliveryErrorMessage(cause), { cause });
    error.code = "EMAIL_DELIVERY_FAILED";
    throw error;
  }
}

function isTransientEmailDeliveryError(error) {
  const statusCode = Number(error?.statusCode || error?.response?.status);
  if ([408, 425, 429].includes(statusCode) || statusCode >= 500 && statusCode <= 599) return true;

  const transientCodes = new Set([
    "ECONNRESET",
    "ETIMEDOUT",
    "EAI_AGAIN",
    "ECONNREFUSED",
    "EPIPE",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_SOCKET"
  ]);
  for (let current = error; current; current = current.cause) {
    if (transientCodes.has(current.code) || current.name === "AbortError" || current.name === "TimeoutError" || current instanceof TypeError) {
      return true;
    }
  }
  return false;
}

async function deliverEmailWithRetry(message) {
  for (let attempt = 1; attempt <= EMAIL_DELIVERY_MAX_ATTEMPTS; attempt += 1) {
    try {
      await deliverEmail(message);
      return;
    } catch (error) {
      if (attempt === EMAIL_DELIVERY_MAX_ATTEMPTS || !isTransientEmailDeliveryError(error)) throw error;
      const delayMs = EMAIL_DELIVERY_INITIAL_BACKOFF_MS * (2 ** (attempt - 1));
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

async function saveEmailChallenge({ email, purpose, codeHash, expiresAt, payload = {} }) {
  if (isMongoConnected()) {
    await EmailChallenge.findOneAndUpdate(
      { email, purpose },
      { email, purpose, codeHash, expiresAt, payload, attempts: 0 },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).exec();
    return;
  }
  const database = readDatabase();
  const challenges = Array.isArray(database.emailChallenges) ? database.emailChallenges : [];
  database.emailChallenges = challenges.filter((item) => item.email !== email || item.purpose !== purpose);
  database.emailChallenges.push({
    id: crypto.randomUUID(),
    email,
    purpose,
    codeHash,
    expiresAt: expiresAt.toISOString(),
    attempts: 0,
    payload
  });
  writeDatabase(database);
}

async function findEmailChallenge(email, purpose) {
  if (isMongoConnected()) {
    return EmailChallenge.findOne({ email, purpose, expiresAt: { $gt: new Date() } }).exec();
  }
  return (readDatabase().emailChallenges || []).find((item) =>
    item.email === email && item.purpose === purpose && new Date(item.expiresAt).getTime() > Date.now()
  ) || null;
}

async function updateEmailChallenge(challenge, update) {
  if (isMongoConnected()) {
    Object.assign(challenge, update);
    await challenge.save();
    return;
  }
  const database = readDatabase();
  const index = (database.emailChallenges || []).findIndex((item) => item.id === challenge.id);
  if (index < 0) return;
  database.emailChallenges[index] = { ...database.emailChallenges[index], ...update };
  writeDatabase(database);
}

async function deleteEmailChallenge(email, purpose) {
  if (isMongoConnected()) {
    await EmailChallenge.deleteOne({ email, purpose }).exec();
    return;
  }
  const database = readDatabase();
  database.emailChallenges = (database.emailChallenges || []).filter((item) => item.email !== email || item.purpose !== purpose);
  writeDatabase(database);
}

function hashVerificationCode(code) {
  return crypto.createHash("sha256").update(code).digest("hex");
}

async function issueEmailChallenge(email, purpose, payload = {}) {
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  await saveEmailChallenge({
    email,
    purpose,
    codeHash: hashVerificationCode(code),
    expiresAt: new Date(Date.now() + EMAIL_CHALLENGE_TTL),
    payload
  });
  try {
    const subject = purpose === "password-reset" ? "Reset your FUTApulse password"
      : purpose === "signup" ? "Verify your FUTApulse email"
        : purpose === "email-change" ? "Confirm your new FUTApulse email"
          : "FUTApulse feedback";
    await deliverEmailWithRetry({
      to: email,
      subject,
      text: `Your FUTApulse verification code is ${code}. It expires in 15 minutes. If you did not request this, you can ignore this email.`
    });
  } catch (error) {
    await deleteEmailChallenge(email, purpose);
    throw error;
  }
}

function isValidEmailCode(challenge, code) {
  if (!challenge || Number(challenge.attempts) >= 5 || !/^\d{6}$/.test(code)) return false;
  const suppliedHash = Buffer.from(hashVerificationCode(code), "hex");
  const expectedHash = Buffer.from(challenge.codeHash, "hex");
  return suppliedHash.length === expectedHash.length && crypto.timingSafeEqual(suppliedHash, expectedHash);
}

async function findUserByUsername(username) {
  const normalizedUsername = normalizeUsername(username);
  if (isMongoConnected()) {
    try {
      return await User.findOne({ username: normalizedUsername }).exec();
    } catch (error) {
      if (isMongoConnected()) throw error;
      console.warn(`MongoDB disconnected during username lookup; using local fallback: ${error.message}`);
    }
  }
  return readDatabase().users.find((user) => normalizeUsername(user.username) === normalizedUsername) || null;
}

async function findUserByEmail(email) {
  if (isMongoConnected()) {
    try {
      return await User.findOne({ email: email.toLowerCase() }).exec();
    } catch (error) {
      if (isMongoConnected()) throw error;
      console.warn(`MongoDB disconnected during email lookup; using local fallback: ${error.message}`);
    }
  }
  return readDatabase().users.find((user) => user.email === email.toLowerCase()) || null;
}

async function findUserByResetTokenHash(tokenHash) {
  if (isMongoConnected()) {
    try {
      return await User.findOne({
        passwordResetTokenHash: tokenHash,
        passwordResetExpires: { $gt: new Date() }
      }).exec();
    } catch (error) {
      if (isMongoConnected()) throw error;
      console.warn(`MongoDB disconnected during password reset lookup; using local fallback: ${error.message}`);
    }
  }
  return readDatabase().users.find((user) =>
    user.passwordResetTokenHash === tokenHash
    && new Date(user.passwordResetExpires).getTime() > Date.now()
  ) || null;
}

async function findMongoUserById(id) {
  // Local development accounts historically used UUIDs, while MongoDB's User
  // model uses ObjectIds. Old local access/refresh tokens can still contain a
  // UUID after the API is switched to Atlas; treat those tokens as expired
  // instead of letting Mongoose throw a CastError and return a 500.
  if (!mongoose.isValidObjectId(id)) return null;
  return User.findById(id).exec();
}

async function getAuthenticatedUser(request) {
  const authorization = request.get("authorization") || "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!token) return null;
  const claims = jwt.verify(token, JWT_SECRET);
  if (claims.tokenUse !== "access") return null;
  const user = isMongoConnected()
    ? await findMongoUserById(claims.sub)
    : readDatabase().users.find((item) => item.id === claims.sub) || null;
  if (!user || (claims.sessionVersion || 0) !== (user.sessionVersion || 0)) return null;
  return user;
}

async function createUser(user) {
  const normalizedUser = { ...user, username: normalizeUsername(user.username) };
  if (isMongoConnected()) {
    try {
      return await User.create(normalizedUser);
    } catch (error) {
      if (isMongoConnected() || error.code === 11000) throw error;
      console.warn(`MongoDB disconnected while saving an account; using local fallback: ${error.message}`);
    }
  }
  const database = readDatabase();
  const duplicateUsername = database.users.some((stored) => normalizeUsername(stored.username) === normalizedUser.username);
  const duplicateEmail = database.users.some((stored) => stored.email === normalizedUser.email);
  if (duplicateUsername || duplicateEmail) {
    const error = new Error("An account with that username or email already exists.");
    error.code = 11000;
    error.keyPattern = duplicateUsername ? { username: 1 } : { email: 1 };
    throw error;
  }
  const fallbackUser = { ...normalizedUser, id: crypto.randomUUID(), createdAt: new Date().toISOString() };
  database.users.push(fallbackUser);
  writeDatabase(database);
  return fallbackUser;
}

const GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v3/userinfo";

app.disable("x-powered-by");
app.set("trust proxy", 1);
app.set("etag", "weak");
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" }
}));
if (process.env.NODE_ENV === "production") app.use(morgan("combined"));
app.use(compression({ threshold: 1024 }));
app.use(cors({
  origin(origin, callback) {
    if (!origin || CORS_ORIGINS.includes(origin)) return callback(null, true);
    const error = new Error("This website is not allowed to access the FUTApulse API.");
    error.status = 403;
    return callback(error);
  },
  methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-FUTApulse-OAuth-Request", "If-None-Match", "If-Modified-Since", "Cache-Control"],
  credentials: true
}));
app.use(express.json({ limit: "4mb" }));

const authRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  store: new MongoAwareRateLimitStore(),
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many sign-in attempts. Please wait a few minutes and try again." }
});

function createAccountRateLimit({ limit, message }) {
  const limiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit,
    store: new MongoAwareRateLimitStore(),
    keyGenerator: (request) => request.rateLimitUserId
      ? `user:${request.rateLimitUserId}`
      : ipKeyGenerator(request.ip),
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: message }
  });
  return async (request, response, next) => {
    try {
      const user = await getAuthenticatedUser(request);
      if (user) {
        request.rateLimitUserId = String(user._id || user.id);
        request.rateLimitUser = user;
      }
    } catch (error) {
      if (!(error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError)) {
        return next(error);
      }
    }
    return limiter(request, response, next);
  };
}

const eventMutationRateLimit = createAccountRateLimit({
  limit: 120,
  message: "Too many event changes. Please wait before trying again."
});
const eventReportRateLimit = createAccountRateLimit({
  limit: 10,
  message: "Too many event reports. Please wait before reporting again."
});
const eventInteractionRateLimit = createAccountRateLimit({
  limit: 120,
  message: "Too many event interactions. Please wait before changing RSVPs, reminders, or hype again."
});
const recapUploadRateLimit = createAccountRateLimit({
  limit: 10,
  message: "Too many recap uploads. Please wait before uploading again."
});

app.get("/api/health", (request, response) => {
  const missingCloudinaryVariables = getMissingCloudinaryVariables();
  response.json({
    ok: true,
    service: "futapulse-api",
    database: databaseBackend === "mongodb" ? "mongodb" : "local-fallback",
    databaseConnected: isMongoConnected(),
    eventImageStorageConfigured: missingCloudinaryVariables.length === 0,
    socketRedisConfigured: Boolean(process.env.SOCKET_REDIS_URL),
    socketRedisConnected: socketRedisClients.length === 2 && socketRedisClients.every((client) => client.isReady),
    timestamp: new Date().toISOString()
  });
});

app.get("/api/ready", (request, response) => {
  response.set("Cache-Control", "no-store");
  const expectedSecret = process.env.CRON_SECRET_KEY || "";
  const providedSecret = request.get("x-cron-secret") || "";
  if (expectedSecret) {
    const expectedBuffer = Buffer.from(expectedSecret);
    const providedBuffer = Buffer.from(providedSecret);
    if (expectedBuffer.length !== providedBuffer.length || !crypto.timingSafeEqual(expectedBuffer, providedBuffer)) {
      return response.status(401).json({ error: "Health check request is unauthorized." });
    }
  }
  return response.status(200).json({ ok: true });
});

app.post("/api/media/signature", async (request, response) => {
  try {
    const user = await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Sign in before uploading media." });
    const type = String(request.body?.type || "");
    const eventId = typeof request.body?.eventId === "string" ? request.body.eventId.trim() : "";
    if (!["event-banner", "event-recap", "profile-photo"].includes(type)) {
      return response.status(400).json({ error: "Choose a supported image upload type." });
    }
    if (type === "event-recap") {
      if (!/^[a-zA-Z0-9_-]{1,160}$/.test(eventId)) {
        return response.status(400).json({ error: "The event identifier is invalid." });
      }
      if (!isMongoConnected()) {
        return response.status(503).json({ error: "Recap uploads require the shared MongoDB database." });
      }
      const event = await findStoredEvent(eventId);
      if (!event || !["Published", "Live"].includes(event.status)
        || String(event.createdByUserId || "") !== String(user._id || user.id)) {
        return response.status(403).json({ error: "Only the event organizer can upload recap photos." });
      }
      const eventEnd = eventEndDate(event);
      if (!eventEnd || eventEnd.getTime() > Date.now()
        || Date.now() - eventEnd.getTime() > 7 * 24 * 60 * 60_000) {
        return response.status(409).json({ error: "Recap photos can be uploaded after the event ends and for up to seven days." });
      }
    }
    if (!configureCloudinary()) {
      return response.status(503).json({
        error: `Cloudinary is not ready. Add the missing Render environment variable${getMissingCloudinaryVariables().length === 1 ? "" : "s"}: ${getMissingCloudinaryVariables().join(", ")}.`
      });
    }
    const upload = getCloudinaryUploadConfiguration(type, user._id || user.id, eventId);
    response.set("Cache-Control", "no-store");
    return response.json(upload);
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Session is no longer valid." });
    }
    console.error("Direct media upload signature could not be issued.", error);
    return response.status(500).json({ error: "Unable to prepare a secure image upload." });
  }
});

app.use("/api", (request, response, next) => {
  if (databaseBackend === "mongodb" && !isMongoConnected()) {
    return response.status(503).json({ error: "FUTApulse is temporarily disconnected from its cloud database. Please retry shortly." });
  }
  return next();
});

app.get("/api/config/google", (request, response) => {
  response.set("Cache-Control", "public, max-age=300, stale-while-revalidate=600");
  response.json({ configured: Boolean(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET), clientId: GOOGLE_CLIENT_ID || null });
});

app.get("/api/notifications/config", (request, response) => {
  response.set("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
  const recapUploadMissingVariables = getMissingCloudinaryVariables();
  const vapidConfiguration = getVapidConfiguration();
  let fcmConfigured = false;
  let fcmConfigurationError = "";
  try {
    getFirebaseConfiguration();
    fcmConfigured = true;
  } catch (error) {
    fcmConfigurationError = error.message;
  }
  response.json({
    durableSchedulingAvailable: isMongoConnected(),
    webPushConfigured: vapidConfiguration.valid,
    webPushPublicKey: vapidConfiguration.valid ? process.env.WEB_PUSH_PUBLIC_KEY.trim() : null,
    webPushConfigurationError: vapidConfiguration.valid ? "" : vapidConfiguration.error,
    fcmConfigured,
    fcmConfigurationError,
    eventImageStorageConfigured: recapUploadMissingVariables.length === 0,
    eventImageStorageMissingVariables: recapUploadMissingVariables,
    recapUploadConfigured: recapUploadMissingVariables.length === 0,
    recapUploadMissingVariables
  });
});

app.post("/api/internal/notifications/dead-letter/:id/replay", async (request, response) => {
  const expectedSecret = process.env.CRON_SECRET_KEY || "";
  const providedSecret = request.get("x-cron-secret") || "";
  if (!expectedSecret) return response.status(503).json({ error: "Background notification trigger is not configured." });
  const expectedBuffer = Buffer.from(expectedSecret);
  const providedBuffer = Buffer.from(providedSecret);
  if (expectedBuffer.length !== providedBuffer.length || !crypto.timingSafeEqual(expectedBuffer, providedBuffer)) {
    return response.status(401).json({ error: "Background notification trigger is unauthorized." });
  }
  if (!/^[a-f0-9]{24}$/i.test(request.params.id)) {
    return response.status(400).json({ error: "Dead-letter ID is invalid." });
  }
  if (!isMongoConnected()) return response.status(503).json({ error: "Dead-letter replay requires the MongoDB queue." });

  const session = await mongoose.startSession();
  try {
    let replayed = false;
    await session.withTransaction(async () => {
      const deadLetter = await NotificationDeadLetter.findById(request.params.id).session(session).exec();
      if (!deadLetter) return;
      const replayedJob = await NotificationJob.findOneAndUpdate({
        _id: deadLetter.sourceJobId,
        status: { $in: ["failed", "undeliverable"] }
      }, {
        $set: {
          status: "pending",
          attempts: 0,
          deliveredDeviceKeys: [],
          socketDelivered: false,
          deactivatedDeviceCount: 0,
          leaseToken: "",
          nextAttemptAt: new Date(),
          leaseUntil: null,
          processingStartedAt: null,
          completedAt: null,
          sentAt: null,
          lastError: ""
        }
      }, { new: true, session }).exec();
      if (!replayedJob) throw Object.assign(new Error("This dead-letter entry no longer has a replayable failed job."), { code: "DEAD_LETTER_NOT_REPLAYABLE" });
      deadLetter.replayedAt = new Date();
      deadLetter.replayCount = Number(deadLetter.replayCount || 0) + 1;
      await deadLetter.save({ session });
      replayed = true;
    });
    if (!replayed) return response.status(404).json({ error: "Dead-letter entry was not found." });
    console.info(`Notification dead-letter ${request.params.id} was replayed.`);
    return response.json({ replayed: true });
  } catch (error) {
    if (error.code === "DEAD_LETTER_NOT_REPLAYABLE") return response.status(409).json({ error: error.message });
    console.error("Notification dead-letter replay failed.", error);
    return response.status(500).json({ error: "Unable to replay this notification." });
  } finally {
    await session.endSession();
  }
});

app.post("/api/internal/notifications/worker", async (request, response) => {
  const expectedSecret = process.env.CRON_SECRET_KEY || "";
  const providedSecret = request.get("x-cron-secret") || "";
  if (!expectedSecret) {
    return response.status(503).json({ error: "Background notification trigger is not configured." });
  }
  const expectedBuffer = Buffer.from(expectedSecret);
  const providedBuffer = Buffer.from(providedSecret);
  if (expectedBuffer.length !== providedBuffer.length || !crypto.timingSafeEqual(expectedBuffer, providedBuffer)) {
    return response.status(401).json({ error: "Background notification trigger is unauthorized." });
  }
  if (!isMongoConnected()) {
    return response.status(503).json({ error: "Durable notification scheduling requires the MongoDB queue." });
  }

  const requestedLimit = Number(request.body?.limit);
  const limit = Number.isInteger(requestedLimit) && requestedLimit > 0
    ? Math.min(requestedLimit, 50)
    : 20;
  try {
    const result = await runNotificationWorker({ limit });
    if (result.failed > 0 || result.outboxFailed > 0) {
      return response.status(502).json({ ok: false, ...result, error: "One or more notification jobs exhausted their delivery retries." });
    }
    if (result.cleanupFailed) {
      return response.status(502).json({ ok: false, ...result, error: "Notifications were processed, but stale notification cleanup failed." });
    }
    return response.json({ ok: true, ...result });
  } catch (error) {
    console.error("Background notification trigger failed.", error);
    return response.status(500).json({ error: "Unable to process due notifications." });
  }
});

app.get("/api/notifications/status", async (request, response) => {
  try {
    const user = await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Authentication required." });
    const requestedPlatform = String(request.query.platform || "");
    if (!["web", "fcm"].includes(requestedPlatform)) {
      return response.status(400).json({ error: "Notification platform must be web or fcm." });
    }
    const userId = String(user._id || user.id);
    const vapidConfiguration = requestedPlatform === "web" ? getVapidConfiguration() : null;
    let fcmConfigured = false;
    let fcmConfigurationError = "";
    if (requestedPlatform === "fcm") {
      try {
        getFirebaseConfiguration();
        fcmConfigured = true;
      } catch (error) {
        fcmConfigurationError = error.message;
      }
    }
    const pushConfigured = requestedPlatform === "web" ? vapidConfiguration.valid : fcmConfigured;
    const requestedDeviceKey = String(request.query.deviceKey || "");
    if (requestedDeviceKey && !/^[a-f0-9]{64}$/.test(requestedDeviceKey)) {
      return response.status(400).json({ error: "Device key must be a SHA-256 hex digest." });
    }
    const deviceRegistered = requestedDeviceKey
      ? isMongoConnected()
        ? Boolean(await PushDevice.exists({
          userId,
          deviceKey: requestedDeviceKey,
          platform: requestedPlatform,
          enabled: true
        }))
        : (readDatabase().pushDevices || []).some((device) =>
          String(device.userId) === userId
          && device.deviceKey === requestedDeviceKey
          && device.platform === requestedPlatform
          && device.enabled === true
        )
      : false;
    return response.json({
      durableSchedulingAvailable: isMongoConnected(),
      pushConfigured,
      pushConfigurationError: pushConfigured ? "" : requestedPlatform === "web" ? vapidConfiguration.error : fcmConfigurationError,
      deviceRegistered
    });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Session is no longer valid." });
    }
    console.error("Notification delivery status could not be loaded.", error);
    return response.status(500).json({ error: "Unable to check notification delivery status." });
  }
});

app.post("/api/notifications/devices/web", async (request, response) => {
  let authenticatedUserId = "";
  try {
    if (process.env.NODE_ENV === "production"
      && normalizeConfiguredOrigin(request.get("origin") || "") !== CANONICAL_FRONTEND_URL) {
      return response.status(403).json({ error: "Web push can only be registered from the FUTApulse custom domain." });
    }
    const user = await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Authentication required." });
    authenticatedUserId = String(user._id || user.id);
    const subscription = request.body?.subscription;
    const endpoint = typeof subscription?.endpoint === "string" ? subscription.endpoint : "";
    let endpointUrl;
    try {
      endpointUrl = new URL(endpoint);
    } catch {
      return response.status(400).json({ error: "A valid browser push subscription is required." });
    }
    if (!isAllowedWebPushEndpoint(endpointUrl.toString())
      || typeof subscription?.keys?.p256dh !== "string"
      || typeof subscription?.keys?.auth !== "string") {
      return response.status(400).json({ error: "The browser push subscription is incomplete or uses an unsupported push service." });
    }
    const vapidConfiguration = getVapidConfiguration();
    if (!vapidConfiguration.valid) {
      return response.status(503).json({ error: `Web Push is not configured correctly: ${vapidConfiguration.error}` });
    }
    const deviceKey = crypto.createHash("sha256").update(endpoint).digest("hex");
    if (isMongoConnected()) {
      await PushDevice.findOneAndUpdate(
        { deviceKey },
        { $set: {
          userId: authenticatedUserId,
          platform: "web",
          endpoint,
          subscription,
          enabled: true
        } },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      ).exec();
    } else {
      const database = readDatabase();
      database.pushDevices = (database.pushDevices || []).filter((device) => device.deviceKey !== deviceKey);
      database.pushDevices.push({
        userId: authenticatedUserId,
        deviceKey,
        platform: "web",
        endpoint,
        subscription,
        enabled: true
      });
      writeDatabase(database);
    }
    return response.status(201).json({ registered: true });
  } catch (error) {
    if (error.code === 11000) {
      const subscription = request.body?.subscription;
      const endpoint = typeof subscription?.endpoint === "string" ? subscription.endpoint : "";
      const deviceKey = endpoint ? crypto.createHash("sha256").update(endpoint).digest("hex") : "";
      if (deviceKey && authenticatedUserId) {
        try {
          const reassigned = await PushDevice.updateOne({ deviceKey }, {
            $set: {
              userId: authenticatedUserId,
              platform: "web",
              endpoint,
              subscription,
              enabled: true
            }
          }).exec();
          if (reassigned.matchedCount > 0) return response.status(201).json({ registered: true });
        } catch (reassignmentError) {
          console.error("Concurrent Web Push device reassignment failed.", reassignmentError);
          return response.status(500).json({ error: "Unable to connect this browser to the signed-in account." });
        }
      }
      return response.status(409).json({ error: "This browser subscription could not be connected to the signed-in account. Please try again." });
    }
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) return response.status(401).json({ error: "Session is no longer valid." });
    console.error("Web push subscription registration failed.", error);
    return response.status(500).json({ error: "Unable to register this browser for notifications." });
  }
});

app.post("/api/notifications/devices/fcm", async (request, response) => {
  let authenticatedUserId = "";
  try {
    const user = await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Authentication required." });
    authenticatedUserId = String(user._id || user.id);
    const token = typeof request.body?.token === "string" ? request.body.token.trim() : "";
    if (token.length < 32 || token.length > 4096 || /\s/.test(token)) {
      return response.status(400).json({ error: "A valid Firebase registration token is required." });
    }
    try {
      getFirebaseConfiguration();
    } catch (error) {
      return response.status(503).json({ error: `FCM is not configured correctly: ${error.message}` });
    }
    const deviceKey = crypto.createHash("sha256").update(`fcm:${token}`).digest("hex");
    if (isMongoConnected()) {
      await PushDevice.findOneAndUpdate(
        { deviceKey },
        { $set: { userId: authenticatedUserId, platform: "fcm", token, endpoint: "", subscription: null, enabled: true } },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      ).exec();
    } else {
      const database = readDatabase();
      database.pushDevices = (database.pushDevices || []).filter((device) => device.deviceKey !== deviceKey);
      database.pushDevices.push({
        userId: authenticatedUserId,
        deviceKey,
        platform: "fcm",
        token,
        enabled: true
      });
      writeDatabase(database);
    }
    return response.status(201).json({ registered: true });
  } catch (error) {
    if (error.code === 11000) return response.status(409).json({ error: "This FCM device could not be connected to the signed-in account. Please try again." });
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) return response.status(401).json({ error: "Session is no longer valid." });
    console.error("FCM device registration failed.", error);
    return response.status(500).json({ error: "Unable to register this device for notifications." });
  }
});

app.delete("/api/notifications/devices/:deviceKey", async (request, response) => {
  try {
    const user = await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Authentication required." });
    const deviceFilter = {
      deviceKey: String(request.params.deviceKey),
      userId: String(user._id || user.id)
    };
    if (isMongoConnected()) {
      await PushDevice.updateOne(deviceFilter, { $set: { enabled: false } }).exec();
    } else {
      const database = readDatabase();
      database.pushDevices = (database.pushDevices || []).map((device) =>
        device.deviceKey === deviceFilter.deviceKey && String(device.userId) === deviceFilter.userId
          ? { ...device, enabled: false }
          : device
      );
      writeDatabase(database);
    }
    return response.json({ removed: true });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) return response.status(401).json({ error: "Session is no longer valid." });
    console.error("Push device removal failed.", error);
    return response.status(500).json({ error: "Unable to remove this notification device." });
  }
});

app.patch("/api/notifications/preferences", async (request, response) => {
  try {
    const user = await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Authentication required." });
    const submitted = request.body?.notificationPreferences;
    if (!submitted || typeof submitted !== "object" || Array.isArray(submitted)) {
      return response.status(400).json({ error: "Notification preferences must be an object." });
    }
    if (NOTIFICATION_CATEGORIES.some((category) => submitted[category] !== undefined && typeof submitted[category] !== "boolean")) {
      return response.status(400).json({ error: "Each category preference must be enabled or disabled." });
    }
    const notificationPreferences = {
      ...normalizeNotificationPreferences(user.profile?.notificationPreferences),
      ...Object.fromEntries(NOTIFICATION_CATEGORIES
        .filter((category) => typeof submitted[category] === "boolean")
        .map((category) => [category, submitted[category]]))
    };
    const profile = {
      ...(user.profile || { name: user.username }),
      notificationPreferences,
      notificationPreferencesOnboardingComplete: true
    };
    if (isMongoConnected()) {
      user.profile = profile;
      await user.save();
    } else {
      const database = readDatabase();
      const storedUser = database.users.find((item) => item.id === user.id);
      if (!storedUser) return response.status(401).json({ error: "Session is no longer valid." });
      storedUser.profile = profile;
      writeDatabase(database);
    }
    return response.json({ notificationPreferences, notificationPreferencesOnboardingComplete: true });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Session is no longer valid." });
    }
    console.error("Notification preferences update failed.", error);
    return response.status(500).json({ error: "Unable to save notification preferences right now." });
  }
});

app.post("/api/auth/username-availability", async (request, response) => {
  const displayName = typeof request.body?.username === "string" ? request.body.username.trim() : "";
  if (!isValidUsername(displayName)) {
    return response.status(400).json({
      valid: false,
      available: false,
      message: "Use 3â€“24 characters with at least one letter. Accents and letters from any language are supported."
    });
  }
  try {
    const existingUser = await findUserByUsername(normalizeUsername(displayName));
    return response.json({ valid: true, available: !existingUser });
  } catch (error) {
    console.error("Username availability check failed.", error);
    return response.status(503).json({ error: "Username availability could not be checked. Please retry." });
  }
});

app.get(["/api/auth/session", "/api/auth/verify"], async (request, response) => {
  try {
    const user = await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Session is no longer valid." });
    return response.json({ user: normalizeUser(user) });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Session is no longer valid." });
    }
    console.error("Session validation failed.", error);
    return response.status(500).json({ error: "Unable to validate the session." });
  }
});

app.post("/api/auth/refresh", async (request, response) => {
  const refreshToken = getRefreshCookie(request);
  if (!refreshToken) return response.status(401).json({ error: "No remembered session was found." });
  try {
    const claims = jwt.verify(refreshToken, JWT_SECRET);
    if (claims.tokenUse !== "refresh") return response.status(401).json({ error: "Session is no longer valid." });
    const user = isMongoConnected()
      ? await findMongoUserById(claims.sub)
      : readDatabase().users.find((item) => item.id === claims.sub) || null;
    if (!user || (claims.sessionVersion || 0) !== (user.sessionVersion || 0)) {
      clearRefreshCookie(response);
      return response.status(401).json({ error: "Session is no longer valid." });
    }
    const session = sendSession(response, user, claims.persistent === true);
    return response.json(session);
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      clearRefreshCookie(response);
      return response.status(401).json({ error: "Session is no longer valid." });
    }
    console.error("Session refresh failed.", error);
    return response.status(500).json({ error: "Unable to restore your session right now." });
  }
});

app.post("/api/auth/logout", (request, response) => {
  clearRefreshCookie(response);
  return response.json({ message: "You have been logged out." });
});

app.post("/api/profile/setup", async (request, response) => {
  try {
    const user = await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Authentication required." });
    const body = request.body || {};
    const faculty = typeof body.faculty === "string" ? body.faculty.trim() : "";
    const department = typeof body.department === "string" ? body.department.trim() : "";
    const level = typeof body.level === "string" ? body.level.trim() : "";
    const role = typeof body.role === "string" ? body.role.trim() : "explorer";
    const submittedName = typeof body.username === "string" ? body.username.trim() : "";
    const requestedUsername = normalizeUsername(submittedName || user.username);
    const displayName = typeof body.displayName === "string" && body.displayName.trim()
      ? body.displayName.trim()
      : submittedName || user.profile?.name || user.username;
    if (!isValidUsername(displayName) || !isValidUsername(requestedUsername)) {
      return response.status(400).json({ error: "Use 3â€“24 characters with at least one letter. Accents and letters from any language are supported." });
    }
    const usernameChanges = Number(user.usernameChanges) || 0;
    const usernameChanged = requestedUsername !== user.username;
    const profileAlreadyComplete = Boolean(user.profile?.faculty && user.profile?.department && user.profile?.level);
    const displayNameChanged = profileAlreadyComplete && displayName !== (user.profile?.name || user.username);
    const identityChanged = usernameChanged || displayNameChanged;
    if (identityChanged && usernameChanges >= 2) {
      return response.status(403).json({ error: "Your username has reached its two-change limit." });
    }
    if (usernameChanged) {
      const existingUsername = await findUserByUsername(requestedUsername);
      if (existingUsername && String(existingUsername._id || existingUsername.id) !== String(user._id || user.id)) {
        return response.status(409).json({ error: "That username is already taken." });
      }
    }
    const profile = {
      name: displayName,
      faculty,
      department,
      level,
      role: "explorer",
      picture: typeof body.picture === "string" ? body.picture : "",
      communityGuidelinesAcceptedAt: user.profile?.communityGuidelinesAcceptedAt || null,
      notificationPreferences: normalizeNotificationPreferences(user.profile?.notificationPreferences),
      notificationPreferencesOnboardingComplete: user.profile?.notificationPreferencesOnboardingComplete === true,
      hasCompletedTour: user.profile?.hasCompletedTour === true
    };
    if (!validateProfile(profile)) {
      return response.status(400).json({ error: "Complete your faculty, department, level, and role." });
    }

    if (isMongoConnected()) {
      user.profile = profile;
      if (usernameChanged) {
        user.username = requestedUsername;
      }
      if (identityChanged) user.usernameChanges = usernameChanges + 1;
      await user.save();
    } else {
      const database = readDatabase();
      const storedUser = database.users.find((item) => item.id === user.id);
      if (!storedUser) return response.status(401).json({ error: "Session is no longer valid." });
      storedUser.profile = profile;
      if (usernameChanged) {
        storedUser.username = requestedUsername;
      }
      if (identityChanged) storedUser.usernameChanges = usernameChanges + 1;
      writeDatabase(database);
    }
    return response.status(200).json({
      user: normalizeUser({
        ...user.toObject?.(),
        id: user.id,
        username: requestedUsername,
        usernameChanges: usernameChanges + Number(identityChanged),
        profile
      })
    });
  } catch (error) {
    if (error.code === 11000) return response.status(409).json({ error: "That username is already taken." });
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Session is no longer valid." });
    }
    console.error("Profile onboarding failed.", error);
    return response.status(500).json({ error: "Unable to save your profile right now." });
  }
});

app.patch("/api/auth/profile", async (request, response) => {
  try {
    const user = await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Authentication required." });
    const profile = request.body?.profile;
    if (!profile) {
      return response.status(400).json({ error: "Complete all required profile fields before saving." });
    }
    const submittedPicture = typeof profile.picture === "string" ? profile.picture.trim() : "";
    if (submittedPicture.length > 2048 || submittedPicture.startsWith("data:image/")) {
      return response.status(400).json({ error: "Profile photos must be uploaded to image storage before saving." });
    }
    if (submittedPicture) {
      try {
        if (new URL(submittedPicture).protocol !== "https:") throw new Error("not secure");
      } catch {
        return response.status(400).json({ error: "Profile photo URLs must use HTTPS." });
      }
    }
    const submittedName = typeof request.body?.username === "string"
      ? request.body.username.trim()
      : user.profile?.name || user.username;
    const requestedUsername = normalizeUsername(submittedName);
    const displayName = typeof profile.name === "string" && profile.name.trim()
      ? profile.name.trim()
      : submittedName;
    if (!isValidUsername(displayName) || !isValidUsername(requestedUsername)) {
      return response.status(400).json({ error: "Use 3â€“24 characters with at least one letter. Accents and letters from any language are supported." });
    }
    const profileWithUsername = { ...profile, name: displayName };
    if (!validateProfile(profileWithUsername)) {
      return response.status(400).json({ error: "Complete your faculty, department, level, and role before saving." });
    }
    const usernameChanges = Number(user.usernameChanges) || 0;
    const facultyChanges = Number(user.facultyChanges) || 0;
    const usernameChanged = requestedUsername !== user.username;
    const displayNameChanged = displayName !== (user.profile?.name || user.username);
    const identityChanged = usernameChanged || displayNameChanged;
    const facultyChanged = Boolean(user.profile?.faculty) && profileWithUsername.faculty.trim() !== user.profile.faculty;
    if (identityChanged && usernameChanges >= 2) {
      return response.status(403).json({ error: "Your username has reached its two-change limit." });
    }
    const replacingLegacySeetFaculty = user.profile?.faculty === "SEET"
      && profileWithUsername.faculty.trim() !== "SEET";
    if (facultyChanged && facultyChanges >= 2 && !replacingLegacySeetFaculty) {
      return response.status(403).json({ error: "Your faculty has reached its two-change limit." });
    }
    if (usernameChanged) {
      const existingUsername = await findUserByUsername(requestedUsername);
      if (existingUsername && String(existingUsername._id || existingUsername.id) !== String(user._id || user.id)) {
        return response.status(409).json({ error: "That username is already taken." });
      }
    }
    const savedProfile = {
      name: displayName,
      faculty: profileWithUsername.faculty.trim(),
      department: profileWithUsername.department.trim(),
      level: profileWithUsername.level.trim(),
      role: "explorer",
      picture: submittedPicture,
      communityGuidelinesAcceptedAt: user.profile?.communityGuidelinesAcceptedAt || null,
      notificationPreferences: normalizeNotificationPreferences(user.profile?.notificationPreferences),
      notificationPreferencesOnboardingComplete: user.profile?.notificationPreferencesOnboardingComplete === true,
      hasCompletedTour: user.profile?.hasCompletedTour === true
    };
    if (isMongoConnected()) {
      user.profile = savedProfile;
      if (usernameChanged) {
        user.username = requestedUsername;
      }
      if (identityChanged) user.usernameChanges = usernameChanges + 1;
      if (facultyChanged) user.facultyChanges = facultyChanges + 1;
      await user.save();
    } else {
      const database = readDatabase();
      const storedUser = database.users.find((item) => item.id === user.id);
      if (!storedUser) return response.status(401).json({ error: "Session is no longer valid." });
      storedUser.profile = savedProfile;
      if (usernameChanged) {
        storedUser.username = requestedUsername;
      }
      if (identityChanged) storedUser.usernameChanges = usernameChanges + 1;
      if (facultyChanged) storedUser.facultyChanges = facultyChanges + 1;
      writeDatabase(database);
    }
    return response.json({
      user: {
        id: String(user._id || user.id),
        email: user.email,
        username: requestedUsername,
        profile: savedProfile,
        editableFields: {
          usernameChanges: usernameChanges + Number(identityChanged),
          facultyChanges: facultyChanges + Number(facultyChanged)
        }
      }
    });
  } catch (error) {
    if (error.code === 11000) return response.status(409).json({ error: "That username is already taken." });
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Session is no longer valid." });
    }
    console.error("Profile update failed.", error);
    return response.status(500).json({ error: "Unable to save the profile right now." });
  }
});

app.post("/api/auth/change-email", async (request, response) => {
  try {
    const user = await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Authentication required." });
    const email = typeof request.body?.email === "string" ? request.body.email.trim().toLowerCase() : "";
    const currentPassword = typeof request.body?.currentPassword === "string" ? request.body.currentPassword : "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return response.status(400).json({ error: "Enter a valid new email address." });
    }
    if (email === user.email) return response.status(400).json({ error: "That is already your account email." });
    if (user.passwordHash && !(await bcrypt.compare(currentPassword, user.passwordHash))) {
      return response.status(401).json({ error: "Your current password is incorrect." });
    }
    const existingUser = await findUserByEmail(email);
    if (existingUser && String(existingUser._id || existingUser.id) !== String(user._id || user.id)) {
      return response.status(409).json({ error: "An account with that email already exists." });
    }
    await issueEmailChallenge(email, "email-change", { userId: String(user._id || user.id) });
    return response.status(202).json({ message: "A verification code was sent to your new email. Confirm it to update your account email." });
  } catch (error) {
    if (error.code === 11000) return response.status(409).json({ error: "An account with that email already exists." });
    if (error.code === "EMAIL_NOT_CONFIGURED") return response.status(503).json({ error: error.message });
    if (error.code === "EMAIL_DELIVERY_FAILED") return response.status(502).json({ error: error.message });
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Session is no longer valid." });
    }
    console.error("Email verification request failed.", error);
    return response.status(500).json({ error: "Unable to send the email verification code right now." });
  }
});

app.post("/api/auth/change-email/confirm", async (request, response) => {
  try {
    const user = await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Authentication required." });
    const email = typeof request.body?.email === "string" ? request.body.email.trim().toLowerCase() : "";
    const code = typeof request.body?.code === "string" ? request.body.code.trim() : "";
    const challenge = await findEmailChallenge(email, "email-change");
    if (!challenge || challenge.payload?.userId !== String(user._id || user.id) || !isValidEmailCode(challenge, code)) {
      if (challenge) await updateEmailChallenge(challenge, { attempts: (Number(challenge.attempts) || 0) + 1 });
      return response.status(400).json({ error: "That email verification code is invalid or expired." });
    }
    const duplicate = await findUserByEmail(email);
    if (duplicate && String(duplicate._id || duplicate.id) !== String(user._id || user.id)) {
      return response.status(409).json({ error: "An account with that email already exists." });
    }
    user.email = email;
    user.emailVerified = true;
    user.sessionVersion = (user.sessionVersion || 0) + 1;
    if (isMongoConnected()) {
      await user.save();
    } else {
      const database = readDatabase();
      const storedUser = database.users.find((item) => item.id === user.id);
      if (!storedUser) return response.status(401).json({ error: "Session is no longer valid." });
      storedUser.email = email;
      storedUser.emailVerified = true;
      storedUser.sessionVersion = user.sessionVersion;
      writeDatabase(database);
    }
    await deleteEmailChallenge(email, "email-change");
    return response.json({ ...sendSession(response, user, refreshSessionIsPersistent(request)), message: "Email verified and updated successfully." });
  } catch (error) {
    if (error.code === 11000) return response.status(409).json({ error: "An account with that email already exists." });
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Session is no longer valid." });
    }
    console.error("Email change confirmation failed.", error);
    return response.status(500).json({ error: "Unable to update the email right now." });
  }
});

app.post("/api/auth/change-password", async (request, response) => {
  try {
    const user = await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Authentication required." });
    const currentPassword = typeof request.body?.currentPassword === "string" ? request.body.currentPassword : "";
    const newPassword = typeof request.body?.newPassword === "string" ? request.body.newPassword : "";
    if (!isValidNewPassword(newPassword)) {
      return response.status(400).json({ error: "Use more than 6 characters, at least one uppercase letter, and at least one number." });
    }
    if (user.passwordHash && !(await bcrypt.compare(currentPassword, user.passwordHash))) {
      return response.status(401).json({ error: "Your current password is incorrect." });
    }
    const passwordHash = await bcrypt.hash(newPassword, 12);
    if (isMongoConnected()) {
      user.passwordHash = passwordHash;
      user.sessionVersion = (user.sessionVersion || 0) + 1;
      await user.save();
    } else {
      const database = readDatabase();
      const storedUser = database.users.find((item) => item.id === user.id);
      if (!storedUser) return response.status(401).json({ error: "Session is no longer valid." });
      storedUser.passwordHash = passwordHash;
      storedUser.sessionVersion = (storedUser.sessionVersion || 0) + 1;
      user.sessionVersion = storedUser.sessionVersion;
      writeDatabase(database);
    }
    const remember = refreshSessionIsPersistent(request);
    return response.json({ ...sendSession(response, user, remember), message: "Password updated successfully." });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Session is no longer valid." });
    }
    console.error("Password change failed.", error);
    return response.status(500).json({ error: "Unable to change the password right now." });
  }
});

app.delete("/api/auth/account", async (request, response) => {
  try {
    const user = await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Authentication required." });
    const password = typeof request.body?.password === "string" ? request.body.password : "";
    const confirmation = typeof request.body?.confirmation === "string" ? request.body.confirmation : "";
    if (confirmation !== "DELETE") return response.status(400).json({ error: "Type DELETE to confirm account deletion." });
    if (user.passwordHash && !(await bcrypt.compare(password, user.passwordHash))) {
      return response.status(401).json({ error: "Your password is incorrect." });
    }
    await deleteStoredEventsForOwner(user._id || user.id);
    if (isMongoConnected()) {
      const userId = String(user._id || user.id);
      await Promise.all([
        PushDevice.deleteMany({ userId }).exec(),
        NotificationJob.deleteMany({ recipientUserId: userId }).exec()
      ]);
      await User.deleteOne({ _id: user._id }).exec();
    } else {
      const database = readDatabase();
      database.users = database.users.filter((item) => item.id !== user.id);
      database.profiles = database.profiles.filter((item) => item.userId !== user.id);
      database.pushDevices = (database.pushDevices || []).filter((item) => String(item.userId) !== String(user.id));
      database.notificationJobs = (database.notificationJobs || []).filter((item) => String(item.recipientUserId) !== String(user.id));
      database.engagementActions = (database.engagementActions || []).filter((item) => String(item.userId) !== String(user.id));
      writeDatabase(database);
    }
    clearRefreshCookie(response);
    return response.json({ message: "Your account has been deleted." });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Session is no longer valid." });
    }
    console.error("Account deletion failed.", error);
    return response.status(500).json({ error: "Unable to delete the account right now." });
  }
});

app.post("/api/auth/guidelines/accept", async (request, response) => {
  try {
    const user = await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Sign in before confirming the community guidelines." });
    const profile = { ...(user.profile || {}), communityGuidelinesAcceptedAt: new Date().toISOString() };
    if (!validateProfile(profile)) return response.status(403).json({ error: "Complete your campus profile first." });
    if (isMongoConnected()) {
      user.profile = profile;
      await user.save();
    } else {
      const database = readDatabase();
      const storedUser = database.users.find((item) => item.id === user.id);
      if (!storedUser) return response.status(401).json({ error: "Session is no longer valid." });
      storedUser.profile = profile;
      writeDatabase(database);
    }
    return response.json({ profile });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) return response.status(401).json({ error: "Your session is no longer valid. Sign in again." });
    console.error("Community guideline acknowledgment failed.", error);
    return response.status(500).json({ error: "Unable to save your guideline acknowledgment." });
  }
});

app.post("/api/auth/tour/complete", async (request, response) => {
  try {
    const user = await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Sign in before saving your tour progress." });
    const profile = { ...(user.profile || {}), hasCompletedTour: true };
    if (isMongoConnected()) {
      user.profile = profile;
      await user.save();
    } else {
      const database = readDatabase();
      const storedUser = database.users.find((item) => item.id === user.id);
      if (!storedUser) return response.status(401).json({ error: "Your session is no longer valid. Sign in again." });
      storedUser.profile = profile;
      writeDatabase(database);
    }
    return response.json({ hasCompletedTour: true });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) return response.status(401).json({ error: "Your session expired. Sign in again." });
    console.error("App tour completion could not be saved.", error);
    return response.status(500).json({ error: "Unable to save your onboarding progress right now." });
  }
});

app.post("/api/feedback", async (request, response) => {
  try {
    const user = await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Sign in before sending feedback." });
    const type = request.body?.type === "feature" ? "feature" : "bug";
    const category = typeof request.body?.category === "string" ? request.body.category.trim().slice(0, 80) : "";
    const description = typeof request.body?.description === "string" ? request.body.description.trim() : "";
    if (description.length < 5 || description.length > 2000) {
      return response.status(400).json({ error: "Feedback must contain between 5 and 2,000 characters." });
    }
    await deliverEmail({
      to: FEEDBACK_EMAIL,
      replyTo: user.email,
      subject: `FUTApulse ${type === "bug" ? "bug report" : "feature suggestion"} from ${user.username}`,
      text: [
        `Type: ${type}`,
        category ? `Category: ${category}` : "",
        `Account: ${user.username} (${user.email})`,
        "",
        description
      ].filter(Boolean).join("\n")
    });
    return response.status(202).json({ message: "Your feedback was emailed to the FUTApulse team. Thank you." });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Your session expired. Sign in again to send feedback." });
    }
    if (error.code === "EMAIL_NOT_CONFIGURED") return response.status(503).json({ error: error.message });
    console.error("Feedback email delivery failed.", error);
    return response.status(502).json({ error: "Feedback could not be emailed. Please retry when the mail service is available." });
  }
});

app.post("/api/auth/signup", authRateLimit, async (request, response) => {
  const body = request.body || {};
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const displayName = typeof body.username === "string" ? body.username.trim() : "";
  const username = normalizeUsername(displayName);
  const password = typeof body.password === "string" ? body.password : "";
  const remember = body.remember === true;
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return response.status(400).json({ error: "Enter a valid email address." });
  if (!isValidUsername(displayName)) return response.status(400).json({ error: "Use 3â€“24 characters with at least one letter. Accents and letters from any language are supported." });
  if (!isValidNewPassword(password)) return response.status(400).json({ error: "Use more than 6 characters, at least one uppercase letter, and at least one number." });

  try {
    if (await findUserByUsername(username)) return response.status(409).json({ error: "Username already taken." });
    if (await findUserByEmail(email)) return response.status(409).json({ error: "Email already registered." });
    const passwordHash = await bcrypt.hash(password, 12);
    await issueEmailChallenge(email, "signup", { username, displayName, passwordHash, remember });
    return response.status(202).json({ verificationRequired: true, message: "A verification code was sent to the email address. Enter it to finish creating your account." });
  } catch (error) {
    if (error.code === 11000) return response.status(409).json({ error: "That email or username is already registered." });
    if (error.code === "EMAIL_NOT_CONFIGURED") return response.status(503).json({ error: error.message });
    if (error.code === "EMAIL_DELIVERY_FAILED") return response.status(502).json({ error: error.message });
    console.error("Signup verification request failed.", error);
    return response.status(500).json({ error: "Unable to send the account verification code right now." });
  }
});

app.post("/api/auth/signup/verify", authRateLimit, async (request, response) => {
  const email = typeof request.body?.email === "string" ? request.body.email.trim().toLowerCase() : "";
  const code = typeof request.body?.code === "string" ? request.body.code.trim() : "";
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{6}$/.test(code)) {
    return response.status(400).json({ error: "Enter the email address and six-digit verification code." });
  }
  try {
    const challenge = await findEmailChallenge(email, "signup");
    if (!isValidEmailCode(challenge, code)) {
      if (challenge) await updateEmailChallenge(challenge, { attempts: (Number(challenge.attempts) || 0) + 1 });
      return response.status(400).json({ error: "That verification code is invalid, expired, or has used all attempts." });
    }
    if (await findUserByEmail(email)) {
      await deleteEmailChallenge(email, "signup");
      return response.status(409).json({ error: "An account already uses that email address. Try logging in." });
    }
    const { username, passwordHash, remember } = challenge.payload || {};
    const displayName = typeof challenge.payload?.displayName === "string"
      ? challenge.payload.displayName
      : username;
    if (!isValidUsername(username || "") || !isValidUsername(displayName || "") || !passwordHash) {
      await deleteEmailChallenge(email, "signup");
      return response.status(400).json({ error: "The signup request expired. Please create your account again." });
    }
    const user = await createUser({
      email,
      emailVerified: true,
      username,
      passwordHash,
      profile: { name: displayName, faculty: "", department: "", level: "", role: "explorer" }
    });
    await deleteEmailChallenge(email, "signup");
    return response.status(201).json(sendSession(response, user, remember === true));
  } catch (error) {
    if (error.code === 11000) {
      if (error.keyPattern?.username) return response.status(409).json({ error: "Username already taken." });
      if (error.keyPattern?.email) return response.status(409).json({ error: "Email already registered." });
      return response.status(409).json({ error: "Username or email already registered." });
    }
    console.error("Signup verification failed.", error);
    return response.status(500).json({ error: "Unable to verify and create the account right now." });
  }
});

app.post("/api/auth/login", authRateLimit, async (request, response) => {
  const body = request.body || {};
  const username = normalizeUsername(body.username);
  const password = typeof body.password === "string" ? body.password : "";
  const remember = body.remember === true;
  if (!username || !password) return response.status(400).json({ error: "Username and password are required." });
  if (password.length < 6) return response.status(400).json({ error: "Password must be at least 6 characters." });

  try {
    const user = await findUserByUsername(username);
    if (!user) {
      return response.status(404).json({ error: "No account was found with that username. Create an account to join FUTApulse." });
    }
    if (!user.passwordHash || !(await bcrypt.compare(password, user.passwordHash))) {
      return response.status(401).json({ error: "Incorrect password. Check your password and try again." });
    }
    await advanceUserSessionVersion(user);
    return response.json(sendSession(response, user, remember));
  } catch (error) {
    console.error("Login failed.", error);
    return response.status(500).json({ error: "Unable to sign in right now." });
  }
});

app.post("/api/auth/forgot-password", async (request, response) => {
  const email = typeof request.body?.email === "string" ? request.body.email.trim().toLowerCase() : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return response.status(400).json({ error: "Enter a valid email address." });
  }

  try {
    if (!isEmailDeliveryConfigured()) {
      return response.status(503).json({ error: "Password recovery email is not configured. Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GMAIL_REFRESH_TOKEN, and GMAIL_SENDER_EMAIL on the server." });
    }
    const user = await findUserByEmail(email);
    if (user) {
      await issueEmailChallenge(user.email, "password-reset", { userId: String(user._id || user.id) });
    }
    return response.json({ message: "If an account exists for that email, a password reset code has been sent to its registered email address." });
  } catch (error) {
    if (error.code === "EMAIL_DELIVERY_FAILED") return response.status(502).json({ error: error.message });
    console.error("Password recovery request failed.", error);
    return response.status(500).json({ error: "Unable to request password recovery right now." });
  }
});

app.post("/api/auth/password-reset/verify-code", async (request, response) => {
  const email = typeof request.body?.email === "string" ? request.body.email.trim().toLowerCase() : "";
  const code = typeof request.body?.code === "string" ? request.body.code.trim() : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{6}$/.test(code)) {
    return response.status(400).json({ error: "Enter a valid email address and six-digit reset code." });
  }

  try {
    const user = await findUserByEmail(email);
    const challenge = await findEmailChallenge(email, "password-reset");
    const valid = Boolean(user && challenge
      && challenge.payload?.userId === String(user._id || user.id)
      && isValidEmailCode(challenge, code));
    if (!valid && challenge && Number(challenge.attempts) < 5) {
      await updateEmailChallenge(challenge, { attempts: (Number(challenge.attempts) || 0) + 1 });
    }
    return response.json({
      valid,
      message: valid ? "Code confirmed. Choose a new password." : "That code is invalid, expired, or unavailable.",
    });
  } catch (error) {
    console.error("Password reset code verification failed.", error);
    return response.status(500).json({ error: "Unable to verify the reset code right now." });
  }
});

app.post("/api/auth/reset-password", async (request, response) => {
  const email = typeof request.body?.email === "string" ? request.body.email.trim().toLowerCase() : "";
  const code = typeof request.body?.code === "string" ? request.body.code.trim() : "";
  const password = typeof request.body?.password === "string" ? request.body.password : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{6}$/.test(code)) {
    return response.status(400).json({ error: "A valid registered email address and six-digit reset code are required." });
  }
  if (!isValidNewPassword(password)) {
    return response.status(400).json({ error: "Use more than 6 characters, at least one uppercase letter, and at least one number." });
  }

  try {
    const user = await findUserByEmail(email);
    const challenge = await findEmailChallenge(email, "password-reset");
    if (!user || !challenge || challenge.payload?.userId !== String(user._id || user.id) || !isValidEmailCode(challenge, code)) {
      if (challenge) await updateEmailChallenge(challenge, { attempts: (Number(challenge.attempts) || 0) + 1 });
      return response.status(400).json({ error: "That reset code is invalid, expired, or has used all attempts." });
    }
    const passwordHash = await bcrypt.hash(password, 12);
    if (isMongoConnected()) {
      user.passwordHash = passwordHash;
      user.emailVerified = true;
      user.sessionVersion = (user.sessionVersion || 0) + 1;
      await user.save();
    } else {
      const database = readDatabase();
      const storedUser = database.users.find((item) => item.id === user.id);
      if (!storedUser) return response.status(400).json({ error: "That reset token is invalid or has expired." });
      storedUser.passwordHash = passwordHash;
      storedUser.sessionVersion = (storedUser.sessionVersion || 0) + 1;
      writeDatabase(database);
    }
    await deleteEmailChallenge(email, "password-reset");
    clearRefreshCookie(response);
    return response.json({ message: "Password reset successfully. Sign in with your new password." });
  } catch (error) {
    console.error("Password reset failed.", error);
    return response.status(500).json({ error: "Unable to reset the password right now." });
  }
});

app.post("/api/auth/google", async (request, response) => {
  const body = request.body || {};
  try {
    if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return response.status(503).json({ error: "Google sign-in is not configured. Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to the server .env file." });
    let identity;
    let username;
    let displayName;
    const onboardingToken = typeof body.onboardingToken === "string" ? body.onboardingToken : "";
    if (onboardingToken) {
      const claims = jwt.verify(onboardingToken, JWT_SECRET);
      if (claims.tokenUse !== "google-onboarding") return response.status(401).json({ error: "Google sign-in session is no longer valid. Please start again." });
      identity = { email: claims.email, sub: claims.googleSubject, name: claims.name, picture: claims.picture };
      displayName = typeof body.username === "string" ? body.username.trim() : "";
      username = normalizeUsername(displayName);
    } else {
      const code = typeof body.code === "string" ? body.code : "";
      if (!code) return response.status(400).json({ error: "Google authorization code is required." });
      if (request.get("X-FUTApulse-OAuth-Request") !== "1") {
        return response.status(403).json({ error: "Google sign-in request could not be verified. Please restart sign-in." });
      }
      const redirectUri = getGooglePopupRedirectUri(request);
      if (request.get("origin") && body.origin && request.get("origin") !== body.origin) {
        return response.status(403).json({ error: "Google sign-in origin could not be verified. Please restart sign-in." });
      }
      if (!redirectUri) return response.status(403).json({ error: "Google sign-in was started from an app origin that this server does not allow." });
      const { tokens } = await googleOAuthClient.getToken({ code, redirect_uri: redirectUri });
      if (!tokens.id_token) return response.status(401).json({ error: "Google did not return a verifiable identity token." });
      const ticket = await googleOAuthClient.verifyIdToken({ idToken: tokens.id_token, audience: GOOGLE_CLIENT_ID });
      const payload = ticket.getPayload();
      if (!payload || payload.email_verified !== true || typeof payload.sub !== "string") {
        return response.status(401).json({ error: "Google must provide a verified email address." });
      }
      identity = {
        email: payload.email,
        sub: payload.sub,
        name: payload.name || "",
        picture: payload.picture || ""
      };
    }
    if (typeof identity.email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(identity.email)) {
      return response.status(401).json({ error: "Google did not provide a valid email address." });
    }
    const email = identity.email.toLowerCase();
    let user = await findUserByEmail(email);
    if (!user) {
      if (!onboardingToken) {
        const signupToken = jwt.sign({
          email,
          name: identity.name,
          picture: identity.picture,
          googleSubject: identity.sub,
          tokenUse: "google-onboarding"
        }, JWT_SECRET, { expiresIn: "10m" });
        return response.status(200).json({ usernameRequired: true, email, name: identity.name || "", signupToken });
      }
      if (!isValidUsername(displayName)) {
        return response.status(400).json({ error: "Use 3â€“24 characters with at least one letter. Accents and letters from any language are supported." });
      }
      if (await findUserByUsername(username)) return response.status(409).json({ error: "That username is already taken." });
      const password = typeof body.password === "string" ? body.password : "";
      if (!isValidNewPassword(password)) return response.status(400).json({ error: "Use more than 6 characters, at least one uppercase letter, and at least one number." });
      const passwordHash = await bcrypt.hash(password, 12);
      user = await createUser({
        email,
        username,
        passwordHash,
        emailVerified: true,
        googleSubject: identity.sub,
        profile: { name: displayName, picture: identity.picture, faculty: "", department: "", level: "", role: "explorer" }
      });
    }
    if (!user.passwordHash) {
      const passwordSetupToken = jwt.sign({
        sub: String(user._id || user.id),
        email,
        googleSubject: identity.sub,
        tokenUse: "google-password-setup"
      }, JWT_SECRET, { expiresIn: "10m" });
      return response.status(200).json({ passwordRequired: true, passwordSetupToken, email });
    }
    await advanceUserSessionVersion(user);
    return response.json(sendSession(response, user, body.remember === true));
  } catch (error) {
    if (error.code === 11000) {
      if (error.keyPattern?.username) return response.status(409).json({ error: "That username is already taken." });
      if (error.keyPattern?.email) return response.status(409).json({ error: "An account with that email already exists." });
      return response.status(409).json({ error: "That username or email is already registered." });
    }
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Google signup expired. Please continue with Google again." });
    }
    console.error("Google sign-in failed.", error);
    return response.status(500).json({ error: "Unable to complete Google sign-in right now." });
  }
});

app.post("/api/auth/google/password", async (request, response) => {
  const body = request.body || {};
  const token = typeof body.passwordSetupToken === "string" ? body.passwordSetupToken : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (!token) return response.status(400).json({ error: "Google password setup has expired. Start Google sign-in again." });
  if (!isValidNewPassword(password)) return response.status(400).json({ error: "Use more than 6 characters, at least one uppercase letter, and at least one number." });

  try {
    const claims = jwt.verify(token, JWT_SECRET);
    if (claims.tokenUse !== "google-password-setup" || !claims.sub || !claims.email || !claims.googleSubject) {
      return response.status(401).json({ error: "Google password setup is no longer valid. Start Google sign-in again." });
    }
    const user = isMongoConnected()
      ? await findMongoUserById(claims.sub)
      : readDatabase().users.find((item) => item.id === claims.sub) || null;
    if (!user || user.email !== claims.email || (user.googleSubject && user.googleSubject !== claims.googleSubject)) {
      return response.status(401).json({ error: "Google password setup is no longer valid. Start Google sign-in again." });
    }
    if (user.passwordHash) return response.status(409).json({ error: "This account already has a password. Sign in with it or use password recovery." });

    user.passwordHash = await bcrypt.hash(password, 12);
    user.googleSubject = claims.googleSubject;
    user.emailVerified = true;
    user.sessionVersion = (user.sessionVersion || 0) + 1;
    if (isMongoConnected()) {
      await user.save();
    } else {
      const database = readDatabase();
      const storedUser = database.users.find((item) => item.id === claims.sub);
      if (!storedUser) return response.status(401).json({ error: "Google password setup is no longer valid. Start Google sign-in again." });
      storedUser.passwordHash = user.passwordHash;
      storedUser.googleSubject = claims.googleSubject;
      storedUser.emailVerified = true;
      storedUser.sessionVersion = user.sessionVersion;
      writeDatabase(database);
    }
    return response.json(sendSession(response, user, body.remember === true));
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Google password setup expired. Start Google sign-in again." });
    }
    console.error("Google password setup failed.", error);
    return response.status(500).json({ error: "Unable to save the password right now." });
  }
});

function getEventChatWindow(event, userId = "", now = Date.now()) {
  const endTime = eventEndDate(event)?.getTime() ?? NaN;
  const organizerWindowEndsAt = endTime + EVENT_CHAT_RECAP_WINDOW_MS;
  const isOrganizer = Boolean(userId && String(event.createdByUserId || "") === String(userId));
  const isPublished = ["Published", "Live"].includes(event.status);
  const isWithinWindow = Number.isFinite(endTime) && now < organizerWindowEndsAt;
  const organizerOnly = Number.isFinite(endTime) && now >= endTime && isWithinWindow;
  const canPost = isPublished && isWithinWindow && (now < endTime || isOrganizer);
  return {
    canPost,
    isOrganizer,
    organizerOnly,
    readOnly: !isWithinWindow || !isPublished,
    endsAt: Number.isFinite(endTime) ? new Date(endTime).toISOString() : null,
    readOnlyAt: Number.isFinite(organizerWindowEndsAt) ? new Date(organizerWindowEndsAt).toISOString() : null
  };
}

function encodeEventChatCursor(message) {
  return Buffer.from(JSON.stringify({
    createdAt: new Date(message.createdAt).toISOString(),
    messageId: String(message.messageId)
  })).toString("base64url");
}

function parseEventChatCursor(value) {
  if (typeof value !== "string" || value.length > 512) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    const createdAt = new Date(parsed.createdAt);
    if (!Number.isFinite(createdAt.getTime()) || typeof parsed.messageId !== "string" || !parsed.messageId) return null;
    return { createdAt, messageId: parsed.messageId };
  } catch {
    return null;
  }
}

function encodeRegistrationCursor(registration) {
  return Buffer.from(JSON.stringify({
    createdAt: new Date(registration.createdAt).toISOString(),
    id: String(registration._id || registration.id)
  })).toString("base64url");
}

function parseRegistrationCursor(value) {
  if (typeof value !== "string" || value.length > 512) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    const createdAt = new Date(parsed.createdAt);
    if (!Number.isFinite(createdAt.getTime()) || typeof parsed.id !== "string" || !parsed.id) return null;
    return { createdAt, id: parsed.id };
  } catch {
    return null;
  }
}

async function getEventChatSummaries(eventIds) {
  const uniqueIds = [...new Set(eventIds.map(String).filter(Boolean))];
  const summaries = new Map(uniqueIds.map((eventId) => [eventId, {
    messageCount: 0,
    preview: "",
    isPinned: false,
    updatedAt: null
  }]));
  if (!uniqueIds.length) return summaries;

  if (isMongoConnected()) {
    const [groups, states] = await Promise.all([
      EventChatMessage.aggregate([
        { $match: { eventId: { $in: uniqueIds }, deletedAt: null } },
        { $sort: { createdAt: -1, messageId: -1 } },
        { $group: { _id: "$eventId", messageCount: { $sum: 1 }, latest: { $first: "$$ROOT" } } }
      ]).exec(),
      EventChatState.find({ eventId: { $in: uniqueIds } }).select("eventId pinnedMessageId").lean().exec()
    ]);
    const latestByEvent = new Map(groups.map((group) => [String(group._id), group]));
    const pinnedByEvent = new Map(states
      .filter((state) => state.pinnedMessageId)
      .map((state) => [String(state.eventId), String(state.pinnedMessageId)]));
    const pinnedIds = [...pinnedByEvent.values()];
    const pinnedMessages = pinnedIds.length
      ? await EventChatMessage.find({ messageId: { $in: pinnedIds }, deletedAt: null }).select("eventId messageId content createdAt").lean().exec()
      : [];
    const pinnedMessageByEvent = new Map(pinnedMessages.map((message) => [String(message.eventId), message]));
    for (const eventId of uniqueIds) {
      const group = latestByEvent.get(eventId);
      if (!group) continue;
      const pinned = pinnedMessageByEvent.get(eventId);
      const previewMessage = pinned || group.latest;
      summaries.set(eventId, {
        messageCount: group.messageCount,
        preview: String(previewMessage.content || "").slice(0, 180),
        isPinned: Boolean(pinned),
        updatedAt: new Date(group.latest.createdAt).toISOString()
      });
    }
    return summaries;
  }

  const database = readDatabase();
  const messages = database.eventChatMessages || [];
  const states = database.eventChatStates || [];
  for (const eventId of uniqueIds) {
    const eventMessages = messages
      .filter((message) => String(message.eventId) === eventId && !message.deletedAt)
      .sort((first, second) => new Date(second.createdAt).getTime() - new Date(first.createdAt).getTime()
        || String(second.messageId).localeCompare(String(first.messageId)));
    if (!eventMessages.length) continue;
    const pinnedId = states.find((state) => String(state.eventId) === eventId)?.pinnedMessageId;
    const pinned = eventMessages.find((message) => String(message.messageId) === String(pinnedId));
    const previewMessage = pinned || eventMessages[0];
    summaries.set(eventId, {
      messageCount: eventMessages.length,
      preview: String(previewMessage.content || "").slice(0, 180),
      isPinned: Boolean(pinned),
      updatedAt: eventMessages[0].createdAt
    });
  }
  return summaries;
}

async function getEventChatReactionSummary(messageIds, viewerId) {
  const reactionsByMessage = new Map(messageIds.map((id) => [String(id), new Map()]));
  if (!messageIds.length) return reactionsByMessage;
  let reactions;
  if (isMongoConnected()) {
    reactions = await EventChatReaction.find({ messageId: { $in: messageIds } })
      .select("messageId userId emoji")
      .lean()
      .exec();
  } else {
    const ids = new Set(messageIds.map(String));
    reactions = (readDatabase().eventChatReactions || [])
      .filter((reaction) => ids.has(String(reaction.messageId)));
  }
  for (const reaction of reactions) {
    const messageReactions = reactionsByMessage.get(String(reaction.messageId));
    if (!messageReactions) continue;
    const current = messageReactions.get(reaction.emoji) || { count: 0, selected: false };
    current.count += 1;
    current.selected ||= Boolean(viewerId && String(reaction.userId) === String(viewerId));
    messageReactions.set(reaction.emoji, current);
  }
  return reactionsByMessage;
}

async function getEventChatAuthorProfiles(userIds) {
  const uniqueIds = [...new Set(userIds.map(String).filter(Boolean))];
  const profiles = new Map();
  if (!uniqueIds.length) return profiles;
  if (isMongoConnected()) {
    const objectIds = uniqueIds.filter((id) => mongoose.isValidObjectId(id));
    const users = objectIds.length
      ? await User.find({ _id: { $in: objectIds } }).select("_id profile.faculty profile.picture").lean().exec()
      : [];
    for (const user of users) profiles.set(String(user._id), user.profile || {});
    return profiles;
  }
  for (const user of readDatabase().users || []) {
    if (uniqueIds.includes(String(user.id))) profiles.set(String(user.id), user.profile || {});
  }
  return profiles;
}

async function getEventChatState(eventId) {
  if (isMongoConnected()) {
    return await EventChatState.findOne({ eventId: String(eventId) }).select("pinnedMessageId").lean().exec()
      || { pinnedMessageId: "" };
  }
  return (readDatabase().eventChatStates || []).find((state) => String(state.eventId) === String(eventId))
    || { pinnedMessageId: "" };
}

async function getEventChatPage(event, viewerId, limit, cursor) {
  const eventId = String(event.id);
  let descendingMessages;
  let hasMore;
  if (isMongoConnected()) {
    const filter = { eventId, deletedAt: null };
    if (cursor) {
      filter.$or = [
        { createdAt: { $lt: cursor.createdAt } },
        { createdAt: cursor.createdAt, messageId: { $lt: cursor.messageId } }
      ];
    }
    const results = await EventChatMessage.find(filter)
      .sort({ createdAt: -1, messageId: -1 })
      .limit(limit + 1)
      .lean()
      .exec();
    hasMore = results.length > limit;
    descendingMessages = results.slice(0, limit);
  } else {
    const messages = (readDatabase().eventChatMessages || [])
      .filter((message) => String(message.eventId) === eventId && !message.deletedAt)
      .filter((message) => !cursor
        || new Date(message.createdAt).getTime() < cursor.createdAt.getTime()
        || new Date(message.createdAt).getTime() === cursor.createdAt.getTime()
          && String(message.messageId).localeCompare(cursor.messageId) < 0)
      .sort((first, second) => new Date(second.createdAt).getTime() - new Date(first.createdAt).getTime()
        || String(second.messageId).localeCompare(String(first.messageId)));
    hasMore = messages.length > limit;
    descendingMessages = messages.slice(0, limit);
  }

  const state = await getEventChatState(eventId);
  const pinnedMessage = state.pinnedMessageId
    ? isMongoConnected()
      ? await EventChatMessage.findOne({
        eventId,
        messageId: String(state.pinnedMessageId),
        deletedAt: null
      }).lean().exec()
      : (readDatabase().eventChatMessages || []).find((message) => String(message.eventId) === eventId
        && String(message.messageId) === String(state.pinnedMessageId) && !message.deletedAt) || null
    : null;
  const messagesForPresentation = [...descendingMessages];
  if (pinnedMessage && !messagesForPresentation.some((message) => String(message.messageId) === String(pinnedMessage.messageId))) {
    messagesForPresentation.push(pinnedMessage);
  }
  const [profiles, reactions] = await Promise.all([
    getEventChatAuthorProfiles(messagesForPresentation.map((message) => message.authorUserId)),
    getEventChatReactionSummary(descendingMessages.map((message) => String(message.messageId)), viewerId)
  ]);
  const toMessage = (message) => {
    const authorId = String(message.authorUserId || "");
    const profile = profiles.get(authorId) || {};
    const isOrganizer = authorId === String(event.createdByUserId || "");
    const emojiSummary = reactions.get(String(message.messageId)) || new Map();
    return {
      id: String(message.messageId),
      clientMessageId: message.clientMessageId ? String(message.clientMessageId) : undefined,
      content: String(message.content || ""),
      createdAt: new Date(message.createdAt).toISOString(),
      author: {
        faculty: String(profile.faculty || "").trim().toUpperCase(),
        picture: typeof profile.picture === "string" && !profile.picture.startsWith("data:image/") ? profile.picture : "",
        isOrganizer,
        isMine: Boolean(viewerId && authorId === String(viewerId))
      },
      isPinned: String(message.messageId) === String(state.pinnedMessageId || ""),
      reactions: [...emojiSummary.entries()]
        .map(([emoji, details]) => ({ emoji, count: details.count, selected: details.selected }))
        .sort((first, second) => EVENT_CHAT_REACTIONS.indexOf(first.emoji) - EVENT_CHAT_REACTIONS.indexOf(second.emoji))
    };
  };
  const chronologicalMessages = [...descendingMessages].reverse().map(toMessage);
  const pinnedDto = pinnedMessage ? toMessage(pinnedMessage) : null;
  const oldestMessage = descendingMessages[descendingMessages.length - 1];
  return {
    messages: chronologicalMessages,
    pinnedMessage: pinnedDto,
    hasMore,
    nextCursor: hasMore && oldestMessage ? encodeEventChatCursor(oldestMessage) : null
  };
}

function publishEventChatUpdate(eventId) {
  realtimeServer?.to(`event-chat:${String(eventId)}`).emit("event-chat:updated");
}

function publishEventChatMessage(eventId, message) {
  realtimeServer?.to(`event-chat:${String(eventId)}`).emit("new_comment", {
    eventId: String(eventId),
    message: {
      id: String(message.id),
      clientMessageId: message.clientMessageId || "",
      text: String(message.content || ""),
      faculty: String(message.author?.faculty || ""),
      picture: typeof message.author?.picture === "string" && !message.author.picture.startsWith("data:image/")
        ? message.author.picture
        : "",
      isOrganizer: Boolean(message.author?.isOrganizer),
      createdAt: message.createdAt
    }
  });
}

function publishEventChatSummary(eventId, summary) {
  realtimeServer?.to(`event-chat:${String(eventId)}`)
    .to(`event-chat-watch:${String(eventId)}`)
    .emit("event-chat:summary", { eventId: String(eventId), summary });
}

function publishEventChatReaction(eventId, messageId, reactions) {
  realtimeServer?.to(`event-chat:${String(eventId)}`).emit("event-chat:reaction", {
    eventId: String(eventId),
    messageId: String(messageId),
    reactions
  });
}

app.get("/api/events", async (request, response) => {
  try {
    const authorization = request.get("authorization") || "";
    const user = authorization.startsWith("Bearer ") ? await getAuthenticatedUser(request) : null;
    if (authorization.startsWith("Bearer ") && !user) return response.status(401).json({ error: "Session is no longer valid." });
    const database = isMongoConnected() ? { users: [], events: [] } : readDatabase();
    const viewerId = user ? String(user._id || user.id) : "";
    const rawLimit = request.query.limit === undefined ? "30" : String(request.query.limit);
    if (!/^\d{1,3}$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 100) {
      return response.status(400).json({ error: "Event page limit must be a whole number between 1 and 100." });
    }
    const cursor = request.query.cursor === undefined ? null : parseEventPageCursor(String(request.query.cursor));
    if (request.query.cursor !== undefined && !cursor) {
      return response.status(400).json({ error: "Event page cursor is invalid. Refresh the feed and try again." });
    }
    const category = request.query.category;
    if (category && category !== "all" && !ALLOWED_CATEGORIES.has(String(category))) {
      return response.status(400).json({ error: "Choose a supported event category." });
    }
    const page = await listStoredEvents(viewerId, true, {
      limit: Number(rawLimit),
      cursor,
      category: category ? String(category) : ""
    }, true);
    const storedEvents = page.events;
    let events = storedEvents.filter((event) => isEventVisibleToFeed(event, viewerId));
    if (category && category !== "all") events = events.filter((event) => event.category === category);
    const hotEligibleUserCount = await getHotEligibleUserCount(database);
    events = events.map((event) => withHotStatus(event, hotEligibleUserCount));
    events = await decorateEventsWithCurrentOrganizers(events, database);
    events = await decorateOwnerEventViews(events, viewerId);
    events = await decorateOwnerRecapDismissals(events, viewerId);
    const chatSummaries = await getEventChatSummaries(events.map((event) => String(event.id)));
    const payload = {
      events: events.map((event) => ({
        ...toPublicFeedEvent(event, viewerId),
        discussionSummary: chatSummaries.get(String(event.id))
      })),
      nextCursor: page.nextCursor,
      hasMore: page.hasMore
    };
    if (sendConditionallyCachedJson(request, response, payload, "private, max-age=0, must-revalidate")) return;
    return response.json(payload);
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Session is no longer valid." });
    }
    console.error("Event list request failed.", error);
    return response.status(500).json({ error: "Unable to load campus events." });
  }
});

app.get("/api/events/:eventId/registration-form", async (request, response) => {
  try {
    const user = await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Sign in to view this registration form." });
    const event = await findStoredEvent(request.params.eventId);
    const userId = String(user._id || user.id);
    const isOwner = event && String(event.createdByUserId || "") === userId;
    if (!event || !registrationIsRequired(event)
      || (!isOwner && !isWithinEventDisplayWindow(event))) {
      return response.status(404).json({ error: "This event registration form is no longer available." });
    }
    response.set("Cache-Control", "private, no-store");
    return response.json({
      event: {
        id: String(event.id),
        title: String(event.title || ""),
        category: String(event.category || ""),
        banner: typeof event.banner === "string" && !event.banner.startsWith("data:image/") ? event.banner : "",
        registrationFields: Array.isArray(event.registrationFields) ? event.registrationFields : []
      }
    });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Session is no longer valid." });
    }
    console.error("Event registration form request failed.", error);
    return response.status(500).json({ error: "Unable to load this registration form." });
  }
});

app.post("/api/events/:eventId/views", async (request, response) => {
  try {
    const user = await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Sign in to record an event view." });
    const event = await findStoredEvent(request.params.eventId);
    if (!event || !["Published", "Live"].includes(event.status) || !isWithinEventDisplayWindow(event)) {
      return response.status(404).json({ error: "This event is no longer available." });
    }
    const userId = String(user._id || user.id);
    if (String(event.createdByUserId || "") === userId) return response.json({ recorded: false });

    if (!isMongoConnected()) {
      const database = readDatabase();
      const eventViews = database.eventViews || [];
      const exists = eventViews.some((view) => String(view.eventId) === String(event.id) && String(view.userId) === userId);
      if (!exists) {
        eventViews.push({ eventId: String(event.id), userId, createdAt: new Date().toISOString() });
        database.eventViews = eventViews;
        writeDatabase(database);
      }
      return response.json({ recorded: !exists });
    }
    try {
      await EventView.create({ eventId: String(event.id), userId });
      return response.status(201).json({ recorded: true });
    } catch (error) {
      if (error.code === 11000) return response.json({ recorded: false });
      throw error;
    }
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Session is no longer valid." });
    }
    console.error("Event view could not be recorded.", error);
    return response.status(500).json({ error: "Unable to record this event view." });
  }
});

app.get("/api/events/:eventId/chat/summary", async (request, response) => {
  try {
    const event = await findStoredEvent(request.params.eventId);
    if (!event || !["Published", "Live"].includes(event.status)) {
      return response.status(404).json({ error: "This event discussion is unavailable." });
    }
    const summaries = await getEventChatSummaries([String(event.id)]);
    response.set("Cache-Control", "private, max-age=0, must-revalidate");
    response.vary("Authorization");
    return response.json({ summary: summaries.get(String(event.id)) });
  } catch (error) {
    console.error("Event chat summary could not be loaded.", error);
    return response.status(500).json({ error: "Unable to load the event discussion summary." });
  }
});

app.get("/api/events/:eventId/chat", async (request, response) => {
  try {
    const authorization = request.get("authorization") || "";
    const user = authorization.startsWith("Bearer ") ? await getAuthenticatedUser(request) : null;
    if (authorization.startsWith("Bearer ") && !user) return response.status(401).json({ error: "Session is no longer valid." });
    const event = await findStoredEvent(request.params.eventId);
    if (!event || !["Published", "Live"].includes(event.status)) {
      return response.status(404).json({ error: "This event discussion is unavailable." });
    }
    const limitValue = request.query.limit === undefined ? "40" : String(request.query.limit);
    if (!/^\d{1,2}$/.test(limitValue) || Number(limitValue) < 1 || Number(limitValue) > 40) {
      return response.status(400).json({ error: "Chat page size must be a whole number between 1 and 40." });
    }
    const cursor = request.query.before === undefined ? null : parseEventChatCursor(String(request.query.before));
    if (request.query.before !== undefined && !cursor) {
      return response.status(400).json({ error: "The chat history cursor is invalid. Refresh the discussion and try again." });
    }
    const userId = user ? String(user._id || user.id) : "";
    const [page, summaries] = await Promise.all([
      getEventChatPage(event, userId, Number(limitValue), cursor),
      getEventChatSummaries([String(event.id)])
    ]);
    response.set("Cache-Control", "no-store");
    return response.json({
      ...page,
      summary: summaries.get(String(event.id)),
      chatWindow: getEventChatWindow(event, userId)
    });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Session is no longer valid." });
    }
    console.error("Event chat history could not be loaded.", error);
    return response.status(500).json({ error: "Unable to load this event discussion." });
  }
});

app.post("/api/events/:eventId/chat", eventInteractionRateLimit, async (request, response) => {
  try {
    const user = request.rateLimitUser || await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Sign in to join this discussion." });
    const event = await findStoredEvent(request.params.eventId);
    if (!event || !["Published", "Live"].includes(event.status)) {
      return response.status(404).json({ error: "This event discussion is unavailable." });
    }
    const userId = String(user._id || user.id);
    const chatWindow = getEventChatWindow(event, userId);
    const body = request.body || {};
    const content = typeof body.content === "string" ? body.content.trim() : "";
    if (!content || content.length > 1000) {
      return response.status(400).json({ error: "Write a message between 1 and 1,000 characters." });
    }
    const clientMessageId = typeof body.clientMessageId === "string" ? body.clientMessageId.trim() : "";
    if (body.clientMessageId !== undefined
      && (typeof body.clientMessageId !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(clientMessageId))) {
      return response.status(400).json({ error: "The message retry identifier is invalid." });
    }
    let message = clientMessageId
      ? isMongoConnected()
        ? await EventChatMessage.findOne({ eventId: String(event.id), authorUserId: userId, clientMessageId }).lean().exec()
        : (readDatabase().eventChatMessages || []).find((item) => String(item.eventId) === String(event.id)
          && String(item.authorUserId) === userId && item.clientMessageId === clientMessageId) || null
      : null;
    if (message && String(message.content) !== content) {
      return response.status(409).json({ error: "This message retry identifier was already used for different content." });
    }
    if (!message && !chatWindow.canPost) {
      return response.status(409).json({
        code: "CHAT_READ_ONLY",
        error: chatWindow.organizerOnly
          ? "Only the event organizer can post during the 30-minute recap window."
          : "This event discussion is now read-only.",
        chatWindow
      });
    }
    let isDuplicate = Boolean(message);
    if (!message) {
      message = {
        messageId: crypto.randomUUID(),
        eventId: String(event.id),
        authorUserId: userId,
        ...(clientMessageId ? { clientMessageId } : {}),
        content,
        createdAt: new Date()
      };
      if (isMongoConnected()) {
        try {
          await EventChatMessage.create(message);
        } catch (error) {
          if (error.code !== 11000 || !clientMessageId) throw error;
          message = await EventChatMessage.findOne({
            eventId: String(event.id),
            authorUserId: userId,
            clientMessageId
          }).lean().exec();
          if (!message) throw error;
          if (String(message.content) !== content) {
            return response.status(409).json({ error: "This message retry identifier was already used for different content." });
          }
          isDuplicate = true;
        }
      } else {
        const database = readDatabase();
        database.eventChatMessages = Array.isArray(database.eventChatMessages) ? database.eventChatMessages : [];
        database.eventChatMessages.push({ ...message, createdAt: message.createdAt.toISOString() });
        writeDatabase(database);
      }
    }
    const [page, summaries] = await Promise.all([
      getEventChatPage(event, userId, 40, null),
      getEventChatSummaries([String(event.id)])
    ]);
    const messageDto = page.messages.find((item) => item.id === String(message.messageId));
    if (!messageDto) throw new Error("The new event chat message could not be reloaded.");
    if (!isDuplicate) {
      publishEventChatMessage(event.id, messageDto);
      publishEventChatSummary(event.id, summaries.get(String(event.id)));
    }
    return response.status(isDuplicate ? 200 : 201).json({
      messageId: String(message.messageId),
      message: messageDto,
      summary: summaries.get(String(event.id)),
      chatWindow: getEventChatWindow(event, userId)
    });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Your session is no longer valid. Sign in again." });
    }
    console.error("Event chat message could not be sent.", error);
    return response.status(500).json({ error: "Unable to send your message right now." });
  }
});

app.post("/api/events/:eventId/chat/:messageId/reactions", eventInteractionRateLimit, async (request, response) => {
  try {
    const user = request.rateLimitUser || await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Sign in to react to messages." });
    const event = await findStoredEvent(request.params.eventId);
    if (!event || !["Published", "Live"].includes(event.status)) {
      return response.status(404).json({ error: "This event discussion is unavailable." });
    }
    const userId = String(user._id || user.id);
    const chatWindow = getEventChatWindow(event, userId);
    if (!chatWindow.canPost) {
      return response.status(409).json({ code: "CHAT_READ_ONLY", error: "Reactions are closed for this discussion.", chatWindow });
    }
    const messageId = String(request.params.messageId);
    const message = isMongoConnected()
      ? await EventChatMessage.findOne({ eventId: String(event.id), messageId, deletedAt: null }).select("messageId").lean().exec()
      : (readDatabase().eventChatMessages || []).find((item) => String(item.eventId) === String(event.id)
        && String(item.messageId) === messageId && !item.deletedAt);
    if (!message) return response.status(404).json({ error: "This message is no longer available." });
    const emoji = request.body?.emoji;
    if (!EVENT_CHAT_REACTIONS.includes(emoji)) {
      return response.status(400).json({ error: "Choose one of the four available reactions." });
    }
    let active = true;
    if (isMongoConnected()) {
      const existing = await EventChatReaction.findOne({ messageId, userId }).select("emoji").lean().exec();
      if (existing?.emoji === emoji) {
        await EventChatReaction.deleteOne({ messageId, userId }).exec();
        active = false;
      } else if (existing) {
        await EventChatReaction.updateOne({ messageId, userId }, { $set: { emoji } }).exec();
      } else {
        try {
          await EventChatReaction.create({ eventId: String(event.id), messageId, userId, emoji });
        } catch (error) {
          if (error.code !== 11000) throw error;
          await EventChatReaction.updateOne({ messageId, userId }, { $set: { emoji } }).exec();
        }
      }
    } else {
      const database = readDatabase();
      database.eventChatReactions = Array.isArray(database.eventChatReactions) ? database.eventChatReactions : [];
      const index = database.eventChatReactions.findIndex((item) => String(item.messageId) === messageId && String(item.userId) === userId);
      if (index >= 0 && database.eventChatReactions[index].emoji === emoji) {
        database.eventChatReactions.splice(index, 1);
        active = false;
      } else if (index >= 0) {
        database.eventChatReactions[index].emoji = emoji;
        database.eventChatReactions[index].updatedAt = new Date().toISOString();
      } else {
        database.eventChatReactions.push({
          eventId: String(event.id),
          messageId,
          userId,
          emoji,
          createdAt: new Date().toISOString()
        });
      }
      writeDatabase(database);
    }
    const reactionGroups = await getEventChatReactionSummary([messageId], "");
    const reactions = [...(reactionGroups.get(messageId) || new Map())]
      .map(([reactionEmoji, summary]) => ({ emoji: reactionEmoji, count: summary.count }));
    publishEventChatReaction(event.id, messageId, reactions);
    return response.json({ messageId, emoji: active ? emoji : "", active });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Your session is no longer valid. Sign in again." });
    }
    console.error("Event chat reaction could not be saved.", error);
    return response.status(500).json({ error: "Unable to update the reaction right now." });
  }
});

app.patch("/api/events/:eventId/chat/:messageId/pin", eventInteractionRateLimit, async (request, response) => {
  try {
    const user = request.rateLimitUser || await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Sign in as the event organizer to pin messages." });
    const event = await findStoredEvent(request.params.eventId);
    const userId = String(user._id || user.id);
    if (!event || !["Published", "Live"].includes(event.status)
      || String(event.createdByUserId || "") !== userId) {
      return response.status(403).json({ error: "Only this event's organizer can pin or unpin messages." });
    }
    const messageId = String(request.params.messageId);
    const message = isMongoConnected()
      ? await EventChatMessage.findOne({ eventId: String(event.id), messageId, deletedAt: null }).select("messageId").lean().exec()
      : (readDatabase().eventChatMessages || []).find((item) => String(item.eventId) === String(event.id)
        && String(item.messageId) === messageId && !item.deletedAt);
    if (!message) return response.status(404).json({ error: "This message is no longer available." });
    const shouldPin = request.body?.pinned === true;
    if (isMongoConnected()) {
      if (shouldPin) {
        try {
          await EventChatState.updateOne(
            { eventId: String(event.id) },
            { $set: { pinnedMessageId: messageId } },
            { upsert: true }
          ).exec();
        } catch (error) {
          if (error.code !== 11000) throw error;
          await EventChatState.updateOne(
            { eventId: String(event.id) },
            { $set: { pinnedMessageId: messageId } }
          ).exec();
        }
      } else {
        await EventChatState.updateOne(
          { eventId: String(event.id), pinnedMessageId: messageId },
          { $set: { pinnedMessageId: "" } }
        ).exec();
      }
    } else {
      const database = readDatabase();
      database.eventChatStates = Array.isArray(database.eventChatStates) ? database.eventChatStates : [];
      const state = database.eventChatStates.find((item) => String(item.eventId) === String(event.id));
      if (state) {
        if (shouldPin || String(state.pinnedMessageId) === messageId) state.pinnedMessageId = shouldPin ? messageId : "";
      } else if (shouldPin) {
        database.eventChatStates.push({ eventId: String(event.id), pinnedMessageId: messageId });
      }
      writeDatabase(database);
    }
    const summaries = await getEventChatSummaries([String(event.id)]);
    const page = await getEventChatPage(event, "", 1, null);
    const preview = page.pinnedMessage ? {
      id: page.pinnedMessage.id,
      content: page.pinnedMessage.content,
      createdAt: page.pinnedMessage.createdAt,
      author: {
        faculty: page.pinnedMessage.author.faculty,
        picture: page.pinnedMessage.author.picture,
        isOrganizer: page.pinnedMessage.author.isOrganizer
      }
    } : null;
    realtimeServer?.to(`event-chat:${String(event.id)}`).emit("event-chat:pinned", {
      eventId: String(event.id),
      messageId,
      pinned: shouldPin,
      message: shouldPin ? preview : null
    });
    publishEventChatSummary(event.id, summaries.get(String(event.id)));
    return response.json({ messageId, pinned: shouldPin, summary: summaries.get(String(event.id)) });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Your session is no longer valid. Sign in again." });
    }
    console.error("Event chat message pin could not be updated.", error);
    return response.status(500).json({ error: "Unable to update the pinned message." });
  }
});

app.delete("/api/events/:eventId/chat/:messageId", eventInteractionRateLimit, async (request, response) => {
  try {
    const user = request.rateLimitUser || await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Sign in as the event organizer to moderate messages." });
    const event = await findStoredEvent(request.params.eventId);
    const userId = String(user._id || user.id);
    if (!event || !["Published", "Live"].includes(event.status)
      || String(event.createdByUserId || "") !== userId) {
      return response.status(403).json({ error: "Only this event's organizer can delete messages." });
    }
    const messageId = String(request.params.messageId);
    if (isMongoConnected()) {
      const result = await EventChatMessage.deleteOne({ eventId: String(event.id), messageId }).exec();
      if (!result.deletedCount) return response.status(404).json({ error: "This message is no longer available." });
      await Promise.all([
        EventChatReaction.deleteMany({ eventId: String(event.id), messageId }).exec(),
        EventChatState.updateOne(
          { eventId: String(event.id), pinnedMessageId: messageId },
          { $set: { pinnedMessageId: "" } }
        ).exec()
      ]);
    } else {
      const database = readDatabase();
      database.eventChatMessages = Array.isArray(database.eventChatMessages) ? database.eventChatMessages : [];
      const index = database.eventChatMessages.findIndex((item) => String(item.eventId) === String(event.id)
        && String(item.messageId) === messageId);
      if (index < 0) return response.status(404).json({ error: "This message is no longer available." });
      database.eventChatMessages.splice(index, 1);
      database.eventChatReactions = (database.eventChatReactions || [])
        .filter((item) => String(item.messageId) !== messageId);
      const state = (database.eventChatStates || []).find((item) => String(item.eventId) === String(event.id));
      if (state && String(state.pinnedMessageId) === messageId) state.pinnedMessageId = "";
      writeDatabase(database);
    }
    realtimeServer?.to(`event-chat:${String(event.id)}`).emit("event-chat:deleted", {
      eventId: String(event.id),
      messageId
    });
    const summaries = await getEventChatSummaries([String(event.id)]);
    publishEventChatSummary(event.id, summaries.get(String(event.id)));
    return response.json({ deleted: true, summary: summaries.get(String(event.id)) });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Your session is no longer valid. Sign in again." });
    }
    console.error("Event chat message could not be deleted.", error);
    return response.status(500).json({ error: "Unable to delete this message right now." });
  }
});

app.post("/api/events/:eventId/recap-prompt-dismissal", async (request, response) => {
  try {
    const user = await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Sign in before dismissing this recap prompt." });
    const event = await findStoredEvent(request.params.eventId);
    const userId = String(user._id || user.id);
    if (!event || String(event.createdByUserId || "") !== userId) {
      return response.status(404).json({ error: "This event is not available in your organizer profile." });
    }
    const endedAt = eventEndDate(event)?.getTime() ?? NaN;
    if (!Number.isFinite(endedAt) || endedAt > Date.now() || Date.now() - endedAt > 7 * 24 * 60 * 60_000) {
      return response.status(409).json({ error: "The recap prompt can only be dismissed during the seven days after an event ends." });
    }
    const dismissedAt = new Date();
    if (!isMongoConnected()) {
      const database = readDatabase();
      const dismissals = database.recapPromptDismissals || [];
      const existingIndex = dismissals.findIndex((item) => String(item.eventId) === String(event.id) && String(item.userId) === userId);
      const dismissal = { eventId: String(event.id), userId, dismissedAt: dismissedAt.toISOString() };
      if (existingIndex < 0) dismissals.push(dismissal);
      else dismissals[existingIndex] = dismissal;
      database.recapPromptDismissals = dismissals;
      writeDatabase(database);
    } else {
      await RecapPromptDismissal.updateOne(
        { eventId: String(event.id), userId },
        { $set: { dismissedAt } },
        { upsert: true }
      ).exec();
    }
    return response.json({ dismissed: true });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Session is no longer valid." });
    }
    console.error("Recap prompt dismissal could not be saved.", error);
    return response.status(500).json({ error: "Unable to dismiss this recap prompt." });
  }
});

// Lightweight polling contract for mobile clients. Feed cards and banners are
// fetched separately; frequent count refreshes should not resend those assets.
app.get("/api/events/engagement", async (request, response) => {
  try {
    const authorization = request.get("authorization") || "";
    const user = authorization.startsWith("Bearer ") ? await getAuthenticatedUser(request) : null;
    if (authorization.startsWith("Bearer ") && !user) return response.status(401).json({ error: "Session is no longer valid." });
    const viewerId = user ? String(user._id || user.id) : "";
    const events = await listStoredEvents(viewerId, true, null, true);
    const eligibleEvents = events
      .filter((event) => (["Published", "Live"].includes(event.status) && isWithinEventDisplayWindow(event))
        || (viewerId && String(event.createdByUserId || "") === viewerId
          && (event.status === "Cancelled"
            ? Number.isFinite(new Date(event.cancelledAt || "").getTime())
              && Date.now() - new Date(event.cancelledAt).getTime() <= 7 * 24 * 60 * 60_000
            : Number.isFinite(eventEndDate(event)?.getTime())
              && eventEndDate(event).getTime() <= Date.now()
              && Date.now() - eventEndDate(event).getTime() <= 7 * 24 * 60 * 60_000)));
    const ownerEvents = viewerId
      ? eligibleEvents.filter((event) => String(event.createdByUserId || "") === viewerId)
      : [];
    const ownerViewCounts = await getEventViewCounts(ownerEvents.map((event) => event.id));
    const hotEligibleUserCount = await getHotEligibleUserCount();
    const updates = eligibleEvents.map((event) => {
        const hasAction = (field) => viewerId && Array.isArray(event[field]) && event[field].includes(viewerId);
        const flameCount = Number(event.flameCount ?? event.hypeCount) || 0;
        const rsvpCount = Number(event.rsvpCount ?? event.turnoutCount) || 0;
        const reminderCount = Number(event.reminderCount) || 0;
        return {
          id: String(event.id),
          status: event.status,
          flameCount,
          hypeCount: flameCount,
          rsvpCount,
          turnoutCount: rsvpCount,
          reminderCount,
          turnoutBreakdown: Array.isArray(event.turnoutBreakdown) ? event.turnoutBreakdown : [],
          isGoing: Boolean(hasAction("attendeeUserIds")),
          isHyped: Boolean(hasAction("hypedUserIds")),
          isReminded: Boolean(hasAction("reminderUserIds")),
          isHot: isHotByRsvpCount(rsvpCount, hotEligibleUserCount),
          ...(viewerId && String(event.createdByUserId || "") === viewerId
            ? { viewCount: ownerViewCounts.get(String(event.id)) || 0 }
            : {})
        };
      });
    return response.json({ updates });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Session is no longer valid." });
    }
    console.error("Event engagement refresh failed.", error);
    return response.status(500).json({ error: "Unable to refresh event counts." });
  }
});

const ENGAGEMENT_COUNTERS = {
  flame: "flameCount",
  reminder: "reminderCount",
  rsvp: "rsvpCount"
};

function updateFacultyTurnoutBreakdown(turnoutBreakdown, faculty, delta) {
  const normalizedFaculty = String(faculty || "").trim();
  const current = Array.isArray(turnoutBreakdown) ? turnoutBreakdown : [];
  if (!normalizedFaculty || !delta) return current;

  const matchIndex = current.findIndex((item) => String(item.faculty || "").toLowerCase() === normalizedFaculty.toLowerCase());
  if (matchIndex < 0) return delta > 0 ? [...current, { faculty: normalizedFaculty, count: delta }] : current;

  const next = current.map((item, index) => index === matchIndex
    ? { ...item, count: Math.max(0, (Number(item.count) || 0) + delta) }
    : item);
  return next.filter((item) => Number(item.count) > 0);
}

async function getHotEligibleUserCount(database = null) {
  if (isMongoConnected()) {
    if (hotEligibleUserCountCache.value !== null && hotEligibleUserCountCache.expiresAt > Date.now()) {
      return hotEligibleUserCountCache.value;
    }
    if (hotEligibleUserCountCache.pending) return hotEligibleUserCountCache.pending;
    const completeProfile = Object.fromEntries(
      ["name", "faculty", "department", "level", "role"].map((field) => [
        `profile.${field}`,
        { $type: "string", $regex: /\S/ }
      ])
    );
    hotEligibleUserCountCache.pending = User.countDocuments({ emailVerified: true, ...completeProfile }).exec();
    try {
      const count = await hotEligibleUserCountCache.pending;
      hotEligibleUserCountCache.value = count;
      hotEligibleUserCountCache.expiresAt = Date.now() + 60_000;
      return count;
    } finally {
      hotEligibleUserCountCache.pending = null;
    }
  }
  const users = (database || readDatabase()).users || [];
  return users.filter((user) => user.emailVerified === true && validateProfile(user.profile || {})).length;
}

let hotEligibleUserCountCache = { value: null, expiresAt: 0, pending: null };

function isHotByRsvpCount(rsvpCount, eligibleUserCount) {
  return eligibleUserCount > 0 && Number(rsvpCount) * 2 > eligibleUserCount;
}

function withHotStatus(event, eligibleUserCount) {
  const rsvpCount = Number(event.rsvpCount ?? event.turnoutCount) || 0;
  return {
    ...event,
    hotRsvpPercentage: eligibleUserCount > 0 ? (rsvpCount / eligibleUserCount) * 100 : 0,
    isHot: isHotByRsvpCount(rsvpCount, eligibleUserCount)
  };
}

function eventStartDate(event) {
  const time = typeof event?.startTime === "string" ? event.startTime.trim() : "";
  const candidate = /^\d{1,2}:\d{2}(:\d{2})?$/.test(time) && event?.date
    ? `${String(event.date).slice(0, 10)}T${time.length === 5 ? `${time}:00` : time}`
    : time || event?.date || "";
  return parseCampusDateTime(candidate);
}

function eventEndDate(event) {
  const manualEnd = parseCampusDateTime(event?.manuallyEndedAt);
  return manualEnd || eventScheduledEndDate(event);
}

function eventScheduledEndDate(event) {
  const explicitEnd = parseCampusDateTime(event?.endTime);
  if (explicitEnd) return explicitEnd;
  const start = eventStartDate(event);
  if (!start) return null;
  const campusDateParts = new Intl.DateTimeFormat("en", {
    timeZone: "Africa/Lagos",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(start);
  const campusDate = Object.fromEntries(campusDateParts
    .filter((part) => ["year", "month", "day"].includes(part.type))
    .map(({ type, value }) => [type, value]));
  const date = `${campusDate.year}-${campusDate.month}-${campusDate.day}`;
  return parseCampusDateTime(`${date}T23:59:59.999`);
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildRsvpReminderSchedule(event, { hasCustomReminder = false, now = Date.now() } = {}) {
  const startsAt = eventStartDate(event);
  if (!startsAt || startsAt.getTime() <= now) return [];
  return [
    ...(!hasCustomReminder ? [
      { offset: 60 * 60_000, suffix: "1h", message: `${event.title} starts in 1 hour.` },
      { offset: 30 * 60_000, suffix: "30m", message: `${event.title} is starting in 30 minutes!` }
    ] : []),
    { offset: 0, suffix: "start", message: `${event.title} is live now.` }
  ]
    .map(({ offset, suffix, message }) => ({ suffix, message, dueAt: new Date(startsAt.getTime() - offset) }))
    .filter((reminder) => reminder.dueAt.getTime() > now);
}

async function scheduleDefaultRsvpReminders(event, userId, hasCustomReminder = false) {
  if (!isMongoConnected()) return;
  await Promise.all(buildRsvpReminderSchedule(event, { hasCustomReminder }).map((reminder) => enqueueNotification({
      idempotencyKey: `rsvp-reminder:${event.id}:${userId}:${reminder.suffix}`,
      recipientUserId: userId,
      event,
      kind: `rsvp-reminder-${reminder.suffix}`,
      title: "Event reminder",
      message: reminder.message,
      dueAt: reminder.dueAt,
      reactivateCancelled: true
    })));
}

async function cancelUserEventNotifications(eventId, userId, kinds) {
  if (!isMongoConnected()) return;
  await NotificationJob.updateMany({
    eventId: String(eventId),
    recipientUserId: String(userId),
    kind: { $in: kinds },
    status: { $in: ["pending", "processing"] }
  }, { $set: { status: "cancelled", leaseUntil: null } }).exec();
}

async function rescheduleEventRsvpReminders(event) {
  if (!isMongoConnected()) return;
  const eventId = String(event.id);
  const [attendees, customReminders] = await Promise.all([
    EngagementAction.find({ eventId, type: "rsvp" }).select("userId").lean().exec(),
    EngagementAction.find({
      eventId,
      type: "reminder",
      customReminderAt: { $ne: null }
    }).select("userId customReminderAt").lean().exec()
  ]);
  const attendeeIds = new Set(attendees.map((attendee) => String(attendee.userId)).filter(Boolean));
  const customReminderByUserId = new Map(customReminders.map((reminder) => [
    String(reminder.userId),
    new Date(reminder.customReminderAt)
  ]));
  const userIds = [...new Set([...attendeeIds, ...customReminderByUserId.keys()])];
  if (!userIds.length) return;

  const reminderKinds = ["rsvp-reminder-1h", "rsvp-reminder-30m", "rsvp-reminder-start", "custom-reminder"];
  await NotificationJob.updateMany({
    eventId,
    recipientUserId: { $in: userIds },
    kind: { $in: reminderKinds },
    status: { $in: ["pending", "processing", "failed", "undeliverable"] }
  }, { $set: { status: "cancelled", leaseUntil: null } }).exec();

  const startsAt = eventStartDate(event);
  const now = Date.now();
  await Promise.all(userIds.map(async (userId) => {
    const customReminderAt = customReminderByUserId.get(userId);
    const hasCustomReminder = Boolean(customReminderAt);
    const hasValidCustomReminder = Boolean(
      customReminderAt
      && Number.isFinite(customReminderAt.getTime())
      && customReminderAt.getTime() > now
      && startsAt
      && customReminderAt < startsAt
    );
    await scheduleDefaultRsvpReminders(event, userId, hasCustomReminder);
    if (hasValidCustomReminder) {
      await scheduleCustomEventReminder(event, userId, customReminderAt);
    }
  }));
}

async function scheduleCustomEventReminder(event, userId, dueAt) {
  const startsAt = eventStartDate(event);
  const reminderAt = new Date(dueAt);
  if (!startsAt || !Number.isFinite(reminderAt.getTime()) || reminderAt.getTime() <= Date.now() || reminderAt >= startsAt) {
    throw new Error("Choose a reminder time in the future and before the event starts.");
  }
  await cancelUserEventNotifications(event.id, userId, [
    "rsvp-reminder-1h", "rsvp-reminder-30m", "custom-reminder"
  ]);
  await enqueueNotification({
    idempotencyKey: `custom-reminder:${event.id}:${userId}:${reminderAt.toISOString()}`,
    recipientUserId: userId,
    event,
    kind: "custom-reminder",
    title: "Your event reminder",
    message: `${event.title} is coming up soon.`,
    dueAt: reminderAt,
    reactivateCancelled: true
  });
}

async function notifyRsvpSocialProof(event) {
  if (!isMongoConnected()) return;
  const eventRsvpFilter = { eventId: String(event.id), type: "rsvp" };
  const recentRsvpBoundary = new Date(Date.now() - (30 * 60_000));
  const [rsvps, recentRsvpCount] = await Promise.all([
    EngagementAction.find(eventRsvpFilter)
      .select("userId faculty department").lean().exec(),
    EngagementAction.countDocuments({ ...eventRsvpFilter, updatedAt: { $gte: recentRsvpBoundary } }).exec()
  ]);
  const facultyCounts = new Map();
  const departmentCounts = new Map();
  const addCohortRsvp = (counts, label, userId) => {
    const normalized = String(label || "").trim();
    if (!normalized) return;
    const key = normalized.toLowerCase();
    const cohort = counts.get(key) || { label: normalized, userIds: new Set() };
    cohort.userIds.add(String(userId));
    counts.set(key, cohort);
  };
  for (const rsvp of rsvps) {
    addCohortRsvp(facultyCounts, rsvp.faculty, rsvp.userId);
    addCohortRsvp(departmentCounts, rsvp.department, rsvp.userId);
  }
  for (const [facultyKey, cohort] of facultyCounts) {
    if (cohort.userIds.size < 20) continue;
    const recipients = await User.find({
      "profile.faculty": { $regex: `^${escapeRegex(cohort.label)}$`, $options: "i" },
      emailVerified: true
    }).select("_id").lean().exec();
    await enqueueNotifications(recipients.map((recipient) => recipient._id), {
      idempotencyKey: `faculty-milestone:${event.id}:${facultyKey}:20`,
      event,
      kind: "faculty-milestone",
      title: "Your faculty is going",
      message: `20 people from your faculty (${cohort.label}) are going to ${event.title}. Tap to check it out.`
    });
  }
  for (const [departmentKey, cohort] of departmentCounts) {
    if (cohort.userIds.size < 10) continue;
    const recipients = await User.find({
      "profile.department": { $regex: `^${escapeRegex(cohort.label)}$`, $options: "i" },
      emailVerified: true
    }).select("_id").lean().exec();
    await enqueueNotifications(recipients.map((recipient) => recipient._id), {
      idempotencyKey: `department-milestone:${event.id}:${departmentKey}:10`,
      event,
      kind: "department-milestone",
      title: "Your department is going",
      message: `10 people from your department are coming to ${event.title}. Tap to check it out.`
    });
  }
  if (recentRsvpCount >= 30) {
    const recipients = await User.find({ emailVerified: true }).select("_id").lean().exec();
    await enqueueNotifications(recipients.map((recipient) => recipient._id), {
      idempotencyKey: `trending-spike:${event.id}:30`,
      event,
      kind: "trending-spike",
      title: "Trending on campus",
      message: `${event.title} is trending! 30+ people are coming. Tap to check it out.`
    });
  }
}

async function getEventNotificationAudience(event, includeCategoryFollowers = true) {
  if (!isMongoConnected()) return [];
  const ids = new Set();
  const [attendees, categoryUsers] = await Promise.all([
    EngagementAction.find({ eventId: String(event.id), type: "rsvp" }).select("userId").lean().exec(),
    includeCategoryFollowers && NOTIFICATION_CATEGORIES.includes(String(event.category || "").toLowerCase())
      ? User.find({
        emailVerified: true,
        "profile.hasCompletedTour": true,
        [`profile.notificationPreferences.${String(event.category).toLowerCase()}`]: { $ne: false }
      }).select("_id").lean().exec()
      : Promise.resolve([])
  ]);
  attendees.forEach((item) => ids.add(String(item.userId)));
  categoryUsers.forEach((item) => ids.add(String(item._id)));
  return [...ids];
}

function buildCriticalEventUpdateDetails(previous, event) {
  const scheduleChanged = ["date", "startTime"].some((key) => String(previous[key] || "") !== String(event[key] || ""));
  const changedFields = [
    ["title", "title"],
    ["venue", "venue"],
    ["endTime", "end time"]
  ].filter(([key]) => String(previous[key] || "") !== String(event[key] || "")).map(([, label]) => label);
  if (scheduleChanged) changedFields.unshift("start time");
  if (!changedFields.length) return null;
  return {
    postponed: scheduleChanged,
    message: scheduleChanged
      ? `⏰ POSTPONED: ${event.title} has been moved to a new date. Tap to check it out.`
      : changedFields.length === 1
        ? `The ${changedFields[0]} for ${event.title} has changed. Tap to check it out.`
        : `The ${changedFields.join(", ")} for ${event.title} have changed. Tap to check it out.`
  };
}

async function notifyCriticalEventUpdate(previous, event) {
  if (!isMongoConnected()) return;
  const updateDetails = buildCriticalEventUpdateDetails(previous, event);
  if (!updateDetails) return;
  const recipients = await getEventNotificationAudience(event, true);
  const results = await Promise.allSettled([
    enqueueNotifications(recipients, {
      idempotencyKey: `critical-update:${event.id}:${event.updatedAt}`,
      event,
      kind: updateDetails.postponed ? "event-postponed" : "event-critical-update",
      title: updateDetails.postponed ? "Event postponed" : "Event details changed",
      message: updateDetails.message
    }),
    rescheduleEventRsvpReminders(event)
  ]);
  for (const result of results) {
    if (result.status === "rejected") {
      console.error("Event update notification processing failed.", result.reason);
    }
  }
}

app.get("/api/events/hot", async (request, response) => {
  let viewerId = "";
  try {
    const user = await getAuthenticatedUser(request);
    if (user) viewerId = String(user._id || user.id);
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Session is no longer valid." });
    }
    throw error;
  }
  const database = isMongoConnected() ? { users: [], events: [] } : readDatabase();
  const storedEvents = await listStoredEvents(viewerId, true, null, true);
  const hotEligibleUserCount = await getHotEligibleUserCount(database);
  const events = storedEvents
    .filter((event) => {
      if (!["Published", "Live"].includes(event.status)) return false;
      return isWithinEventDisplayWindow(event);
    })
    .map((event) => withHotStatus(event, hotEligibleUserCount))
    .filter((event) => event.isHot)
    .sort((first, second) => second.hotRsvpPercentage - first.hotRsvpPercentage
      || Number(second.rsvpCount ?? second.turnoutCount) - Number(first.rsvpCount ?? first.turnoutCount)
      || (eventStartDate(first)?.getTime() || 0) - (eventStartDate(second)?.getTime() || 0));
  return decorateEventsWithCurrentOrganizers(events, database)
    .then(async (updatedEvents) => {
      const chatSummaries = await getEventChatSummaries(updatedEvents.map((event) => String(event.id)));
      const payload = {
        events: updatedEvents.map((event) => ({
          ...toPublicFeedEvent(event, viewerId),
          discussionSummary: chatSummaries.get(String(event.id))
        }))
      };
      if (sendConditionallyCachedJson(request, response, payload, "private, max-age=0, must-revalidate")) return;
      return response.json(payload);
    })
    .catch((error) => {
      console.error("Trending event organizer details could not be loaded.", error);
      return response.status(500).json({ error: "Unable to load trending events." });
    });
});

app.post("/api/events", eventMutationRateLimit, async (request, response) => {
  try {
    const user = request.rateLimitUser || await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Sign in before publishing a campus event." });
    const profile = user.profile || {};
    if (!validateProfile(profile)) return response.status(403).json({ error: "Complete your campus profile before publishing an event." });
    const payload = request.body || {};
    const unsupportedFields = getUnsupportedEventFields(payload);
    if (unsupportedFields.length) {
      return response.status(400).json({ error: `Unsupported event field(s): ${unsupportedFields.join(", ")}.` });
    }
    const { allowSimilar, ...eventPayload } = payload;
    let expectedRevision = eventPayload.expectedRevision;
    delete eventPayload.expectedRevision;
    if (expectedRevision !== undefined && !isValidEventRevision(expectedRevision)) {
      return response.status(400).json({ error: "Expected event revision must be a positive whole number." });
    }
    const requestedStatus = payload.status || "Draft";
    if (!["Draft", "Published", "Live"].includes(requestedStatus)) {
      return response.status(400).json({ error: "Events can only be saved as drafts or published events." });
    }
    const clientRequestId = typeof payload.clientRequestId === "string" ? payload.clientRequestId.trim() : "";
    if (clientRequestId && !/^[a-zA-Z0-9_-]{12,128}$/.test(clientRequestId)) {
      return response.status(400).json({ error: "The event submission identifier is invalid. Reopen the event editor and try again." });
    }
    if (requestedStatus !== "Draft" && new Date(user.postingBanUntil || 0).getTime() > Date.now()) {
      return response.status(403).json({ error: `Your event-posting access is paused until ${new Date(user.postingBanUntil).toLocaleString()}.` });
    }
    const ownerUserId = String(user._id || user.id);
    const eventId = clientRequestId ? getIdempotentEventId(ownerUserId, clientRequestId) : crypto.randomUUID();
    const submissionFingerprint = clientRequestId ? getEventSubmissionFingerprint(payload) : "";
    const existing = clientRequestId ? await findStoredEvent(eventId) : null;
    if (existing && String(existing.createdByUserId || "") !== ownerUserId) {
      return response.status(409).json({ error: "This event submission identifier is already in use. Reopen the event editor and try again." });
    }
    if (existing && existing.status !== "Draft") {
      if (existing.status === "Cancelled") return response.status(409).json({ error: "This event was already cancelled and cannot be resubmitted." });
      if (existing.clientRequestFingerprint !== submissionFingerprint) {
        return response.status(409).json({
          code: "EVENT_SUBMISSION_ALREADY_PUBLISHED",
          error: "This event was already published, but the details changed after the last request. Refresh your events and edit the published event to apply those changes."
        });
      }
      return response.json({ event: toPublicEvent(existing), similarEvents: [] });
    }
    if (existing && expectedRevision === undefined) {
      const fingerprint = getEventSubmissionFingerprint(payload);
      if (existing.clientRequestFingerprint === fingerprint) {
        return response.json({ event: toPublicEvent(existing), similarEvents: [] });
      }
      expectedRevision = isValidEventRevision(existing.revision) ? existing.revision : 1;
    }
    const now = new Date().toISOString();
    const requestedRegistration = payload.requiresRegistration !== undefined
      ? payload.requiresRegistration
      : payload.requiresCustomRegistration !== undefined
        ? payload.requiresCustomRegistration
        : existing?.requiresRegistration ?? existing?.requiresCustomRegistration ?? false;
    let event = {
      ...(existing || {}),
      ...eventPayload,
      ...(clientRequestId ? { clientRequestId, clientRequestFingerprint: submissionFingerprint } : {}),
      id: eventId,
      createdByUserId: ownerUserId,
      ...getCurrentOrganizerMetadata(user),
      venue: typeof payload.venue === "string" ? payload.venue.trim().slice(0, 120) : "",
      venueLandmark: typeof payload.venueLandmark === "string" ? payload.venueLandmark.trim().slice(0, 240) : "",
      meetingUrl: typeof payload.meetingUrl === "string" ? payload.meetingUrl.trim() : "",
      infoUrl: typeof payload.infoUrl === "string" ? payload.infoUrl.trim() : "",
      turnoutCount: existing ? Number(existing.turnoutCount) || 0 : 0,
      turnoutBreakdown: existing && Array.isArray(existing.turnoutBreakdown) ? existing.turnoutBreakdown : [],
      requiresRegistration: requestedRegistration,
      requiresCustomRegistration: requestedRegistration,
      registrationFields: payload.registrationFields === undefined
        ? existing?.registrationFields ?? []
        : payload.registrationFields,
      status: requestedStatus,
      revision: existing ? existing.revision || 1 : 1,
      createdAt: existing?.createdAt || now,
      updatedAt: now
    };
    const registrationConfiguration = validateRegistrationConfiguration(event);
    if (registrationConfiguration.error) return response.status(400).json({ error: registrationConfiguration.error });
    Object.assign(event, registrationConfiguration.value);
    const validationError = validateEvent(event);
    if (validationError) return response.status(400).json({ error: validationError });
    const database = isMongoConnected() ? { users: [], events: [] } : readDatabase();
    const storedEvents = await listStoredEvents();
    if (event.status !== "Draft") {
      const matches = getEventDuplicateMatches({ events: storedEvents }, event, event.id);
      const blockingMatches = matches.filter((match) => match.score === 100);
      if (blockingMatches.length) {
        return response.status(409).json({
          code: "DUPLICATE_EVENT",
          error: "An event with these same details has already been published. Review the existing event before publishing.",
          matches: blockingMatches
        });
      }
      const advisoryMatches = matches.filter((match) => match.score < 100);
      if (advisoryMatches.length && allowSimilar !== true) {
        return response.status(409).json({
          code: "POSSIBLE_DUPLICATE",
          error: "A similar event already exists. Review it before confirming that this is a separate event.",
          matches: advisoryMatches
        });
      }
      event = await externalizeEventBanners(event, ownerUserId, [
        existing?.banner,
        ...(Array.isArray(existing?.bannerImages) ? existing.bannerImages : [])
      ].filter(Boolean));
      await storeEvent(event, [
        createNotificationOutboxIntent("new-event", event, { version: event.updatedAt })
      ], existing ? { expectedRevision } : {});
      return response.status(201).json({ event: toPublicEvent(event), similarEvents: advisoryMatches.map(({ event: match, score }) => ({ event: toPublicEvent(match), score })) });
    }
    event = await externalizeEventBanners(event, ownerUserId, [
      existing?.banner,
      ...(Array.isArray(existing?.bannerImages) ? existing.bannerImages : [])
    ].filter(Boolean));
    await storeEvent(event, [], existing ? { expectedRevision } : {});
    void cancelEventEndedRecapPrompts(event.id).catch((error) => console.error("Event-end recap notification could not be cancelled.", error));
    return response.status(201).json({ event: toPublicEvent(event), similarEvents: [] });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Your session is no longer valid. Sign in again." });
    }
    if (error.code === "EVENT_VERSION_CONFLICT") {
      return response.status(409).json({ code: error.code, error: error.message });
    }
    if (error.code === "EVENT_BANNER_DIRECT_UPLOAD_REQUIRED") return response.status(400).json({ error: error.message });
    console.error("Event creation failed.", error);
    return response.status(500).json({ error: "Unable to publish this event right now." });
  }
});

const updateEventHandler = async (request, response) => {
  try {
    const user = request.rateLimitUser || await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Sign in before editing an event." });
    const database = isMongoConnected() ? { users: [], events: [] } : readDatabase();
    const current = await findStoredEvent(request.params.eventId);
    if (!current) return response.status(404).json({ error: "Event not found." });
    if (!current.createdByUserId || String(current.createdByUserId) !== String(user._id || user.id)) {
      return response.status(403).json({ error: "Only the account that originally published this event can edit it." });
    }
    const body = request.body || {};
    const unsupportedFields = getUnsupportedEventFields(body);
    if (unsupportedFields.length) {
      return response.status(400).json({ error: `Unsupported event field(s): ${unsupportedFields.join(", ")}.` });
    }
    const expectedRevision = body.expectedRevision;
    if (!isValidEventRevision(expectedRevision)) {
      return response.status(428).json({
        code: "EVENT_VERSION_REQUIRED",
        error: "Reload the latest event before saving your changes."
      });
    }
    const currentRevision = isValidEventRevision(current.revision) ? current.revision : 1;
    if (expectedRevision !== currentRevision) {
      return response.status(409).json({
        code: "EVENT_VERSION_CONFLICT",
        currentRevision,
        error: "This event changed after you opened it. Reload the latest version before saving again."
      });
    }
    if (["Published", "Live"].includes(current.status) && request.body?.status === "Draft") {
      return response.status(409).json({ error: "Published events cannot be changed back into drafts." });
    }
    const { allowSimilar, expectedRevision: ignoredRevision, ...changes } = body;
    let updated = {
      ...current,
      ...changes,
      id: current.id,
      createdByUserId: current.createdByUserId,
      revision: currentRevision + 1,
      ...getCurrentOrganizerMetadata(user),
      venue: typeof changes.venue === "string" ? changes.venue.trim().slice(0, 120) : current.venue,
      venueLandmark: typeof changes.venueLandmark === "string" ? changes.venueLandmark.trim().slice(0, 240) : current.venueLandmark || "",
      meetingUrl: typeof changes.meetingUrl === "string" ? changes.meetingUrl.trim() : current.meetingUrl || "",
      infoUrl: typeof changes.infoUrl === "string" ? changes.infoUrl.trim() : current.infoUrl || "",
      updatedAt: new Date().toISOString()
    };
    if (Object.prototype.hasOwnProperty.call(body, "requiresRegistration")
      || Object.prototype.hasOwnProperty.call(body, "requiresCustomRegistration")) {
      const requestedRegistration = Object.prototype.hasOwnProperty.call(body, "requiresRegistration")
        ? body.requiresRegistration
        : body.requiresCustomRegistration;
      updated.requiresRegistration = requestedRegistration;
      updated.requiresCustomRegistration = requestedRegistration;
    }
    const registrationConfiguration = validateRegistrationConfiguration(updated);
    if (registrationConfiguration.error) return response.status(400).json({ error: registrationConfiguration.error });
    Object.assign(updated, registrationConfiguration.value);
    if (!["Draft", "Published", "Live"].includes(updated.status)) {
      return response.status(400).json({ error: "An event can only be saved as a draft or published event." });
    }
    if (updated.status !== "Draft" && new Date(user.postingBanUntil || 0).getTime() > Date.now()) {
      return response.status(403).json({ error: `Your event-posting access is paused until ${new Date(user.postingBanUntil).toLocaleString()}.` });
    }
    const validationError = validateEvent(updated);
    if (validationError) return response.status(400).json({ error: validationError });
    if (updated.status !== "Draft") {
      const matches = getEventDuplicateMatches({ events: await listStoredEvents() }, updated, current.id);
      const blockingMatches = matches.filter((match) => match.score === 100);
      if (blockingMatches.length) {
        return response.status(409).json({
          code: "DUPLICATE_EVENT",
          error: "An event with these same details has already been published. Review the existing event before saving your changes.",
          matches: blockingMatches
        });
      }
      const advisoryMatches = matches.filter((match) => match.score < 100);
      if (advisoryMatches.length && allowSimilar !== true) {
        return response.status(409).json({
          code: "POSSIBLE_DUPLICATE",
          error: "A similar event already exists. Review it before confirming that this is a separate event.",
          matches: advisoryMatches
        });
      }
      updated = await externalizeEventBanners(updated, user._id || user.id, [
        current.banner,
        ...(Array.isArray(current.bannerImages) ? current.bannerImages : [])
      ].filter(Boolean));
      const becamePublished = !["Published", "Live"].includes(current.status)
        && ["Published", "Live"].includes(updated.status);
      const criticalUpdate = ["Published", "Live"].includes(current.status)
        && ["Published", "Live"].includes(updated.status)
        && Boolean(buildCriticalEventUpdateDetails(current, updated));
      const notificationIntents = becamePublished
        ? [createNotificationOutboxIntent("new-event", updated, { version: updated.updatedAt })]
        : criticalUpdate
          ? [createNotificationOutboxIntent("event-critical-update", updated, {
            version: updated.updatedAt,
            payload: { previous: current }
          })]
          : current.status !== updated.status
            ? [createNotificationOutboxIntent("event-state-changed", updated, { version: updated.updatedAt })]
            : [];
      await storeEvent(updated, notificationIntents, { expectedRevision });
      return response.json({ event: toPublicEvent(updated), similarEvents: advisoryMatches.map(({ event: match, score }) => ({ event: toPublicEvent(match), score })) });
    }
    updated = await externalizeEventBanners(updated, user._id || user.id, [
      current.banner,
      ...(Array.isArray(current.bannerImages) ? current.bannerImages : [])
    ].filter(Boolean));
    await storeEvent(updated, [], { expectedRevision });
    void cancelEventEndedRecapPrompts(updated.id).catch((error) => console.error("Event-end recap notification could not be cancelled.", error));
    return response.json({ event: toPublicEvent(updated), similarEvents: [] });
  } catch (error) {
    if (error.code === "EVENT_VERSION_CONFLICT") {
      return response.status(409).json({ code: error.code, error: error.message });
    }
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Your session is no longer valid. Sign in again." });
    }
    if (error.code === "EVENT_BANNER_DIRECT_UPLOAD_REQUIRED") return response.status(400).json({ error: error.message });
    console.error("Event update failed.", error);
    return response.status(500).json({ error: "Unable to update this event right now." });
  }
};
app.patch("/api/events/:eventId", eventMutationRateLimit, updateEventHandler);
app.put("/api/events/:eventId", eventMutationRateLimit, updateEventHandler);

app.post("/api/events/:eventId/end", eventMutationRateLimit, async (request, response) => {
  try {
    const user = request.rateLimitUser || await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Sign in before ending an event." });
    const event = await findStoredEvent(request.params.eventId);
    if (!event) return response.status(404).json({ error: "Event not found." });
    if (String(event.createdByUserId || "") !== String(user._id || user.id)) {
      return response.status(403).json({ error: "Only the event organizer can end this event." });
    }
    if (!["Published", "Live"].includes(event.status)) {
      return response.status(409).json({ error: "Only a published event can be ended." });
    }
    const now = new Date();
    const startsAt = eventStartDate(event)?.getTime() ?? NaN;
    if (!Number.isFinite(startsAt) || startsAt > now.getTime()) {
      return response.status(409).json({
        code: "EVENT_NOT_LIVE",
        error: "Upcoming events cannot be ended early. Cancel the event instead."
      });
    }
    if (event.manuallyEndedAt || (eventEndDate(event)?.getTime() ?? NaN) <= now.getTime()) {
      return response.status(409).json({ error: "This event has already ended." });
    }
    const expectedRevision = request.body?.expectedRevision;
    if (!isValidEventRevision(expectedRevision)) {
      return response.status(428).json({
        code: "EVENT_VERSION_REQUIRED",
        error: "Reload the latest event before ending it."
      });
    }
    const updated = {
      ...event,
      manuallyEndedAt: now.toISOString(),
      updatedAt: now.toISOString()
    };
    await storeEvent(updated, [
      createNotificationOutboxIntent("event-state-changed", updated, { version: updated.updatedAt })
    ], { expectedRevision });
    publishEventChatUpdate(updated.id);
    let reminderWarning = "";
    if (isMongoConnected()) {
      try {
        await NotificationJob.updateMany({
          eventId: String(event.id),
          status: { $in: ["pending", "processing"] },
          kind: { $in: ["rsvp-reminder-1h", "rsvp-reminder-30m", "rsvp-reminder-start", "custom-reminder"] }
        }, { $set: { status: "cancelled", leaseUntil: null, lastError: "Event ended by its organizer." } }).exec();
      } catch (error) {
        console.error("Event ended, but queued attendee reminders could not be cancelled.", error);
        reminderWarning = "The event ended, but some queued reminders could not be cancelled yet.";
      }
    }
    return response.json({
      event: toPublicEvent(updated),
      message: "Event ended.",
      ...(reminderWarning ? { warning: reminderWarning } : {})
    });
  } catch (error) {
    if (error.code === "EVENT_VERSION_CONFLICT") {
      return response.status(409).json({ code: error.code, error: error.message });
    }
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Your session is no longer valid." });
    }
    console.error("Organizer could not end the event.", error);
    return response.status(500).json({ error: "Unable to end this event right now." });
  }
});

app.delete("/api/events/:eventId", async (request, response) => {
  try {
    const user = await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Sign in before deleting an event." });
    const event = await findStoredEvent(request.params.eventId);
    if (!event) return response.status(404).json({ error: "Event not found." });
    if (String(event.createdByUserId || "") !== String(user._id || user.id)) {
      return response.status(403).json({ error: "Only the account that created this event can delete it." });
    }
    const eventEnded = (eventEndDate(event)?.getTime() ?? NaN) <= Date.now();
    if (["Published", "Live"].includes(event.status) && !eventEnded) {
      const cancelledAt = new Date();
      const cancelledEvent = {
        ...event,
        status: "Cancelled",
        cancelledAt: cancelledAt.toISOString(),
        cancellationExpiresAt: new Date(cancelledAt.getTime() + (7 * 24 * 60 * 60_000)).toISOString(),
        updatedAt: cancelledAt.toISOString()
      };
      await storeEvent(cancelledEvent, [
        createNotificationOutboxIntent("event-cancelled", cancelledEvent, { version: cancelledEvent.updatedAt })
      ]);
      void cancelEventEndedRecapPrompts(event.id).catch((error) => console.error("Event-end recap notification could not be cancelled.", error));
      if (isMongoConnected()) {
        await NotificationJob.updateMany({
          eventId: String(event.id),
          status: { $in: ["pending", "processing"] },
          kind: { $in: ["rsvp-reminder-1h", "rsvp-reminder-30m", "rsvp-reminder-start", "custom-reminder"] }
        }, { $set: { status: "cancelled", leaseUntil: null } }).exec();
      }
      if (!isMongoConnected()) {
        try {
          const recipients = await getEventNotificationAudience(cancelledEvent, true);
          await enqueueNotifications(recipients, {
            idempotencyKey: `event-cancelled:${event.id}`,
            event: cancelledEvent,
            kind: "event-cancellation",
            title: "Event cancellation notice",
            message: `⚠️ CANCELLATION NOTICE: ${event.title} has been called off. Tap to view details.`
          });
        } catch (error) {
          console.error("Event cancellation was saved, but audience notifications could not be queued.", error);
        }
      }
      return response.json({ message: "Cancellation notice sent. The event is no longer in the public feed and remains in your profile for seven days.", cancelled: true });
    }
    await deleteStoredEvent(event.id);
    return response.json({
      message: event.status === "Draft" ? "Draft deleted." : "Event removed from your profile.",
      removed: true
    });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Your session is no longer valid. Sign in again." });
    }
    console.error("Event deletion failed.", error);
    return response.status(500).json({ error: "Unable to delete this event right now." });
  }
});

app.post("/api/events/:eventId/announcements", eventMutationRateLimit, async (request, response) => {
  try {
    const user = request.rateLimitUser || await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Sign in before sending an event announcement." });
    if (!isMongoConnected()) return response.status(503).json({ error: "Organizer broadcasts require the shared MongoDB notification queue." });
    const event = await findStoredEvent(request.params.eventId);
    if (!event || !["Published", "Live"].includes(event.status)) return response.status(404).json({ error: "This published event is not available." });
    if (String(event.createdByUserId || "") !== String(user._id || user.id)) {
      return response.status(403).json({ error: "Only the event organizer can send a broadcast." });
    }
    const message = typeof request.body?.message === "string" ? request.body.message.trim() : "";
    if (!message || message.length > 240) return response.status(400).json({ error: "Enter an announcement of 1–240 characters." });
    const now = new Date();
    const cooldownBoundary = new Date(now.getTime() - 60_000);
    const claimedEvent = await EventRecord.findOneAndUpdate({
      eventId: String(event.id),
      ownerUserId: String(user._id || user.id),
      $or: [
        { lastAnnouncementAt: null },
        { lastAnnouncementAt: { $exists: false } },
        { lastAnnouncementAt: { $lte: cooldownBoundary } }
      ]
    }, { $set: { lastAnnouncementAt: now } }, { new: true }).exec();
    if (!claimedEvent) return response.status(429).json({ error: "Please wait one minute between announcements for this event." });
    const recipients = await getEventNotificationAudience(event, true);
    const pushReadyDeviceCount = recipients.length
      ? await PushDevice.countDocuments({ userId: { $in: recipients }, platform: "web", enabled: true }).exec()
      : 0;
    await enqueueNotifications(recipients, {
      idempotencyKey: `organizer-announcement:${event.id}:${now.toISOString()}`,
      event,
      kind: "organizer-announcement",
      title: `Update: ${event.title}`,
      message
    });
    return response.status(202).json({
      queued: true,
      recipientCount: recipients.length,
      pushReadyDeviceCount,
      pushConfigured: getVapidConfiguration().valid
    });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) return response.status(401).json({ error: "Session is no longer valid." });
    console.error("Organizer event announcement failed.", error);
    return response.status(500).json({ error: "Unable to send the event announcement right now." });
  }
});

app.post("/api/events/:eventId/recap-photos", recapUploadRateLimit, async (request, response) => {
  try {
    const user = request.rateLimitUser || await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Sign in before uploading event recap photos." });
    if (!isMongoConnected()) return response.status(503).json({ error: "Recap uploads require the shared MongoDB database." });
    const event = await findStoredEvent(request.params.eventId);
    if (!event || !["Published", "Live"].includes(event.status)) return response.status(404).json({ error: "This event cannot accept recap photos." });
    if (String(event.createdByUserId || "") !== String(user._id || user.id)) {
      return response.status(403).json({ error: "Only the event organizer can upload recap photos." });
    }
    const eventEnd = eventEndDate(event);
    if (!eventEnd || eventEnd.getTime() > Date.now()
      || Date.now() - eventEnd.getTime() > 7 * 24 * 60 * 60_000) {
      return response.status(409).json({ error: "Recap photos can be uploaded after the event ends and for up to seven days." });
    }
    const photos = Array.isArray(request.body?.photos) ? request.body.photos : [];
    if (!photos.length || photos.length > 5) {
      return response.status(400).json({ error: "Choose between one and five compressed recap photos." });
    }
    const currentPhotos = Array.isArray(event.recapPhotos) ? event.recapPhotos : [];
    if (currentPhotos.length + photos.length > 5) {
      return response.status(400).json({ error: "An event recap can contain at most five photos." });
    }
    const userId = String(user._id || user.id);
    const expectedFolder = `futapulse/users/${userId}/event-recaps/${event.id}/`;
    const normalizedPhotos = [];
    for (const photo of photos) {
      if (!photo || typeof photo !== "object" || Array.isArray(photo)
        || !isOwnedCloudinaryImageUrl(photo.secure_url, userId, "event-recap", event.id)
        || typeof photo.public_id !== "string" || !photo.public_id.startsWith(expectedFolder)
        || photo.format !== "webp"
        || !Number.isInteger(photo.width) || photo.width < 1 || photo.width > 1600
        || !Number.isInteger(photo.height) || photo.height < 1 || photo.height > 1600) {
        return response.status(400).json({ error: "A recap photo must be a compressed WebP uploaded to your event media folder." });
      }
      normalizedPhotos.push({
        url: photo.secure_url,
        width: photo.width,
        height: photo.height,
        format: "webp"
      });
    }
    const recapPublishedAt = new Date().toISOString();
    const updated = {
      ...event,
      recapPhotos: [...currentPhotos, ...normalizedPhotos],
      recapPublishedAt,
      updatedAt: new Date().toISOString()
    };
    await storeEvent(updated, currentPhotos.length === 0
      ? [createNotificationOutboxIntent("event-recap-published", updated, { version: updated.updatedAt })]
      : []);
    if (currentPhotos.length === 0) {
      try {
        if (!isMongoConnected()) {
          const recipients = await User.find({ emailVerified: true }).select("_id").lean().exec();
          await enqueueNotifications(recipients.map((recipient) => recipient._id), {
            idempotencyKey: `event-recap:${event.id}`,
            event: updated,
            kind: "event-recap",
            title: "Relive the vibe!",
            message: `Relive the vibe! Photos from ${event.title} are now live. Tap to check out the recap.`,
            universal: true
          });
        }
      } catch (error) {
        console.error("Recap photos were saved, but the universal recap notification could not be queued.", error);
      }
    }
    return response.status(201).json({ event: toPublicEvent(updated), uploadedCount: normalizedPhotos.length });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) return response.status(401).json({ error: "Session is no longer valid." });
    console.error("Event recap photo registration failed.", error);
    return response.status(500).json({ error: "Unable to publish these recap photos right now." });
  }
});

function isFutapulseAdmin(user) {
  return user?.emailVerified === true
    && String(user.email || "").trim().toLowerCase() === FUTAPULSE_ADMIN_EMAIL;
}

app.get("/api/admin/cloudinary/verify", async (request, response) => {
  try {
    const reviewer = await getAuthenticatedUser(request);
    if (!reviewer) return response.status(401).json({ error: "Authentication required." });
    if (!isFutapulseAdmin(reviewer)) return response.status(403).json({ error: "Only the authorized FUTApulse account can verify Cloudinary configuration." });

    const missingVariables = getMissingCloudinaryVariables();
    if (missingVariables.length) {
      return response.status(503).json({
        configured: false,
        valid: false,
        category: "missing_credentials",
        missingVariables
      });
    }

    configureCloudinary();
    try {
      await cloudinary.api.ping({ timeout: 10_000 });
      return response.json({ configured: true, valid: true });
    } catch (error) {
      const category = classifyCloudinaryError(error);
      console.error("Cloudinary credential verification failed.", {
        category,
        status: Number(error?.http_code || error?.statusCode) || null
      });
      return response.status(502).json({
        configured: true,
        valid: false,
        category,
        error: cloudinaryErrorMessage(error, "Cloudinary")
      });
    }
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Your session is no longer valid." });
    }
    console.error("Cloudinary credential verification could not run.", error);
    return response.status(500).json({ error: "Unable to verify Cloudinary configuration right now." });
  }
});

app.post("/api/events/:eventId/report", eventReportRateLimit, async (request, response) => {
  try {
    const user = request.rateLimitUser || await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Sign in before reporting an event." });
    const database = isMongoConnected() ? { users: [], events: [] } : readDatabase();
    const event = await findStoredEvent(request.params.eventId);
    if (!event || !["Published", "Live"].includes(event.status)) return response.status(404).json({ error: "This event is no longer available to report." });
    const reporterId = String(user._id || user.id);
    if (String(event.createdByUserId || "") === reporterId) return response.status(403).json({ error: "You cannot report your own event." });

    const allowedReasons = new Set(["misleading", "inappropriate", "duplicate", "other"]);
    const reason = allowedReasons.has(request.body?.reason) ? request.body.reason : "other";
    const details = typeof request.body?.details === "string" ? request.body.details.trim().slice(0, 500) : "";
    const reports = await listStoredReports();
    let reportCase = reports.find((item) => String(item.eventId) === String(event.id));
    if (!reportCase) {
      reportCase = { eventId: event.id, posterUserId: String(event.createdByUserId || ""), reporterIds: [], reports: [], status: "collecting", emailSentAt: null, createdAt: new Date().toISOString() };
    }
    if (["ignored", "banned"].includes(reportCase.status)) {
      reportCase.previousReviews = [...(reportCase.previousReviews || []), { status: reportCase.status, reporterIds: reportCase.reporterIds, reports: reportCase.reports, reviewedAt: reportCase.reviewedAt, reviewerEmail: reportCase.reviewerEmail }];
      reportCase.reporterIds = [];
      reportCase.reports = [];
      reportCase.status = "collecting";
      reportCase.emailSentAt = null;
      reportCase.reviewedAt = null;
      reportCase.reviewerEmail = "";
    }
    if (reportCase.status !== "collecting" && !(reportCase.status === "pending_review" && !reportCase.emailSentAt)) return response.status(409).json({ error: "This event has already been sent for review." });
    const alreadyReported = reportCase.reporterIds.includes(reporterId);
    if (alreadyReported && !(reportCase.status === "pending_review" && !reportCase.emailSentAt)) return response.status(409).json({ error: "You have already reported this event." });

    if (!alreadyReported) {
      reportCase.reporterIds.push(reporterId);
      reportCase.reports.push({ reporterUserId: reporterId, reporterUsername: user.username, reason, details, createdAt: new Date().toISOString() });
    }
    if (reportCase.reporterIds.length >= EVENT_REPORT_REVIEW_THRESHOLD) reportCase.status = "pending_review";
    await storeReport(reportCase);

    if (reportCase.status === "pending_review" && !reportCase.emailSentAt) {
      const reportUrl = new URL(FRONTEND_URL);
      reportUrl.searchParams.set("event", event.id);
      reportUrl.searchParams.set("category", event.category || "all");
      reportUrl.hash = "home";
      try {
        await deliverEmail({
          to: FUTAPULSE_ADMIN_EMAIL,
          subject: `FUTApulse event needs review: ${event.title}`,
          text: [
            `This event received ${reportCase.reporterIds.length} reports and is waiting for your review. No action has been taken.`,
            "",
            `Event: ${event.title}`,
            `Organizer: ${event.organizerName || "Campus Organizer"}`,
            `Category: ${event.category}`,
            `Venue: ${event.venue}`,
            `Starts: ${event.date}`,
            `Ends: ${event.endTime || "11:59 PM WAT on the start date"}`,
            `Reports: ${reportCase.reporterIds.length}`,
            "",
            `Open the event in FUTApulse: ${reportUrl.toString()}`,
            "Sign in with the developer FUTApulse account, then open Profile options > Reported event review to choose Ban or Ignore."
          ].join("\n")
        });
        reportCase.emailSentAt = new Date().toISOString();
        await storeReport(reportCase);
      } catch (emailError) {
        console.error("Event report reached the review threshold, but the email could not be sent.", emailError);
        return response.status(503).json({ error: "Your report was saved, but the review email could not be sent. Please try again later." });
      }
    }
    return response.status(alreadyReported ? 200 : 201).json({ message: alreadyReported ? "The review email was retried." : "Thanks. Your report has been recorded.", reportCount: reportCase.reporterIds.length, sentForReview: reportCase.status === "pending_review" });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) return response.status(401).json({ error: "Your session is no longer valid. Sign in again." });
    console.error("Event report submission failed.", error);
    return response.status(500).json({ error: "Unable to submit this report right now." });
  }
});

app.get("/api/admin/event-reports", async (request, response) => {
  try {
    const reviewer = await getAuthenticatedUser(request);
    if (!reviewer) return response.status(401).json({ error: "Authentication required." });
    if (!isFutapulseAdmin(reviewer)) return response.status(403).json({ error: "Only the authorized FUTApulse account can review event reports." });
    const database = isMongoConnected() ? { users: [], events: [] } : readDatabase();
    const pendingCases = (await listStoredReports()).filter((item) => item.status === "pending_review");
    const allEvents = await listStoredEvents();
    const events = await decorateEventsWithCurrentOrganizers(pendingCases.map((item) => allEvents.find((event) => String(event.id) === String(item.eventId))).filter(Boolean), database);
    const eventsById = new Map(events.map((event) => [event.id, event]));
    return response.json({ reports: pendingCases.filter((item) => eventsById.has(item.eventId)).map((item) => ({ ...item, event: eventsById.get(item.eventId) })) });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) return response.status(401).json({ error: "Your session is no longer valid. Sign in again." });
    console.error("Event report review queue failed.", error);
    return response.status(500).json({ error: "Unable to load event reports." });
  }
});

app.post("/api/admin/event-reports/:eventId/decision", async (request, response) => {
  try {
    const reviewer = await getAuthenticatedUser(request);
    if (!reviewer) return response.status(401).json({ error: "Authentication required." });
    if (!isFutapulseAdmin(reviewer)) return response.status(403).json({ error: "Only the authorized FUTApulse account can review event reports." });
    const decision = request.body?.decision;
    if (!["ban", "ignore"].includes(decision)) return response.status(400).json({ error: "Choose Ban or Ignore." });
    const database = isMongoConnected() ? { users: [], events: [] } : readDatabase();
    const reportCase = (await listStoredReports()).find((item) => String(item.eventId) === String(request.params.eventId) && item.status === "pending_review");
    if (!reportCase) return response.status(404).json({ error: "This event report is no longer awaiting review." });
    const event = await findStoredEvent(reportCase.eventId);
    if (!event) return response.status(404).json({ error: "The reported event could not be found." });
    if (decision === "ban") {
      if (!reportCase.posterUserId) return response.status(409).json({ error: "This event has no verified owner account to ban." });
      const banUntil = new Date(Date.now() + (7 * 24 * 60 * 60 * 1000));
      if (isMongoConnected()) {
        if (!mongoose.isValidObjectId(reportCase.posterUserId)) return response.status(404).json({ error: "The event owner account could not be found." });
        const owner = await User.findById(reportCase.posterUserId).exec();
        if (!owner) return response.status(404).json({ error: "The event owner account could not be found." });
        owner.postingBanUntil = banUntil;
        await owner.save();
      } else {
        const owner = database.users.find((item) => item.id === reportCase.posterUserId);
        if (!owner) return response.status(404).json({ error: "The event owner account could not be found." });
        owner.postingBanUntil = banUntil.toISOString();
      }
      reportCase.status = "banned";
      reportCase.postingBanUntil = banUntil.toISOString();
    } else {
      reportCase.status = "ignored";
    }
    reportCase.reviewedAt = new Date().toISOString();
    reportCase.reviewerEmail = reviewer.email;
    await storeReport(reportCase);
    return response.json({ message: decision === "ban" ? "The event owner is blocked from posting for seven days." : "The reports were dismissed with no penalty.", decision, eventId: event.id });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) return response.status(401).json({ error: "Your session is no longer valid. Sign in again." });
    console.error("Event report decision failed.", error);
    return response.status(500).json({ error: "Unable to apply this review decision." });
  }
});

app.post("/api/events/:eventId/register", eventInteractionRateLimit, async (request, response) => {
  try {
    const user = await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Sign in to register for this event." });
    const eventId = String(request.params.eventId);
    const event = await findStoredEvent(eventId);
    if (!event || !["Published", "Live"].includes(event.status)) {
      return response.status(404).json({ error: "This event is no longer available for registration." });
    }
    if (!isWithinEventDisplayWindow(event)) {
      return response.status(409).json({ error: "Registration is closed because this event has ended." });
    }
    if (!registrationIsRequired(event)) {
      return response.status(409).json({ error: "This event does not require custom registration." });
    }
    const validatedAnswers = validateRegistrationAnswers(event.registrationFields || [], request.body?.answers);
    if (validatedAnswers.error) return response.status(400).json({ error: validatedAnswers.error });
    const userId = String(user._id || user.id);
    const now = new Date();
    let registration;
    let newlyAttending = false;
    if (isMongoConnected()) {
      if (!mongoose.isValidObjectId(userId)) {
        return response.status(401).json({ error: "Your session is no longer valid. Sign in again." });
      }
      const eventDocument = await EventRecord.findOne({ eventId }).select("_id").lean().exec();
      if (!eventDocument) return response.status(404).json({ error: "Event not found." });
      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          const currentEventDocument = await EventRecord.findOne({ eventId })
            .select("_id status record manuallyEndedAt")
            .session(session)
            .lean()
            .exec();
          if (!currentEventDocument) {
            const unavailable = new Error("This event is no longer available for registration.");
            unavailable.code = "EVENT_REGISTRATION_UNAVAILABLE";
            throw unavailable;
          }
          const currentEvent = {
            ...currentEventDocument.record,
            status: currentEventDocument.status,
            manuallyEndedAt: currentEventDocument.manuallyEndedAt || currentEventDocument.record?.manuallyEndedAt
          };
          if (!["Published", "Live"].includes(currentEvent.status) || !isWithinEventDisplayWindow(currentEvent)) {
            const closed = new Error("Registration is closed because this event has ended.");
            closed.code = "EVENT_REGISTRATION_CLOSED";
            throw closed;
          }
          [registration] = await EventRegistration.create([{
            eventId: currentEventDocument._id,
            userId: new mongoose.Types.ObjectId(userId),
            answers: validatedAnswers.value,
            createdAt: now
          }], { session });
          const action = { eventId, userId, type: "rsvp" };
          newlyAttending = !(await EngagementAction.exists(action).session(session));
          await EngagementAction.updateOne(action, {
            $set: {
              faculty: String(user.profile?.faculty || "").trim().slice(0, 80),
              department: String(user.profile?.department || "").trim().slice(0, 100)
            }
          }, { upsert: true, session }).exec();
        });
      } catch (error) {
        if (error.code === 11000) {
          return response.status(409).json({ error: "You are already registered for this event." });
        }
        if (error.code === "EVENT_REGISTRATION_UNAVAILABLE") {
          return response.status(404).json({ error: error.message });
        }
        if (error.code === "EVENT_REGISTRATION_CLOSED") {
          return response.status(409).json({ error: error.message });
        }
        throw error;
      } finally {
        await session.endSession();
      }
      if (newlyAttending) {
        try {
          const customReminder = await EngagementAction.findOne({ eventId, userId, type: "reminder" })
            .select("customReminderAt").lean().exec();
          await scheduleDefaultRsvpReminders(event, userId, Boolean(customReminder?.customReminderAt));
          await notifyRsvpSocialProof(event);
        } catch (error) {
          console.error("Custom event registration succeeded, but RSVP notifications could not be scheduled.", error);
        }
      }
    } else {
      const database = readDatabase();
      const registrations = Array.isArray(database.eventRegistrations) ? database.eventRegistrations : [];
      if (registrations.some((item) => String(item.eventId) === eventId && String(item.userId) === userId)) {
        return response.status(409).json({ error: "You are already registered for this event." });
      }
      registration = {
        id: crypto.randomUUID(),
        eventId,
        userId,
        answers: validatedAnswers.value,
        createdAt: now.toISOString()
      };
      registrations.push(registration);
      database.eventRegistrations = registrations;
      const storedEvent = database.events.find((item) => String(item.id) === eventId);
      if (!storedEvent) return response.status(404).json({ error: "Event not found." });
      const attendees = Array.isArray(storedEvent.attendeeUserIds) ? storedEvent.attendeeUserIds.map(String) : [];
      newlyAttending = !attendees.includes(userId);
      if (newlyAttending) {
        storedEvent.attendeeUserIds = [...new Set([...attendees, userId])];
        storedEvent.rsvpCount = storedEvent.attendeeUserIds.length;
        storedEvent.turnoutCount = storedEvent.rsvpCount;
      }
      writeDatabase(database);
    }
    const updatedEvent = (await listStoredEvents(userId)).find((item) => String(item.id) === eventId);
    if (!updatedEvent) return response.status(404).json({ error: "Event not found." });
    const [decoratedEvent] = await decorateEventsWithCurrentOrganizers([updatedEvent], { users: [], events: [] });
    const hotEligibleUserCount = await getHotEligibleUserCount();
    const publicRegistration = {
      id: String(registration._id || registration.id),
      answers: registration.answers,
      createdAt: new Date(registration.createdAt).toISOString()
    };
    return response.status(201).json({
      registration: publicRegistration,
      event: toPublicEvent(withHotStatus(decoratedEvent, hotEligibleUserCount), userId)
    });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Your session is no longer valid. Sign in again." });
    }
    console.error("Custom event registration failed.", error);
    return response.status(500).json({ error: "Unable to complete this event registration right now." });
  }
});

app.get("/api/events/:eventId/registrations", async (request, response) => {
  try {
    const user = await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Sign in to view event registrations." });
    const eventId = String(request.params.eventId);
    const event = await findStoredEvent(eventId);
    if (!event) return response.status(404).json({ error: "Event not found." });
    if (String(event.createdByUserId || "") !== String(user._id || user.id)) {
      return response.status(403).json({ error: "Only the event organizer can view attendee registrations." });
    }
    const rawLimit = request.query.limit === undefined ? "50" : String(request.query.limit);
    if (!/^\d{1,3}$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 100) {
      return response.status(400).json({ error: "Registration page limit must be a whole number between 1 and 100." });
    }
    const cursor = request.query.cursor === undefined ? null : parseRegistrationCursor(String(request.query.cursor));
    if (request.query.cursor !== undefined && !cursor) {
      return response.status(400).json({ error: "Registration page cursor is invalid. Refresh and try again." });
    }
    if (cursor && isMongoConnected() && !mongoose.isValidObjectId(cursor.id)) {
      return response.status(400).json({ error: "Registration page cursor is invalid. Refresh and try again." });
    }
    const limit = Number(rawLimit);
    let rows;
    if (isMongoConnected()) {
      const eventDocument = await EventRecord.findOne({ eventId }).select("_id").lean().exec();
      if (!eventDocument) return response.status(404).json({ error: "Event not found." });
      const filter = { eventId: eventDocument._id };
      if (cursor) {
        filter.$or = [
          { createdAt: { $lt: cursor.createdAt } },
          { createdAt: cursor.createdAt, _id: { $lt: new mongoose.Types.ObjectId(cursor.id) } }
        ];
      }
      rows = await EventRegistration.find(filter)
        .select("userId answers createdAt")
        .populate({ path: "userId", select: "username profile.name profile.faculty profile.level" })
        .sort({ createdAt: -1, _id: -1 })
        .limit(limit + 1)
        .lean()
        .exec();
    } else {
      const database = readDatabase();
      const usersById = new Map((database.users || []).map((item) => [String(item.id), item]));
      rows = (database.eventRegistrations || [])
        .filter((item) => String(item.eventId) === eventId)
        .filter((item) => !cursor
          || new Date(item.createdAt).getTime() < cursor.createdAt.getTime()
          || new Date(item.createdAt).getTime() === cursor.createdAt.getTime()
            && String(item.id).localeCompare(cursor.id) < 0)
        .sort((first, second) => new Date(second.createdAt).getTime() - new Date(first.createdAt).getTime()
          || String(second.id).localeCompare(String(first.id)))
        .slice(0, limit + 1)
        .map((item) => {
          const attendee = usersById.get(String(item.userId));
          return {
            ...item,
            userId: attendee ? {
              _id: attendee.id,
              username: attendee.username,
              profile: attendee.profile || {}
            } : null
          };
        });
    }
    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const registrations = pageRows.map((item) => ({
        user: item.userId ? {
          id: String(item.userId._id || item.userId.id),
          username: item.userId.username,
          name: item.userId.profile?.name || item.userId.username,
          faculty: item.userId.profile?.faculty || "",
          level: item.userId.profile?.level || ""
        } : null,
        answers: item.answers,
        createdAt: new Date(item.createdAt).toISOString()
      }));
    response.set("Cache-Control", "private, no-store");
    return response.json({
      registrations,
      registrationFields: Array.isArray(event.registrationFields) ? event.registrationFields : [],
      hasMore,
      nextCursor: hasMore && pageRows.length ? encodeRegistrationCursor(pageRows[pageRows.length - 1]) : null
    });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Your session is no longer valid. Sign in again." });
    }
    console.error("Event registrations could not be fetched.", error);
    return response.status(500).json({ error: "Unable to load event registrations right now." });
  }
});

app.patch("/api/events/:eventId/engagement", eventInteractionRateLimit, async (request, response) => {
  try {
  const type = request.body?.type;
  const counter = ENGAGEMENT_COUNTERS[type];
  if (!counter) {
    return response.status(400).json({ error: "Engagement type must be one of: flame, reminder, rsvp." });
  }
  let user = null;
  try {
    user = await getAuthenticatedUser(request);
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Your session is no longer valid. Sign in again." });
    }
    throw error;
  }
  if (!user) return response.status(401).json({ error: "Sign in to update an event interaction." });
  if (type === "rsvp" && typeof request.body?.attending !== "boolean") {
    return response.status(400).json({ error: "Attendance must be set to coming or not coming." });
  }
  if (type !== "rsvp" && typeof request.body?.enabled !== "boolean") {
    return response.status(400).json({ error: "Hype and reminder interactions must specify enabled as true or false." });
  }

  const eventId = String(request.params.eventId);
  const userId = String(user._id || user.id);
  const enabled = type === "rsvp" ? request.body.attending : request.body.enabled;
  if (isMongoConnected()) {
    const event = await findStoredEvent(eventId);
    if (!event) return response.status(404).json({ error: "Event not found." });
    if (type === "rsvp" && enabled
      && (!["Published", "Live"].includes(event.status) || !isWithinEventDisplayWindow(event))) {
      return response.status(409).json({ error: "Attendance can no longer be changed because this event has ended." });
    }
    if (type === "rsvp" && enabled && registrationIsRequired(event)) {
      return response.status(409).json({
        code: "CUSTOM_REGISTRATION_REQUIRED",
        error: "Complete this event's custom registration form before confirming attendance."
      });
    }
    const action = { eventId, userId, type };
    const wasEnabled = Boolean(await EngagementAction.exists(action));
    if (enabled && !wasEnabled) {
      try {
        await EngagementAction.updateOne(action, {
          $set: {
            faculty: String(user.profile?.faculty || "").trim().slice(0, 80),
            department: String(user.profile?.department || "").trim().slice(0, 100)
          }
        }, { upsert: true }).exec();
      } catch (error) {
        // The unique compound index makes repeated or racing enables idempotent.
        if (error.code !== 11000) throw error;
      }
    } else if (!enabled) {
      await EngagementAction.deleteOne(action).exec();
      if (type === "rsvp") {
        const eventDocument = await EventRecord.findOne({ eventId }).select("_id").lean().exec();
        if (eventDocument) {
          await EventRegistration.deleteOne({
            eventId: eventDocument._id,
            userId: new mongoose.Types.ObjectId(userId)
          }).exec();
        }
      }
    }
    if (type === "rsvp" && enabled && !wasEnabled) {
      try {
        const customReminder = await EngagementAction.findOne({ eventId, userId, type: "reminder" })
          .select("customReminderAt").lean().exec();
        await scheduleDefaultRsvpReminders(event, userId, Boolean(customReminder?.customReminderAt));
        await notifyRsvpSocialProof(event);
      } catch (error) {
        console.error("RSVP succeeded, but event notifications could not be scheduled.", error);
      }
    } else if (type === "rsvp" && !enabled) {
      try {
        await cancelUserEventNotifications(eventId, userId, ["rsvp-reminder-1h", "rsvp-reminder-30m", "rsvp-reminder-start"]);
      } catch (error) {
        console.error("RSVP was removed, but its scheduled reminders could not be cancelled.", error);
      }
    } else if (type === "reminder" && !enabled) {
      try {
        await cancelUserEventNotifications(eventId, userId, ["custom-reminder", "rsvp-reminder-start"]);
        if (await EngagementAction.exists({ eventId, userId, type: "rsvp" })) {
          await scheduleDefaultRsvpReminders(event, userId);
        }
      } catch (error) {
        console.error("Reminder was removed, but its scheduled notification could not be cancelled.", error);
      }
    }
    const updatedEvent = (await listStoredEvents(userId)).find((item) => String(item.id) === eventId);
    if (!updatedEvent) return response.status(404).json({ error: "Event not found." });
    const [decoratedEvent] = await decorateEventsWithCurrentOrganizers([updatedEvent], { users: [], events: [] });
    const hotEligibleUserCount = await getHotEligibleUserCount();
    return response.json({ event: toPublicEvent(withHotStatus(decoratedEvent, hotEligibleUserCount), userId) });
  }

  const database = readDatabase();
  const eventIndex = database.events.findIndex((item) => String(item.id) === eventId);
  if (eventIndex < 0) return response.status(404).json({ error: "Event not found." });
  const event = database.events[eventIndex];
  if (type === "rsvp" && enabled
    && (!["Published", "Live"].includes(event.status) || !isWithinEventDisplayWindow(event))) {
    return response.status(409).json({ error: "Attendance can no longer be changed because this event has ended." });
  }
  if (type === "rsvp" && enabled && registrationIsRequired(event)) {
    return response.status(409).json({
      code: "CUSTOM_REGISTRATION_REQUIRED",
      error: "Complete this event's custom registration form before confirming attendance."
    });
  }
  let changed = false;
  if (type === "rsvp") {
    const attendeeUserIds = Array.isArray(event.attendeeUserIds) ? event.attendeeUserIds.map(String) : [];
    const alreadyAttending = attendeeUserIds.includes(userId);
    if (alreadyAttending !== enabled) {
      event.attendeeUserIds = enabled
        ? [...new Set([...attendeeUserIds, userId])]
        : attendeeUserIds.filter((attendeeId) => attendeeId !== userId);
      const attendanceDelta = enabled ? 1 : -1;
      event.rsvpCount = Math.max(0, (Number(event.rsvpCount ?? event.turnoutCount) || 0) + attendanceDelta);
      event.turnoutCount = event.rsvpCount;
      const faculty = String(user.profile?.faculty || "").trim().slice(0, 80);
      if (faculty) event.turnoutBreakdown = updateFacultyTurnoutBreakdown(event.turnoutBreakdown, faculty, attendanceDelta);
      changed = true;
    }
    if (!enabled) {
      database.eventRegistrations = (database.eventRegistrations || []).filter((item) =>
        String(item.eventId) !== eventId || String(item.userId) !== userId);
      changed = true;
    }
  } else {
    const userIdsKey = type === "flame" ? "hypedUserIds" : "reminderUserIds";
    const userIds = Array.isArray(event[userIdsKey]) ? [...new Set(event[userIdsKey].map(String))] : [];
    const wasEnabled = userIds.includes(userId);
    if (wasEnabled !== enabled) {
      event[userIdsKey] = enabled ? [...userIds, userId] : userIds.filter((id) => id !== userId);
      event[counter] = Math.max(0, (Number(event[counter]) || 0) + (enabled ? 1 : -1));
      changed = true;
    }
  }
  if (changed) {
    event.updatedAt = new Date().toISOString();
    writeDatabase(database);
  }
  const [updatedEvent] = await decorateEventsWithCurrentOrganizers([event], database);
  const hotEligibleUserCount = await getHotEligibleUserCount(database);
  return response.json({ event: toPublicEvent(withHotStatus(updatedEvent, hotEligibleUserCount), userId) });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return response.status(401).json({ error: "Your session is no longer valid. Sign in again." });
    }
    console.error("Event engagement update failed.", error);
    return response.status(500).json({ error: "Unable to update this event interaction right now." });
  }
});

app.post("/api/events/:eventId/reminders/schedule", eventInteractionRateLimit, async (request, response) => {
  try {
    const user = await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Sign in to schedule an event reminder." });
    if (!isMongoConnected()) return response.status(503).json({ error: "Durable reminders require the shared MongoDB database. Configure MONGO_URI and retry." });
    const event = await findStoredEvent(request.params.eventId);
    if (!event || !["Published", "Live"].includes(event.status)) return response.status(404).json({ error: "This event is no longer available." });
    const notifyAt = typeof request.body?.notifyAt === "string" ? request.body.notifyAt : "";
    if (!Number.isFinite(new Date(notifyAt).getTime())) return response.status(400).json({ error: "Choose a valid reminder time." });
    const userId = String(user._id || user.id);
    const reminderAt = new Date(notifyAt);
    await scheduleCustomEventReminder(event, userId, reminderAt);
    await EngagementAction.updateOne(
      { eventId: String(event.id), userId, type: "reminder" },
      { $set: { faculty: String(user.profile?.faculty || "").trim().slice(0, 80), department: String(user.profile?.department || "").trim().slice(0, 100), customReminderAt: reminderAt } },
      { upsert: true }
    ).exec();
    await scheduleDefaultRsvpReminders(event, userId, true);
    return response.status(201).json({ scheduled: true, notifyAt: reminderAt.toISOString() });
  } catch (error) {
    if (error.message?.includes("Choose a reminder time")) return response.status(400).json({ error: error.message });
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) return response.status(401).json({ error: "Session is no longer valid." });
    console.error("Custom event reminder scheduling failed.", error);
    return response.status(500).json({ error: "Unable to schedule this reminder right now." });
  }
});

app.post("/api/events/:eventId/hype", eventInteractionRateLimit, async (request, response) => {
  try {
    const user = await getAuthenticatedUser(request);
    if (!user) return response.status(401).json({ error: "Sign in to hype this event." });
    if (typeof request.body?.enabled !== "boolean") return response.status(400).json({ error: "Specify whether hype should be turned on or off." });
    const eventId = String(request.params.eventId);
    const userId = String(user._id || user.id);
    if (isMongoConnected()) {
      const event = await findStoredEvent(eventId);
      if (!event) return response.status(404).json({ error: "Event not found." });
      const action = { eventId, userId, type: "flame" };
      if (request.body.enabled) {
        try {
          await EngagementAction.updateOne(action, { $set: { faculty: String(user.profile?.faculty || "").trim().slice(0, 80) } }, { upsert: true }).exec();
        } catch (error) {
          if (error.code !== 11000) throw error;
        }
      } else {
        await EngagementAction.deleteOne(action).exec();
      }
      const updatedEvent = (await listStoredEvents(userId)).find((item) => String(item.id) === eventId);
      if (!updatedEvent) return response.status(404).json({ error: "Event not found." });
      const [decoratedEvent] = await decorateEventsWithCurrentOrganizers([updatedEvent], { users: [], events: [] });
      return response.json({ event: toPublicEvent(decoratedEvent, userId), hypeCount: updatedEvent.flameCount || 0 });
    }

    const database = readDatabase();
    const eventIndex = database.events.findIndex((item) => String(item.id) === eventId);
    if (eventIndex < 0) return response.status(404).json({ error: "Event not found." });
    const event = database.events[eventIndex];
    const hypedUserIds = Array.isArray(event.hypedUserIds) ? [...new Set(event.hypedUserIds.map(String))] : [];
    const wasHyped = hypedUserIds.includes(userId);
    if (wasHyped !== request.body.enabled) {
      event.hypedUserIds = request.body.enabled ? [...hypedUserIds, userId] : hypedUserIds.filter((id) => id !== userId);
      event.flameCount = Math.max(0, (Number(event.flameCount) || 0) + (request.body.enabled ? 1 : -1));
      event.updatedAt = new Date().toISOString();
      writeDatabase(database);
    }
    const [updatedEvent] = await decorateEventsWithCurrentOrganizers([event], database);
    const hotEligibleUserCount = await getHotEligibleUserCount(database);
    return response.json({ event: toPublicEvent(withHotStatus(updatedEvent, hotEligibleUserCount), userId), hypeCount: event.flameCount || 0 });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) return response.status(401).json({ error: "Your session is no longer valid. Sign in again." });
    console.error("Event hype update failed.", error);
    return response.status(500).json({ error: "Unable to update event hype right now." });
  }
});

app.get("/api/events/:eventId", async (request, response) => {
  try {
    const authorization = request.get("authorization") || "";
    const user = authorization.startsWith("Bearer ") ? await getAuthenticatedUser(request) : null;
    if (authorization.startsWith("Bearer ") && !user) return response.status(401).json({ error: "Session is no longer valid." });
    const viewerId = user ? String(user._id || user.id) : "";
    const event = await findStoredEvent(request.params.eventId);
    if (!event) return response.status(404).json({ error: "Event not found." });
    const isOwner = Boolean(viewerId && String(event.createdByUserId || "") === viewerId);
    const eventEnd = eventEndDate(event)?.getTime() ?? NaN;
    const ownerEndedRecently = isOwner && Number.isFinite(eventEnd)
      && event.status !== "Cancelled"
      && eventEnd <= Date.now()
      && Date.now() - eventEnd <= 7 * 24 * 60 * 60_000;
    const publicRecapVisible = isPublicRecapVisible(event);
    const cancellationDate = new Date(event.cancelledAt || "").getTime();
    const cancellationVisible = event.status === "Cancelled"
      && Number.isFinite(cancellationDate)
      && Date.now() - cancellationDate <= 7 * 24 * 60 * 60_000;
    if (!cancellationVisible && !publicRecapVisible && !ownerEndedRecently
      && !(["Published", "Live"].includes(event.status) && isWithinEventDisplayWindow(event))) {
      return response.status(404).json({ error: "This event is no longer available." });
    }
    const [decoratedEvent] = await decorateEventsWithCurrentOrganizers([event], isMongoConnected() ? { users: [], events: [] } : readDatabase());
    const chatSummaries = await getEventChatSummaries([String(event.id)]);
    response.set("Cache-Control", "private, max-age=0, must-revalidate");
    response.vary("Authorization");
    return response.json({
      event: {
        ...toPublicEvent(decoratedEvent, viewerId),
        discussionSummary: chatSummaries.get(String(event.id))
      }
    });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) return response.status(401).json({ error: "Session is no longer valid." });
    console.error("Event link request failed.", error);
    return response.status(500).json({ error: "Unable to load this event." });
  }
});

const SEO_CATEGORY_DETAILS = {
  academic: { label: "Academic", color: "#16a34a" },
  tech: { label: "Tech & Innovation", color: "#2563eb" },
  social: { label: "Social & Vibes", color: "#ea580c" },
  religious: { label: "Religious & Fellowship", color: "#64748b" },
  sports: { label: "Sports & Athletics", color: "#dc2626" },
  seminars: { label: "Seminars", color: "#9333ea" }
};
const SEO_INFORMATION_PAGES = {
  about: {
    title: "About FUTApulse | FUTA Campus Events",
    description: "Learn about FUTApulse, a campus event discovery platform for the Federal University of Technology, Akure."
  },
  privacy: {
    title: "Privacy Policy | FUTApulse",
    description: "Read how FUTApulse handles account, event, and notification data and learn about your privacy choices."
  },
  terms: {
    title: "Terms of Service | FUTApulse",
    description: "Review the terms for using FUTApulse to discover and share campus events at FUTA."
  },
  guidelines: {
    title: "Community Guidelines | FUTApulse",
    description: "Read FUTApulse community guidelines for sharing useful, accurate, and respectful campus events."
  },
  contact: {
    title: "Contact FUTApulse | Support",
    description: "Contact the FUTApulse team for support, privacy questions, and feedback about campus event discovery."
  }
};

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeXml(value) {
  return escapeHtml(value);
}

function createEventSlug(value) {
  return String(value || "campus-event")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80) || "campus-event";
}

function safePublicImageUrl(value) {
  const image = String(value || "").trim();
  if (!image || image.startsWith("data:")) return "";
  try {
    const url = new URL(image, CANONICAL_FRONTEND_URL);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : "";
  } catch {
    return "";
  }
}

function getPublicEventSeoData(event) {
  const category = SEO_CATEGORY_DETAILS[String(event.category || "").toLowerCase()] || {
    label: "Campus Event",
    color: "#9333ea"
  };
  const title = String(event.title || "Campus event").trim().slice(0, 120);
  const organizerName = String(event.organizerName || event.organizer?.name || "FUTA community").trim().slice(0, 120);
  const start = eventStartDate(event);
  const end = parseCampusDateTime(event.endTime);
  const dateFormatter = new Intl.DateTimeFormat("en-NG", {
    timeZone: "Africa/Lagos",
    dateStyle: "full",
    timeStyle: "short"
  });
  const schedule = start ? dateFormatter.format(start) : "";
  const venue = String(event.venue || "").trim().slice(0, 120);
  const activity = String(event.activity || "").replace(/\s+/g, " ").trim().slice(0, 220);
  const description = [
    `${category.label} event at FUTA: ${activity || title}.`,
    schedule ? `When: ${schedule}${end ? ` – ${dateFormatter.format(end)}` : ""}.` : "",
    venue ? `Where: ${venue}.` : "",
    `Organized by ${organizerName}.`
  ].filter(Boolean).join(" ").slice(0, 500);
  const eventUrl = new URL(`/events/${encodeURIComponent(String(event.id))}/${createEventSlug(title)}`, CANONICAL_FRONTEND_URL).href;
  const images = Array.isArray(event.bannerImages) ? event.bannerImages : [];
  const image = images.map(safePublicImageUrl).find(Boolean)
    || safePublicImageUrl(event.banner)
    || safePublicImageUrl(event.organizerPicture || event.organizer?.picture)
    || `${CANONICAL_FRONTEND_URL}/icon-512.png`;
  return {
    category,
    title,
    organizerName,
    description,
    eventUrl,
    image,
    schedule,
    venue,
    activity,
    start,
    end
  };
}

function buildEventStructuredData(event, seo) {
  const structuredData = {
    "@context": "https://schema.org",
    "@type": "Event",
    name: seo.title,
    description: seo.description,
    url: seo.eventUrl,
    image: [seo.image],
    eventStatus: event.status === "Cancelled"
      ? "https://schema.org/EventCancelled"
      : "https://schema.org/EventScheduled",
    eventAttendanceMode: event.meetingUrl
      ? "https://schema.org/MixedEventAttendanceMode"
      : "https://schema.org/OfflineEventAttendanceMode",
    organizer: {
      "@type": "Person",
      name: seo.organizerName
    }
  };
  if (seo.start) structuredData.startDate = seo.start.toISOString();
  if (seo.end) structuredData.endDate = seo.end.toISOString();
  if (seo.venue) {
    structuredData.location = {
      "@type": "Place",
      name: seo.venue,
      address: {
        "@type": "PostalAddress",
        addressLocality: "Akure",
        addressRegion: "Ondo State",
        addressCountry: "NG"
      }
    };
  }
  if (event.meetingUrl) structuredData.location = {
    "@type": "VirtualLocation",
    url: event.meetingUrl
  };
  return JSON.stringify(structuredData).replace(/</g, "\\u003c");
}

function renderEventShareHtml(event, seo) {
  const entryPath = path.join(CLIENT_DIST, "index.html");
  if (!fs.existsSync(entryPath)) return "";
  const canonicalUrl = escapeHtml(seo.eventUrl);
  const title = escapeHtml(`${seo.title} | ${seo.category.label} | FUTApulse`);
  const description = escapeHtml(seo.description);
  const image = escapeHtml(seo.image);
  const organizerName = escapeHtml(seo.organizerName);
  const category = escapeHtml(seo.category.label);
  const activity = escapeHtml(seo.activity);
  const schedule = escapeHtml(seo.schedule);
  const venue = escapeHtml(seo.venue);
  const categoryColor = escapeHtml(seo.category.color);
  const schema = buildEventStructuredData(event, seo);
  const metadata = `
    <link rel="canonical" href="${canonicalUrl}" />
    <meta name="description" content="${description}" />
    <meta name="robots" content="index,follow,max-image-preview:large" />
    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="FUTApulse" />
    <meta property="og:title" content="${title}" />
    <meta property="og:description" content="${description}" />
    <meta property="og:url" content="${canonicalUrl}" />
    <meta property="og:image" content="${image}" />
    <meta property="og:image:alt" content="${escapeHtml(seo.title)} — ${category}" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="${title}" />
    <meta name="twitter:description" content="${description}" />
    <meta name="twitter:image" content="${image}" />
    <meta name="twitter:image:alt" content="${escapeHtml(seo.title)} — ${category}" />
    <script type="application/ld+json">${schema}</script>`;
  const landingPage = `
      <main class="seo-event-share" style="--event-category-color:${categoryColor};max-width:760px;margin:6vh auto;padding:24px;color:#f8fafc;background:#0f172a;border-radius:24px;font-family:system-ui,sans-serif">
        <article>
          <a href="https://www.futapulse.com.ng/" style="color:#c4b5fd;text-decoration:none;font-weight:800">FUTApulse · Campus events</a>
          <p style="display:inline-block;margin:24px 0 8px;padding:7px 12px;border-radius:999px;background:var(--event-category-color);font-size:.8rem;font-weight:800">${category}</p>
          <h1 style="margin:0 0 12px;font-size:clamp(2rem,7vw,3.5rem);line-height:1.08">${escapeHtml(seo.title)}</h1>
          <p style="color:#cbd5e1;line-height:1.6">${activity}</p>
          ${image ? `<img src="${image}" alt="${escapeHtml(seo.title)} — ${category}" style="display:block;width:100%;max-height:430px;object-fit:cover;border-radius:18px;margin:20px 0" />` : ""}
          <p style="color:#e2e8f0">${schedule ? `<strong>When:</strong> ${schedule}<br />` : ""}${venue ? `<strong>Where:</strong> ${venue}<br />` : ""}<strong>Organized by:</strong> ${organizerName}</p>
          <a href="${canonicalUrl}?category=${encodeURIComponent(String(event.category || ""))}#home" style="display:inline-block;margin-top:12px;padding:12px 18px;border-radius:12px;background:var(--event-category-color);color:white;text-decoration:none;font-weight:800">View event on FUTApulse</a>
        </article>
      </main>`;
  return fs.readFileSync(entryPath, "utf8")
    .replace(/<title>[\s\S]*?<\/title>/i, `<title>${title}</title>`)
    .replace(/<meta name="description"[^>]*>/i, "")
    .replace(/<meta name="robots"[^>]*>/i, "")
    .replace(/<link rel="canonical"[^>]*>/i, "")
    .replace(/<meta (?:property|name)="(?:og:[^"]+|twitter:[^"]+)"[^>]*>\s*/gi, "")
    .replace(/<\/head>/i, `${metadata}\n  </head>`)
    .replace(/<div id="root">[\s\S]*?<\/div>/i, `<div id="root">${landingPage}</div>`);
}

function renderInformationPageHtml(pageKey, page) {
  const entryPath = path.join(CLIENT_DIST, "index.html");
  if (!fs.existsSync(entryPath)) return "";
  const pageUrl = new URL(`/${pageKey}`, CANONICAL_FRONTEND_URL).href;
  const title = escapeHtml(page.title);
  const description = escapeHtml(page.description);
  const image = `${CANONICAL_FRONTEND_URL}/icon-512.png`;
  const metadata = `
    <link rel="canonical" href="${escapeHtml(pageUrl)}" />
    <meta name="description" content="${description}" />
    <meta name="robots" content="index,follow,max-image-preview:large" />
    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="FUTApulse" />
    <meta property="og:title" content="${title}" />
    <meta property="og:description" content="${description}" />
    <meta property="og:url" content="${escapeHtml(pageUrl)}" />
    <meta property="og:image" content="${image}" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="${title}" />
    <meta name="twitter:description" content="${description}" />
    <meta name="twitter:image" content="${image}" />`;
  const pageContent = `
      <main>
        <h1>${title}</h1>
        <p>${description}</p>
        <a href="${escapeHtml(pageUrl)}">Read ${escapeHtml(page.title.replace(" | FUTApulse", ""))}</a>
        <p><a href="https://www.futapulse.com.ng/">Explore FUTApulse events</a></p>
      </main>`;
  return fs.readFileSync(entryPath, "utf8")
    .replace(/<title>[\s\S]*?<\/title>/i, `<title>${title}</title>`)
    .replace(/<meta name="description"[^>]*>/i, "")
    .replace(/<meta name="robots"[^>]*>/i, "")
    .replace(/<link rel="canonical"[^>]*>/i, "")
    .replace(/<meta (?:property|name)="(?:og:[^"]+|twitter:[^"]+)"[^>]*>\s*/gi, "")
    .replace(/<\/head>/i, `${metadata}\n  </head>`)
    .replace(/<div id="root">[\s\S]*?<\/div>/i, `<div id="root">${pageContent}</div>`);
}

app.get("/seo/pages/:page", (request, response) => {
  const pageKey = String(request.params.page || "").toLowerCase();
  const page = SEO_INFORMATION_PAGES[pageKey];
  if (!page) return response.status(404).type("text/plain").send("Page not found.");
  const html = renderInformationPageHtml(pageKey, page);
  if (!html) return response.status(503).type("text/plain").send("FUTApulse frontend is not built.");
  response.set("Cache-Control", "public, max-age=300, s-maxage=3600, stale-while-revalidate=600")
    .type("html").send(html);
});

app.get("/robots.txt", (request, response) => {
  response.type("text/plain").set("Cache-Control", "public, max-age=300, s-maxage=3600")
    .send([
      "User-agent: *",
      "Allow: /",
      "Disallow: /api/",
      "Disallow: /*?auth=",
      "Sitemap: https://www.futapulse.com.ng/sitemap.xml",
      ""
    ].join("\n"));
});

app.get("/sitemap.xml", async (request, response) => {
  try {
    const now = Date.now();
    const events = (await listStoredEvents()).filter((event) =>
      ["Published", "Live"].includes(event.status)
      && (eventEndDate(event)?.getTime() ?? NaN) > now
      && Number.isFinite(eventStartDate(event)?.getTime())
    );
    const staticUrls = ["/", "/about", "/privacy", "/terms", "/guidelines", "/contact"];
    const entries = [
      ...staticUrls.map((url) => `<url><loc>${escapeXml(new URL(url, CANONICAL_FRONTEND_URL).href)}</loc></url>`),
      ...events.map((event) => {
        const url = new URL(`/events/${encodeURIComponent(String(event.id))}/${createEventSlug(event.title)}`, CANONICAL_FRONTEND_URL).href;
        const updatedAt = new Date(event.updatedAt || event.generatedAt || "");
        const lastmod = Number.isFinite(updatedAt.getTime()) ? `<lastmod>${updatedAt.toISOString().slice(0, 10)}</lastmod>` : "";
        return `<url><loc>${escapeXml(url)}</loc>${lastmod}</url>`;
      })
    ];
    response.type("application/xml").set("Cache-Control", "public, max-age=60, s-maxage=300")
      .send(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${entries.join("")}</urlset>`);
  } catch (error) {
    console.error("SEO sitemap could not be generated.", error);
    return response.status(503).type("text/plain").send("Sitemap temporarily unavailable.");
  }
});

app.get("/seo/events/:eventId/:slug?", async (request, response) => {
  try {
    const event = await findStoredEvent(request.params.eventId);
    if (!event || !["Published", "Live"].includes(event.status) || !isWithinEventDisplayWindow(event)) {
      return response.status(404).type("text/html").send(
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><title>Event unavailable | FUTApulse</title></head><body><main><h1>This event is no longer available.</h1><a href="https://www.futapulse.com.ng/">Explore FUTApulse events</a></main></body></html>'
      );
    }
    const [decoratedEvent] = await decorateEventsWithCurrentOrganizers(
      [event],
      isMongoConnected() ? { users: [], events: [] } : readDatabase()
    );
    const seo = getPublicEventSeoData(decoratedEvent);
    const requestedUrl = new URL(request.originalUrl, CANONICAL_FRONTEND_URL);
    const requestedSlug = String(request.params.slug || "");
    const canonicalSlug = createEventSlug(decoratedEvent.title);
    if (requestedSlug !== canonicalSlug) {
      return response.redirect(308, `${seo.eventUrl}${requestedUrl.search}`);
    }
    const html = renderEventShareHtml(decoratedEvent, seo);
    if (!html) return response.status(503).type("text/plain").send("FUTApulse frontend is not built.");
    response.set("Cache-Control", "public, max-age=60, s-maxage=300, stale-while-revalidate=600")
      .type("html").send(html);
  } catch (error) {
    console.error("SEO event preview could not be rendered.", error);
    return response.status(503).type("text/plain").send("Event preview temporarily unavailable.");
  }
});

app.use("/Faculty Logo", express.static(path.join(__dirname, "Faculty Logo")));
app.use("/Faculty%20Logo", express.static(path.join(__dirname, "Faculty Logo")));
app.use(express.static(CLIENT_DIST));
app.get("/", (request, response) => {
  const clientEntry = path.join(CLIENT_DIST, "index.html");
  if (!fs.existsSync(clientEntry)) {
    return response.status(503).type("text/plain").send("FUTApulse frontend is not built. Run npm --prefix client run build.");
  }
  return response.sendFile(clientEntry);
});
app.use((error, request, response, next) => {
  if (response.headersSent) return next(error);
  if (error instanceof SyntaxError && "body" in error) return response.status(400).json({ error: "Request body must be valid JSON." });

  console.error("Unhandled API error.", error);
  const status = Number(error.status || error.statusCode);
  const databaseUnavailable = databaseBackend === "mongodb" && !isMongoConnected();
  const safeStatus = databaseUnavailable ? 503 : Number.isInteger(status) && status >= 400 && status < 500 ? status : 500;
  const message = databaseUnavailable
    ? "FUTApulse is temporarily disconnected from its cloud database. Please retry shortly."
    : safeStatus === 403
    ? "This website is not allowed to access the FUTApulse API."
    : safeStatus === 429
      ? "Too many requests. Please wait a moment and try again."
      : safeStatus >= 500
        ? "FUTApulse is temporarily unavailable. Please try again shortly."
        : error.message || "The request could not be completed.";
  return response.status(safeStatus).json({ error: message });
});

async function startServer() {
  const listen = async () => {
    initializePushProviders();
    realtimeServer = new SocketServer(httpServer, {
      cors: { origin: CORS_ORIGINS, credentials: true },
      transports: ["websocket", "polling"],
      pingTimeout: 20_000,
      pingInterval: 25_000
    });
    if (process.env.SOCKET_REDIS_URL) {
      const pubClient = createRedisClient({ url: process.env.SOCKET_REDIS_URL });
      const subClient = pubClient.duplicate();
      pubClient.on("error", (error) => console.error("Socket.IO Redis publisher error.", error.code || "connection error"));
      subClient.on("error", (error) => console.error("Socket.IO Redis subscriber error.", error.code || "connection error"));
      try {
        await Promise.all([pubClient.connect(), subClient.connect()]);
        realtimeServer.adapter(createSocketRedisAdapter(pubClient, subClient));
        socketRedisClients = [pubClient, subClient];
        console.log("Socket.IO Redis adapter connected for cross-instance delivery.");
      } catch (error) {
        await Promise.allSettled([pubClient.quit(), subClient.quit()]);
        throw new Error(`SOCKET_REDIS_URL is configured but the Socket.IO Redis adapter could not connect (${error.code || "connection error"}).`);
      }
    } else if (process.env.NODE_ENV === "production") {
      console.warn("SOCKET_REDIS_URL is not set; live Socket.IO broadcasts are limited to this API instance.");
    }
    httpServer.once("close", () => {
      void Promise.allSettled(socketRedisClients.map((client) => client.quit()));
      socketRedisClients = [];
    });
    realtimeServer.use(async (socket, next) => {
      try {
        const token = typeof socket.handshake.auth?.token === "string" ? socket.handshake.auth.token : "";
        if (!token) return next(new Error("Authentication required."));
        const claims = jwt.verify(token, JWT_SECRET);
        if (claims.tokenUse !== "access") return next(new Error("Session is no longer valid."));
        const user = isMongoConnected()
          ? await findMongoUserById(claims.sub)
          : readDatabase().users.find((storedUser) => storedUser.id === claims.sub) || null;
        if (!user || (claims.sessionVersion || 0) !== (user.sessionVersion || 0)) return next(new Error("Session is no longer valid."));
        socket.data.userId = String(user._id || user.id);
        socket.data.sessionVersion = Number(user.sessionVersion) || 0;
        return next();
      } catch (error) {
        return next(new Error(error instanceof jwt.JsonWebTokenError ? "Session is no longer valid." : "Unable to authenticate the live connection."));
      }
    });
    realtimeServer.on("connection", (socket) => {
      socket.join(`user:${socket.data.userId}`);
      socket.data.notificationForeground = false;
      socket.on("event-chat:join", async (payload, acknowledge) => {
        const reply = typeof acknowledge === "function" ? acknowledge : () => {};
        const eventId = typeof payload?.eventId === "string" ? payload.eventId.trim() : "";
        if (!eventId || eventId.length > 160) return reply({ ok: false, error: "This event discussion is unavailable." });
        try {
          const event = await findStoredEvent(eventId);
          if (!event || !["Published", "Live"].includes(event.status)) {
            return reply({ ok: false, error: "This event discussion is unavailable." });
          }
          if (socket.data.eventChatRoom) socket.leave(socket.data.eventChatRoom);
          socket.data.eventChatRoom = `event-chat:${eventId}`;
          socket.join(socket.data.eventChatRoom);
          return reply({ ok: true });
        } catch (error) {
          console.error("Event chat socket subscription failed.", error);
          return reply({ ok: false, error: "Unable to connect to this event discussion." });
        }
      });
      const leaveEventChat = () => {
        if (!socket.data.eventChatRoom) return;
        socket.leave(socket.data.eventChatRoom);
        delete socket.data.eventChatRoom;
      };
      socket.on("event-chat:leave", leaveEventChat);
      socket.on("leave_event_chat", leaveEventChat);
      socket.on("event-chat:watch", async (payload, acknowledge) => {
        const reply = typeof acknowledge === "function" ? acknowledge : () => {};
        const requestedIds = Array.isArray(payload?.eventIds)
          ? [...new Set(payload.eventIds.filter((eventId) => typeof eventId === "string" && eventId.length <= 160))]
            .slice(0, 100)
          : [];
        try {
          let eligibleIds = [];
          if (requestedIds.length && isMongoConnected()) {
            const actions = await EngagementAction.find({
              eventId: { $in: requestedIds },
              userId: socket.data.userId,
              type: { $in: ["rsvp", "reminder"] }
            }).select("eventId").lean().exec();
            eligibleIds = actions.map((action) => String(action.eventId));
          } else if (requestedIds.length) {
            eligibleIds = (readDatabase().engagementActions || [])
              .filter((action) => requestedIds.includes(String(action.eventId))
                && String(action.userId) === socket.data.userId
                && ["rsvp", "reminder"].includes(action.type))
              .map((action) => String(action.eventId));
          }
          const nextRooms = new Set(eligibleIds.map((eventId) => `event-chat-watch:${eventId}`));
          for (const room of socket.data.eventChatWatchRooms || []) {
            if (!nextRooms.has(room)) socket.leave(room);
          }
          for (const room of nextRooms) socket.join(room);
          socket.data.eventChatWatchRooms = [...nextRooms];
          return reply({ ok: true });
        } catch (error) {
          console.error("Event chat summary subscription failed.", error);
          return reply({ ok: false, error: "Unable to subscribe to event discussion updates." });
        }
      });
      socket.on("notification-visibility", (visible) => {
        socket.data.notificationForeground = visible === true;
      });
    });
    httpServer.listen(PORT, "0.0.0.0", () => {
      console.log(`FUTApulse API listening on port ${PORT}`);
      const vapidConfiguration = initializePushProviders();
      if (vapidConfiguration.valid) console.log("Web Push VAPID credentials are valid.");
      if (!vapidConfiguration.valid) {
        console.warn(`Web Push is unavailable: ${vapidConfiguration.error}`);
      }
      if (!process.env.WEB_PUSH_PUBLIC_KEY && !process.env.WEB_PUSH_PRIVATE_KEY) {
        console.warn("Web Push credentials are missing. Browser/OS permission alone cannot enable closed-app delivery. Configure Web Push credentials in Render.");
      }
    });
    if (isMongoConnected()) {
      notificationWorkerTimer = setInterval(() => {
        if (notificationWorkerInFlight) return;
        notificationWorkerInFlight = true;
        void runNotificationWorker({ limit: 20 })
          .catch((error) => console.error("Notification worker tick failed.", error))
          .finally(() => { notificationWorkerInFlight = false; });
      }, 1000);
      notificationWorkerTimer.unref?.();
    }
    return httpServer;
  };

  if (!process.env.MONGO_URI) {
    ensureDatabase();
    console.warn("MONGO_URI is not set; using local fallback storage in development.");
    return listen();
  }

  return mongoose.connect(process.env.MONGO_URI, {
    serverSelectionTimeoutMS: 5000,
    maxPoolSize: 10
  })
    .then(async () => {
      await Promise.all([
        User.init(), EmailChallenge.init(), EventRecord.init(), EventRegistration.init(), EngagementAction.init(), EventReport.init(),
        EventView.init(), EventChatMessage.init(), EventChatReaction.init(), EventChatState.init(), RecapPromptDismissal.init(),
        PushDevice.init(), NotificationJob.init(), NotificationOutbox.init(), NotificationDeadLetter.init(),
        ApiRateLimitBucket.init()
      ]);
      databaseBackend = "mongodb";
      console.log("FUTApulse connected to MongoDB and verified indexes.");
      return listen();
    })
    .catch((error) => {
      throw new Error(`MongoDB is configured but unavailable; API startup stopped to prevent writes going to a separate local database: ${error.message}`);
    });
}

if (require.main === module) {
  startServer().catch((error) => {
    console.error("FUTApulse API startup failed.", error);
    process.exitCode = 1;
  });
}

module.exports = {
  app,
  startServer,
  models: { User, EmailChallenge, EventRecord, EventRegistration, EngagementAction, EventReport, EventView, EventChatMessage, EventChatReaction, EventChatState, RecapPromptDismissal, PushDevice, NotificationJob, NotificationOutbox, NotificationDeadLetter, ApiRateLimitBucket },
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
  getFirebaseConfiguration,
  sendFcmWithRetry,
  isInvalidFcmTokenError,
  describeWebPushFailure,
  validateVapidCredentials
};
