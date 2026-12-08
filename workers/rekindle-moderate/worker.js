/**
 * REKINDLE MODERATE — Cloudflare Worker
 *
 * Server-side content moderation + posting for:
 * - kindlechat messages (RTDB)
 * - topics (Firestore)
 * - topic comments (Firestore)
 * - neighbourhood posts (Firestore)
 * - neighbourhood comments (Firestore)
 * - suggestions (Primary RTDB)
 * - suggestion comments (Primary RTDB)
 *
 * Authenticates users via Firebase ID token, calls OpenAI Moderation,
 * then writes to Firebase using a service account (bypasses security rules).
 */

import { applyModerationPolicy } from "./moderation-policy.mjs";
import { parsePixelGrid, isBlankGrid, renderPixelGridPng, validateFlipnote } from "./pixel-art-guard.mjs";

const ALLOWED_ORIGINS = [
    "https://beta.rekindle.ink",
    "https://rekindle.pages.dev",
    "https://rekindle-lite.pages.dev",
    "https://rekindle-legacy.pages.dev",
    "https://rekindle.ink",
    "https://lite.rekindle.ink",
    "https://legacy.rekindle.ink"
];

// Cache Google access token in isolate memory
let cachedAccessToken = null;
let cachedTokenExpiry = 0;

/* ------------------------------------------------------------------ */
/*  DETECTED LANGUAGE (client-side, 2026-10-26)                        */
/* ------------------------------------------------------------------ */
// The posting client detects the language before sending (js/lang-detect.js,
// lazily loaded by js/post-language.js). It is advisory, not security: it only
// decides whether the reader sees a Translate link / auto-translation. Reject
// anything that is not a known ISO 639-1 code so a malformed value cannot end
// up in a public post document.
const DETECTED_LANGUAGE_CODES = new Set([
    "am", "ar", "az", "be", "bg", "bn", "ca", "cs", "da", "de", "el", "en",
    "es", "et", "eu", "fa", "fi", "fr", "gu", "he", "hi", "hr", "hu", "hy",
    "is", "it", "ja", "ka", "kn", "ko", "ku", "lo", "lt", "lv", "ml", "mr",
    "ms", "ne", "nl", "no", "or", "pa", "pl", "pt", "ro", "ru", "sk", "sl",
    "sq", "sr", "sv", "sw", "ta", "te", "th", "tl", "tr", "uk", "ur", "vi",
    "yo", "zh", "id"
]);

function clientDetectedLang(value) {
    if (typeof value !== "string") return null;
    const base = value.toLowerCase().replace(/_/g, "-").split("-")[0];
    return DETECTED_LANGUAGE_CODES.has(base) ? base : null;
}

// Adds `lang` only when the client supplied a valid code. Kept as a helper so
// every content type applies the same validation; omitting the field is the
// "unknown" state the clients render as a Translate link without auto-translate.
function addDetectedLang(target, body) {
    const lang = clientDetectedLang(body && body.lang);
    if (lang) target.lang = lang;
    return target;
}

/* ------------------------------------------------------------------ */
/*  CORS                                                               */
/* ------------------------------------------------------------------ */
function corsHeaders(origin) {
    const allowed = ALLOWED_ORIGINS.includes(origin);
    return {
        "Access-Control-Allow-Origin": allowed ? origin : "null",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        // Cache the preflight for a day. Without this every JSON POST from the
        // chat costs TWO Worker requests (OPTIONS + POST), which is what pushed
        // the account over the 100k/day Workers Free limit on 2026-10-25 and
        // took KindleChat down with a CORS-less Cloudflare 429 (error 1027).
        // Chromium caps this at 2h, Safari at 10min; either is a huge cut.
        "Access-Control-Max-Age": "86400",
        // The allowed origin is reflected, so caches/intermediaries must key
        // on it. Cheap insurance; this worker never caches POSTs itself.
        "Vary": "Origin",
        "Content-Type": "application/json"
    };
}

/* ------------------------------------------------------------------ */
/*  SECRET RESOLUTION                                                  */
/* ------------------------------------------------------------------ */
function resolveServiceAccount(env) {
    // Support full JSON blob OR separate secrets
    if (env.SOCIAL_SERVICE_ACCOUNT_JSON) {
        try {
            const sa = JSON.parse(env.SOCIAL_SERVICE_ACCOUNT_JSON);
            if (!sa.client_email || !sa.private_key) {
                throw new Error("SOCIAL_SERVICE_ACCOUNT_JSON missing client_email or private_key");
            }
            return {
                clientEmail: sa.client_email,
                privateKey: sa.private_key,
                projectId: sa.project_id || null
            };
        } catch (e) {
            throw new Error("Failed to parse SOCIAL_SERVICE_ACCOUNT_JSON: " + e.message);
        }
    }
    if (env.SOCIAL_CLIENT_EMAIL && env.SOCIAL_PRIVATE_KEY) {
        return {
            clientEmail: env.SOCIAL_CLIENT_EMAIL,
            privateKey: env.SOCIAL_PRIVATE_KEY,
            projectId: null
        };
    }
    throw new Error("Missing service account credentials. Set either SOCIAL_SERVICE_ACCOUNT_JSON or both SOCIAL_CLIENT_EMAIL + SOCIAL_PRIVATE_KEY.");
}

/* ------------------------------------------------------------------ */
/*  FIRESTORE REST HELPERS                                             */
/* ------------------------------------------------------------------ */
function toFirestoreValue(value) {
    if (value === null || value === undefined) return { nullValue: null };
    if (typeof value === "string") return { stringValue: value };
    if (typeof value === "boolean") return { booleanValue: value };
    if (typeof value === "number") {
        if (Number.isInteger(value)) return { integerValue: String(value) };
        return { doubleValue: value };
    }
    if (value instanceof Date) return { timestampValue: value.toISOString() };
    if (Array.isArray(value)) return { arrayValue: { values: value.map(toFirestoreValue) } };
    if (typeof value === "object") {
        const fields = {};
        for (const [k, v] of Object.entries(value)) fields[k] = toFirestoreValue(v);
        return { mapValue: { fields } };
    }
    return { stringValue: String(value) };
}

async function firestoreCreate(collectionPath, data, accessToken) {
    const url = `https://firestore.googleapis.com/v1/projects/rekindle-socials/databases/(default)/documents/${collectionPath}`;
    const fields = {};
    for (const [key, value] of Object.entries(data)) fields[key] = toFirestoreValue(value);
    const resp = await fetch(url, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${accessToken}`
        },
        body: JSON.stringify({ fields })
    });
    if (!resp.ok) {
        const errText = await resp.text();
        throw new Error(`Firestore create failed (${resp.status}): ${errText}`);
    }
    const json = await resp.json();
    const parts = (json.name || "").split("/");
    return parts[parts.length - 1];
}

async function firestorePatch(docPath, data, accessToken) {
    const mask = Object.keys(data).map(k => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join("&");
    const url = `https://firestore.googleapis.com/v1/projects/rekindle-socials/databases/(default)/documents/${docPath}?${mask}`;
    const fields = {};
    for (const [key, value] of Object.entries(data)) fields[key] = toFirestoreValue(value);
    const resp = await fetch(url, {
        method: "PATCH",
        headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${accessToken}`
        },
        body: JSON.stringify({ fields })
    });
    if (!resp.ok) {
        const errText = await resp.text();
        throw new Error(`Firestore patch failed (${resp.status}): ${errText}`);
    }
}

async function firestoreCommitTransform(docPath, fieldTransforms, accessToken) {
    const url = `https://firestore.googleapis.com/v1/projects/rekindle-socials/databases/(default)/documents:commit`;
    const body = {
        writes: [
            {
                transform: {
                    document: `projects/rekindle-socials/databases/(default)/documents/${docPath}`,
                    fieldTransforms
                },
                // A transform on a missing document would create a stub with only
                // the transformed field (e.g. a `{commentCount: 1}` "post" for a
                // comment posted against a deleted post id). Require the parent
                // to exist; callers catch the resulting failure.
                currentDocument: { exists: true }
            }
        ]
    };
    const resp = await fetch(url, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${accessToken}`
        },
        body: JSON.stringify(body)
    });
    if (!resp.ok) {
        const errText = await resp.text();
        throw new Error(`Firestore commit failed (${resp.status}): ${errText}`);
    }
}

/* ------------------------------------------------------------------ */
/*  FIRESTORE DELETE HELPER                                            */
/* ------------------------------------------------------------------ */
async function firestoreDelete(docPath, accessToken) {
    const url = `https://firestore.googleapis.com/v1/projects/rekindle-socials/databases/(default)/documents/${docPath}`;
    const resp = await fetch(url, {
        method: "DELETE",
        headers: { "Authorization": `Bearer ${accessToken}` }
    });
    if (!resp.ok && resp.status !== 404) {
        const errText = await resp.text();
        throw new Error(`Firestore delete failed (${resp.status}): ${errText}`);
    }
}

/* ------------------------------------------------------------------ */
/*  RTDB REST HELPERS                                                  */
/* ------------------------------------------------------------------ */
async function rtdbPush(path, data, userToken) {
    const url = `https://rekindle-socials-default-rtdb.firebaseio.com/${path}.json?auth=${encodeURIComponent(userToken)}`;
    console.log("[WORKER] rtdbPush URL:", url.replace(/auth=([^&]+)/, "auth=<REDACTED>"));
    const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data)
    });
    if (!resp.ok) {
        const errText = await resp.text();
        console.error("[WORKER] rtdbPush failed:", resp.status, errText);
        throw new Error(`RTDB push failed (${resp.status}): ${errText}`);
    }
    return await resp.json();
}

async function rtdbPushWithAccessToken(path, data, accessToken) {
    const url = `https://rekindle-socials-default-rtdb.firebaseio.com/${path}.json?access_token=${encodeURIComponent(accessToken)}`;
    console.log("[WORKER] rtdbPushWithAccessToken URL:", url.replace(/access_token=([^&]+)/, "access_token=<REDACTED>"));
    const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data)
    });
    if (!resp.ok) {
        const errText = await resp.text();
        console.error("[WORKER] rtdbPushWithAccessToken failed:", resp.status, errText);
        throw new Error(`RTDB push failed (${resp.status}): ${errText}`);
    }
    return await resp.json();
}

async function rtdbSetWithAccessToken(path, data, accessToken) {
    const url = `https://rekindle-socials-default-rtdb.firebaseio.com/${path}.json?access_token=${encodeURIComponent(accessToken)}`;
    console.log("[WORKER] rtdbSetWithAccessToken URL:", url.replace(/access_token=([^&]+)/, "access_token=<REDACTED>"));
    const resp = await fetch(url, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data)
    });
    if (!resp.ok) {
        const errText = await resp.text();
        console.error("[WORKER] rtdbSetWithAccessToken failed:", resp.status, errText);
        throw new Error(`RTDB set failed (${resp.status}): ${errText}`);
    }
    return await resp.json();
}

async function rtdbPushWithAccessTokenAndReturnKey(path, data, accessToken) {
    const result = await rtdbPushWithAccessToken(path, data, accessToken);
    return result.name;
}

async function rtdbPatchWithAccessToken(path, data, accessToken) {
    const url = `https://rekindle-socials-default-rtdb.firebaseio.com/${path}.json?access_token=${encodeURIComponent(accessToken)}`;
    const resp = await fetch(url, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data)
    });
    if (!resp.ok) {
        const errText = await resp.text();
        throw new Error(`RTDB patch failed (${resp.status}): ${errText}`);
    }
    return await resp.json();
}

async function rtdbGetWithUserToken(path, env, userToken) {
    const projectId = env.FIREBASE_PROJECT_ID || "rekindle-dd1fa";
    const url = `https://${projectId}-default-rtdb.firebaseio.com/${path}.json?auth=${encodeURIComponent(userToken)}`;
    const resp = await fetch(url);
    if (!resp.ok) {
        const errText = await resp.text();
        throw new Error(`RTDB get with user token failed (${resp.status}): ${errText}`);
    }
    return await resp.json();
}

async function rtdbGetWithAccessToken(path, env, accessToken) {
    const projectId = env.FIREBASE_PROJECT_ID || "rekindle-dd1fa";
    const url = `https://${projectId}-default-rtdb.firebaseio.com/${path}.json?access_token=${encodeURIComponent(accessToken)}`;
    const resp = await fetch(url);
    if (!resp.ok) {
        const errText = await resp.text();
        throw new Error(`RTDB get with access token failed (${resp.status}): ${errText}`);
    }
    return await resp.json();
}

async function rtdbDeleteWithAccessToken(path, accessToken) {
    const url = `https://rekindle-socials-default-rtdb.firebaseio.com/${path}.json?access_token=${encodeURIComponent(accessToken)}`;
    const resp = await fetch(url, { method: "DELETE" });
    if (!resp.ok && resp.status !== 404) {
        const errText = await resp.text();
        throw new Error(`RTDB delete failed (${resp.status}): ${errText}`);
    }
}

async function rtdbDeletePrimaryWithAccessToken(path, accessToken) {
    const url = `https://rekindle-dd1fa-default-rtdb.firebaseio.com/${path}.json?access_token=${encodeURIComponent(accessToken)}`;
    const resp = await fetch(url, { method: "DELETE" });
    if (!resp.ok && resp.status !== 404) {
        const errText = await resp.text();
        throw new Error(`Primary RTDB delete failed (${resp.status}): ${errText}`);
    }
}

/* ------------------------------------------------------------------ */
/*  REPORTS STORAGE (RTDB)                                             */
/* ------------------------------------------------------------------ */
const REPORTS_PATH = "reports";

async function getExistingPendingReport(contentType, contentId, accessToken) {
    try {
        const url = `https://rekindle-socials-default-rtdb.firebaseio.com/${REPORTS_PATH}.json?orderBy="contentId"&equalTo="${encodeURIComponent(contentId)}"&access_token=${encodeURIComponent(accessToken)}`;
        const resp = await fetch(url);
        if (!resp.ok) {
            console.error("[REPORT] Failed to query existing reports:", resp.status);
            return null;
        }
        const data = await resp.json();
        if (!data || typeof data !== "object") return null;

        const matching = Object.entries(data)
            .map(([key, value]) => ({
                reportId: key,
                reporterId: value.reporterId || "",
                reporterName: value.reporterName || "",
                itemContentType: value.contentType || "",
                contentPath: value.contentPath || "",
                status: value.status || "",
                createdAt: value.createdAt || 0
            }))
            .filter(r => r.itemContentType === contentType && r.status === "pending")
            .sort((a, b) => b.createdAt - a.createdAt);

        return matching.length > 0 ? matching[0] : null;
    } catch (e) {
        console.error("[REPORT] Error querying existing reports:", e.message);
        return null;
    }
}

async function rtdbUpdateReport(reportId, updates, accessToken) {
    const url = `https://rekindle-socials-default-rtdb.firebaseio.com/${REPORTS_PATH}/${reportId}.json?access_token=${encodeURIComponent(accessToken)}`;
    const resp = await fetch(url, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(updates)
    });
    if (!resp.ok) {
        const errText = await resp.text();
        throw new Error(`RTDB report update failed (${resp.status}): ${errText}`);
    }
}

/* ------------------------------------------------------------------ */
/*  CONTENT DELETION                                                   */
/* ------------------------------------------------------------------ */

/* Resolve reported content server-side. The report body's contentSnapshot is
 * client-supplied, so moderating it let any signed-in user forge a slur and
 * auto-delete someone else's message (2026-11-24 audit). Only the DM branch
 * was safe; this is the same rule for every other type. */
function firestoreTextField(field) {
    if (!field) return "";
    if (field.stringValue !== undefined) return field.stringValue;
    if (field.arrayValue && field.arrayValue.values) {
        return field.arrayValue.values.map(v => v.stringValue || "").filter(Boolean).join("\n");
    }
    return "";
}

function firestoreDocText(doc) {
    if (!doc || !doc.fields) return "";
    const keys = ["title", "subheading", "description", "text", "body", "content", "message", "pollQuestion", "options"];
    const parts = [];
    for (const k of keys) {
        const val = firestoreTextField(doc.fields[k]);
        if (val) parts.push(val);
    }
    return parts.join("\n").slice(0, 2000);
}

function firestoreDocAuthor(doc) {
    if (!doc || !doc.fields) return "";
    return firestoreTextField(doc.fields.authorId) || firestoreTextField(doc.fields.uid) || "";
}

async function firestoreSocialDoc(docPath, accessToken) {
    const url = `https://firestore.googleapis.com/v1/projects/rekindle-socials/databases/(default)/documents/${docPath}`;
    const resp = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" } });
    if (resp.status === 404) return null;
    if (!resp.ok) throw new Error(`Firestore get failed (${resp.status})`);
    return await resp.json();
}

function safeIdPart(value) {
    const out = String(value || "");
    return /^[A-Za-z0-9_-]{1,80}$/.test(out) ? out : "";
}

async function resolveReportedContent(contentType, clientPath, contentId, env, accessToken) {
    const id = safeIdPart(contentId);
    if (!id) return { path: "", uid: "", text: "", resolved: false };
    try {
        if (contentType === "kindlechat") {
            const res = await rtdbSocialGet(`kindlechat/messages/${id}`, accessToken);
            const msg = res.data;
            if (!msg || typeof msg !== "object") return { path: `kindlechat/messages/${id}`, uid: "", text: "", resolved: false };
            return { path: `kindlechat/messages/${id}`, uid: msg.uid || "", text: String(msg.text || ""), resolved: true };
        }
        if (contentType === "suggestion") {
            const msg = await rtdbGetWithAccessToken(`suggestions/${id}`, env, accessToken);
            if (!msg || typeof msg !== "object") return { path: `suggestions/${id}`, uid: "", text: "", resolved: false };
            return { path: `suggestions/${id}`, uid: msg.authorUid || "", text: [msg.title, msg.description].filter(Boolean).join("\n"), resolved: true };
        }
        if (contentType === "topic" || contentType === "neighbourhood_post") {
            const root = contentType === "topic" ? "topics" : "neighbourhood_posts";
            const doc = await firestoreSocialDoc(`${root}/${id}`, accessToken);
            return { path: `${root}/${id}`, uid: firestoreDocAuthor(doc), text: firestoreDocText(doc), resolved: !!doc };
        }
        if (contentType === "topic_comment" || contentType === "neighbourhood_comment" || contentType === "suggestion_comment") {
            const root = contentType === "topic_comment" ? "topics"
                : contentType === "neighbourhood_comment" ? "neighbourhood_posts" : "suggestions";
            const parsed = parseCommentPath(clientPath, root);
            if (!parsed || parsed.commentId !== id) return { path: "", uid: "", text: "", resolved: false };
            const parentId = safeIdPart(parsed.parentId);
            if (!parentId) return { path: "", uid: "", text: "", resolved: false };
            const canonical = `${root}/${parentId}/comments/${id}`;
            if (contentType === "suggestion_comment") {
                const c = await rtdbGetWithAccessToken(canonical, env, accessToken);
                if (!c || typeof c !== "object") return { path: canonical, uid: "", text: "", resolved: false };
                return { path: canonical, uid: c.authorUid || c.uid || "", text: String(c.text || ""), resolved: true };
            }
            const doc = await firestoreSocialDoc(canonical, accessToken);
            return { path: canonical, uid: firestoreDocAuthor(doc), text: firestoreDocText(doc), resolved: !!doc };
        }
    } catch (e) {
        console.error("[REPORT] Could not load reported content:", e.message);
    }
    return { path: "", uid: "", text: "", resolved: false };
}

// Comment documents live one level below their parent, so a bare comment id
// cannot identify the parent on its own. Only accept the exact shape the
// reporting client writes: {root}/{parentId}/comments/{commentId}.

function parseCommentPath(contentPath, root) {
    if (!contentPath) return null;
    const parts = String(contentPath).split("/");
    if (parts.length === 4 && parts[0] === root && parts[2] === "comments") {
        return { parentId: parts[1], commentId: parts[3] };
    }
    return null;
}

// Adjust a parent document's denormalised commentCount after a comment is
// removed. Reads first so a legacy document with no counter (or a double
// delete) cannot drive the value negative.
async function adjustParentCommentCount(parentPath, delta, accessToken) {
    if (!parentPath || !delta) return;
    try {
        const url = `https://firestore.googleapis.com/v1/projects/rekindle-socials/databases/(default)/documents/${parentPath}`;
        const resp = await fetch(url, {
            headers: { "Authorization": `Bearer ${accessToken}` }
        });
        if (!resp.ok) return; // Parent already gone (404) - nothing to fix.
        const doc = await resp.json();
        const raw = doc.fields && doc.fields.commentCount;
        let current = 0;
        if (raw) {
            if (raw.integerValue !== undefined) current = parseInt(raw.integerValue, 10) || 0;
            else if (raw.doubleValue !== undefined) current = Math.round(raw.doubleValue) || 0;
        }
        const next = Math.max(0, current + delta);
        await firestorePatch(parentPath, { commentCount: next }, accessToken);
    } catch (e) {
        console.error(`[COMMENT-COUNT] Failed to adjust ${parentPath}:`, e.message);
    }
}

async function autoDeleteContent(contentType, contentId, contentPath, accessToken) {
    try {
        if (contentType === "kindlechat") {
            await rtdbDeleteWithAccessToken(`kindlechat/messages/${contentId}`, accessToken);
            // Also remove from the art index if this message was pixel art or a flipbook.
            await rtdbDeleteWithAccessToken(`kindlechat/art_index/${contentId}`, accessToken).catch(e => console.error("[AUTO-DELETE] art_index delete failed:", e.message));
            console.log(`[AUTO-DELETE] Deleted kindlechat message ${contentId}`);
            return true;
        }
        if (contentType === "topic") {
            // Delete topic and all comments
            await firestoreDelete(`topics/${contentId}`, accessToken);
            console.log(`[AUTO-DELETE] Deleted topic ${contentId}`);
            return true;
        }
        if (contentType === "topic_comment") {
            // contentPath is like "topics/{topicId}/comments/{commentId}"
            const parsed = parseCommentPath(contentPath, "topics");
            if (!parsed || parsed.commentId !== contentId) {
                console.error("[AUTO-DELETE] Refusing invalid topic comment path:", contentPath);
                return false;
            }
            await firestoreDelete(contentPath, accessToken);
            await adjustParentCommentCount(`topics/${parsed.parentId}`, -1, accessToken);
            console.log(`[AUTO-DELETE] Deleted topic comment ${contentId}`);
            return true;
        }
        if (contentType === "neighbourhood_post") {
            await firestoreDelete(`neighbourhood_posts/${contentId}`, accessToken);
            console.log(`[AUTO-DELETE] Deleted neighbourhood post ${contentId}`);
            return true;
        }
        if (contentType === "neighbourhood_comment") {
            // contentPath is like "neighbourhood_posts/{postId}/comments/{commentId}"
            const parsed = parseCommentPath(contentPath, "neighbourhood_posts");
            if (!parsed || parsed.commentId !== contentId) {
                console.error("[AUTO-DELETE] Refusing invalid neighbourhood comment path:", contentPath);
                return false;
            }
            await firestoreDelete(contentPath, accessToken);
            await adjustParentCommentCount(`neighbourhood_posts/${parsed.parentId}`, -1, accessToken);
            console.log(`[AUTO-DELETE] Deleted neighbourhood comment ${contentId}`);
            return true;
        }
        if (contentType === "suggestion") {
            // Suggestions live in the primary RTDB project
            await rtdbDeletePrimaryWithAccessToken(`suggestions/${contentId}`, accessToken);
            console.log(`[AUTO-DELETE] Deleted suggestion ${contentId}`);
            return true;
        }
        if (contentType === "suggestion_comment") {
            // contentPath is like "suggestions/{suggestionId}/comments/{commentKey}"
            const parsed = parseCommentPath(contentPath, "suggestions");
            if (!parsed || parsed.commentId !== contentId) {
                console.error("[AUTO-DELETE] Refusing invalid suggestion comment path:", contentPath);
                return false;
            }
            await rtdbDeletePrimaryWithAccessToken(contentPath, accessToken);
            console.log(`[AUTO-DELETE] Deleted suggestion comment ${contentId}`);
            return true;
        }
        if (contentType === "dm_message") {
            // DM messages live in the SOCIAL RTDB. Only delete a path that
            // matches the strict DM shape; never trust an arbitrary path from
            // a report payload.
            const parsed = parseDmMessagePath(contentPath);
            if (!parsed || parsed.messageId !== contentId) {
                console.error("[AUTO-DELETE] Refusing invalid DM message path:", contentPath);
                return false;
            }
            await rtdbDeleteWithAccessToken(`kindlechat/dm_messages/${parsed.threadId}/${parsed.messageId}`, accessToken);
            console.log(`[AUTO-DELETE] Deleted DM message ${parsed.messageId} in ${parsed.threadId}`);
            return true;
        }
        return false;
    } catch (e) {
        console.error(`[AUTO-DELETE] Failed to delete ${contentType}/${contentId}:`, e.message);
        return false;
    }
}

/* ------------------------------------------------------------------ */
/*  LINK / URL DETECTION                                               */
/* ------------------------------------------------------------------ */
/* KEEP IN SYNC with js/link-guard.js - that helper is the client-side copy
 * of this matcher, and scripts/test-link-guard.js runs one corpus through
 * both. A plain "word.tld" regex is not enough: competing sites are
 * advertised with the dots replaced ("nexora-chat-v12,netlify,app/ NEW
 * WEBSITE v12", 2026-10-26) because a comma-split domain is not clickable but
 * is still readable. The text is normalised (full-width, unicode dots,
 * zero-width characters, "[.]", "(dot)", uppercase DOT), then runs of
 * hostname labels are walked; comma/space-split runs need a host signal (a
 * label with a digit or hyphen, "www", a known hosting suffix, or a trailing
 * slash) so ordinary chat is not rejected. Dotted domains, protocols
 * (including hxxp) and IPs keep the original checks. */

// Identical to the original domain regex so the dotted-domain behaviour
// does not change; the chain checks reuse the same TLD set.
var LINK_TLD_SRC = 'com|net|org|io|co|ai|app|dev|edu|gov|mil|int|biz|info|name|pro|museum|aero|coop|jobs|mobi|travel|arpa|asia|cat|tel|xxx|post|geo|mail|onion|bit|crypto|eth|us|uk|au|ca|de|fr|jp|cn|kr|ru|br|mx|es|it|nl|se|no|fi|dk|pl|cz|at|ch|be|pt|ie|nz|za|in|sg|hk|tw|id|th|vn|ph|my|xyz|club|online|site|top|ink|cc|tv|ws|me|nu|gg|to|vc|link|ly|sh';

var LINK_DOTTED_RE = new RegExp('\\b([a-z0-9-]+)(\\s*)\\.(\\s*)(' + LINK_TLD_SRC + ')\\b', 'g');
var LINK_TLD_RE = new RegExp('^(?:' + LINK_TLD_SRC + ')$');
var LINK_IP_RE = /\b(\d{1,3})\s*\.\s*(\d{1,3})\s*\.\s*(\d{1,3})\s*\.\s*(\d{1,3})\b/g;
var LINK_PROTOCOL_RE = /\bh\s*[xt]\s*[xt]\s*p\s*s?\s*[:/]{1,4}/;

// TLDs that are also ordinary English words. A comma/space-split run that
// ends in one of these needs an extra host signal before it counts as a
// link ("hello, me" / "yes, to me" are conversations, not domains).
var LINK_WORD_TLDS = {
    me: 1, to: 1, it: 1, in: 1, at: 1, us: 1, my: 1, be: 1,
    no: 1, is: 1, id: 1, do: 1, so: 1, am: 1, an: 1, as: 1,
    on: 1, or: 1, link: 1, online: 1, site: 1, top: 1, club: 1,
    info: 1, name: 1, pro: 1, ink: 1, mail: 1, travel: 1, jobs: 1,
    post: 1, cat: 1, bit: 1, tv: 1
};

// TLDs that are safe to accept from an obfuscated (comma/bracket/quote) run.
// Word-like TLDs are absent: "1st, it", "\"Announcements\" app" and "15, to"
// are prose. A real domain with one of those endings is caught by the dotted
// check or a hosting suffix.
var LINK_STRONG_TLDS = {
    com: 1, net: 1, org: 1, io: 1, co: 1, edu: 1, gov: 1, mil: 1, int: 1,
    biz: 1, xyz: 1, cc: 1, ws: 1, nu: 1, gg: 1, vc: 1, ly: 1,
    uk: 1, au: 1, ca: 1, de: 1, fr: 1, jp: 1, cn: 1, kr: 1, ru: 1, br: 1,
    mx: 1, es: 1, nl: 1, se: 1, fi: 1, dk: 1, pl: 1, cz: 1, ch: 1,
    pt: 1, ie: 1, nz: 1, za: 1, sg: 1, hk: 1, tw: 1, th: 1, vn: 1,
    ph: 1, crypto: 1, eth: 1
};

// Hosting platforms used for throwaway competing sites. A pair of labels
// matching one of these is a host even when every separator is a space
// ("netlify app", "discord gg").
var LINK_HOST_SUFFIXES = {
    'netlify.app': 1, 'netlify.com': 1, 'vercel.app': 1, 'now.sh': 1,
    'github.io': 1, 'githubusercontent.com': 1, 'gitlab.io': 1,
    'pages.dev': 1, 'workers.dev': 1, 'web.app': 1, 'firebaseapp.com': 1,
    'blogspot.com': 1, 'wordpress.com': 1, 'wixsite.com': 1, 'weebly.com': 1,
    'squarespace.com': 1, 'godaddysites.com': 1, 'myshopify.com': 1,
    'carrd.co': 1, 'notion.site': 1, 'notionso.com': 1, 'linktr.ee': 1,
    'bit.ly': 1, 'tinyurl.com': 1, 't.me': 1, 'discord.gg': 1,
    'glitch.me': 1, 'replit.app': 1, 'replit.dev': 1, 'repl.co': 1,
    'herokuapp.com': 1, 'onrender.com': 1, 'render.com': 1, 'fly.dev': 1,
    'surge.sh': 1, 'neocities.org': 1, '000webhostapp.com': 1,
    'infinityfreeapp.com': 1, 'forms.gle': 1, 'sites.google.com': 1
};

// Placeholder for a spelled-out "dot". Never a dot itself, so the legacy
// dotted-domain regex cannot see "red dot app" as "red.app".
var LINK_GAP_MARK = '\u0001';

function linkNormalizeText(text) {
    var s = String(text || '');
    try { s = s.normalize('NFKC'); } catch (e) { /* ES2019 fallback below */ }
    // Unicode full stops / bullet separators used in place of a dot.
    s = s.replace(/[\u3002\uFF0E\uFF61\u2024\uFE52\u00B7\u2022\u22C5\u30FB\uFF65]/g, '.');
    // "[.]", "(dot)", "{DOT}", "<dot>".
    s = s.replace(/[\[\(\{<]\s*(?:\.|d[o0]t)\s*[\]\)\}>]/gi, '.');
    // Glued uppercase DOT ("netlifyDOTapp", "NETLIFYDOTAPP").
    s = s.replace(/([A-Za-z0-9])\s*DOT\s*(?=[A-Za-z0-9])/g, '$1' + LINK_GAP_MARK);
    // Spaced "dot" ("netlify dot app"), but not "dotnet"/"using dotnet".
    s = s.replace(/\s+dot\s+/gi, LINK_GAP_MARK);
    // Zero-width / soft-hyphen characters used to split words.
    s = s.replace(/[\u200B-\u200D\u2060\uFEFF\u00AD\u180E]/g, '');
    // A missing space after a full stop ("sent.It would", "world.It is") is
    // sentence punctuation, not a domain. Restore the space before the text
    // is lowercased, while the capital still identifies a new sentence.
    s = s.replace(/([.!?])([A-Z])/g, '$1 $2');
    return s.toLowerCase();
}

// How two consecutive labels are separated.
//   break   - a path/query starts here, so the hostname ends before it
//   dot     - a real dot (possibly padded with spaces)
//   dotword - a spelled-out "dot"
//   space   - whitespace only
//   obf     - commas, brackets, colons, pipes, ... (URL obfuscation)
function linkGapKind(gap) {
    // Quotes are punctuation around a word, not URL obfuscation: treat them
    // as spaces so `"Announcements" app` is two words, not a hostname.
    gap = String(gap || '').replace(/["'\u2018\u2019\u201C\u201D\u00AB\u00BB`]/g, ' ');
    if (!gap) return 'glued';
    if (/[\/\\?&#=]/.test(gap)) return 'break';
    if (gap.indexOf(LINK_GAP_MARK) !== -1) {
        return /^[\s\u0001.]*$/.test(gap) ? 'dotword' : 'obf';
    }
    if (/^[\s.]*$/.test(gap)) return gap.indexOf('.') !== -1 ? 'dot' : 'space';
    return 'obf';
}

// Splits the normalised text into runs of labels joined by dot-like
// separators. A slash/query closes the run (and is remembered, because a
// trailing slash is a strong "this is a link" signal).
function linkCollectRuns(t) {
    var atomRe = /[a-z0-9]+(?:-[a-z0-9]+)*/g;
    var atoms = [];
    var m;
    while ((m = atomRe.exec(t)) !== null) {
        atoms.push({
            text: m[0],
            start: m.index,
            end: m.index + m[0].length,
            // A label directly after "@" is an @mention, not a hostname.
            mention: m.index > 0 && t.charAt(m.index - 1) === '@'
        });
    }

    var runs = [];
    var run = { labels: [], mentions: [], gaps: [], end: 0, slash: false };
    for (var i = 0; i < atoms.length; i++) {
        if (!run.labels.length) {
            run.labels.push(atoms[i].text);
            run.mentions.push(atoms[i].mention);
            run.end = atoms[i].end;
            continue;
        }
        var gap = t.slice(run.end, atoms[i].start);
        var kind = linkGapKind(gap);
        // A period followed by whitespace (but no whitespace before it)
        // ends a sentence: do not join "app. app crashed" into one
        // potential hostname run. "example . com" keeps its space before
        // the dot, so it is still treated as an obfuscated domain.
        if (kind === 'break' || (kind === 'dot' && /^\.+\s+$/.test(gap))) {
            run.slash = /[\/\\]/.test(gap);
            runs.push(run);
            run = { labels: [atoms[i].text], mentions: [atoms[i].mention], gaps: [], end: atoms[i].end, slash: false };
            continue;
        }
        run.labels.push(atoms[i].text);
        run.mentions.push(atoms[i].mention);
        run.gaps.push(kind);
        run.end = atoms[i].end;
    }
    if (run.labels.length) {
        if (t.charAt(run.end) === '/') run.slash = true;
        runs.push(run);
    }
    return runs;
}

// A known hosting pair anywhere in the window ("netlify app",
// "discord gg") is decisive even without punctuation.
function linkHasHostSuffix(labels) {
    for (var i = 0; i < labels.length - 1; i++) {
        if (LINK_HOST_SUFFIXES[labels[i] + '.' + labels[i + 1]]) return true;
    }
    return false;
}

function linkHasDomainSignal(labels) {
    for (var i = 0; i < labels.length - 1; i++) {
        if (/[0-9]/.test(labels[i]) || labels[i].indexOf('-') !== -1) return true;
    }
    return false;
}

function linkWindowIsLink(labels, kinds, atEnd, mentions) {
    var n = labels.length;
    var last = labels[n - 1];
    if (!LINK_TLD_RE.test(last)) return false;

    // "@alice123 no way" / "@alice123 app is down" are mentions followed by
    // ordinary words, even though the numeric handle looks like a host
    // signal. Never treat a window containing an @mention as a domain.
    if (mentions) {
        for (var mi = 0; mi < mentions.length; mi++) {
            if (mentions[mi]) return false;
        }
    }

    var allSpace = true;
    var allDot = true;
    for (var i = 0; i < kinds.length; i++) {
        if (kinds[i] !== 'space') allSpace = false;
        if (kinds[i] !== 'dot') allDot = false;
    }
    // Real dots are covered by the legacy dotted-domain check, which also
    // keeps its historical sentence-boundary behaviour.
    if (allDot) return false;

    // A hosting suffix or "www" is enough on its own, even mid-sentence.
    if (linkHasHostSuffix(labels) || labels[0] === 'www') return true;

    // Everything below describes a bare "word word tld" shape, which is also
    // how ordinary sentences look. Only the end of the run is safe:
    // "visit example com" (com ends the message) is a link, while
    // "jogos online com amigos" (com is followed by another word) is not.
    if (!atEnd) return false;

    // A digit or hyphen in the earlier labels makes the run host-shaped
    // ("my-site com", "alice123.net"), but only for real TLDs: "2 app",
    // "1st, it and" and "15, to" are prose.
    if (linkHasDomainSignal(labels) && LINK_STRONG_TLDS[last] && !LINK_WORD_TLDS[last]) return true;

    if (n === 2) {
        if (labels[0].length < 4 || LINK_WORD_TLDS[last]) return false;
        if (allSpace) {
            // "visit example com" (but not "the app" / "great net" /
            // "I love this online").
            return /^(?:com|net|org)$/.test(last);
        }
        // "example,com" / "my site is example,com" / "example-1,io".
        return !!LINK_STRONG_TLDS[last];
    }

    // Three or four bare labels are only a link with a host signal (handled
    // above) or a hosting suffix; otherwise they are a sentence.
    return false;
}

function linkRunIsLink(run) {
    var n = run.labels.length;
    // Only windows of 2-4 labels: a link in a sentence is short, and this
    // keeps "a. b. c. d" style prose from matching.
    for (var len = 2; len <= 4; len++) {
        for (var start = 0; start + len <= n; start++) {
            var end = start + len - 1;
            if (linkWindowIsLink(
                run.labels.slice(start, end + 1),
                run.gaps.slice(start, end),
                end === n - 1,
                run.mentions.slice(start, end + 1)
            )) {
                return true;
            }
        }
    }
    return false;
}

// KEEP IN SYNC with dottedDomainIsLink() in js/link-guard.js. A sentence
// period followed by an ordinary word ("I like it. In fact", "@alice123. me
// too") used to be rejected as a domain; only a host-shaped label+TLD counts.
function linkDottedDomainIsLink(t) {
    var m;
    LINK_DOTTED_RE.lastIndex = 0;
    while ((m = LINK_DOTTED_RE.exec(t)) !== null) {
        var left = m[1];
        var gapBefore = m[2];
        var gapAfter = m[3];
        var tld = m[4];
        var wordTld = !!LINK_WORD_TLDS[tld];
        var signal = /[0-9]/.test(left) || left.indexOf('-') !== -1 || left === 'www';

        // A dot followed by a space (but not preceded by one) is a sentence
        // period, whatever follows: "I opened the app. app crashed",
        // "@alice123. app is down". "www. com" is the exception.
        if (gapAfter && !gapBefore) {
            if (left === 'www') return true;
            continue;
        }
        // "do .mobi(Amazon), .epub(Kobo)": a file extension preceded by a
        // space and a short ordinary word is not a hostname.
        if (gapBefore && !gapAfter && !signal && left.length < 4) continue;
        // A word-like TLD followed by more prose ("emojis.it would",
        // "example.me now") is a missing space after a full stop. A real
        // domain ends the sentence, has a path, or has a host signal.
        if (wordTld && !signal) {
            var rest = t.slice(m.index + m[0].length);
            if (/^\s*[a-z0-9]/i.test(rest)) continue;
        }
        if (!wordTld) return true;
        if (signal) return true;
        // "example.me" / "example . me" are domain-shaped; "it.in" is not.
        if (left.length >= 4) return true;
    }
    return false;
}

function linkDottedIpIsLink(t) {
    var m;
    LINK_IP_RE.lastIndex = 0;
    while ((m = LINK_IP_RE.exec(t)) !== null) {
        var ok = true;
        for (var i = 1; i <= 4; i++) {
            if (parseInt(m[i], 10) > 255) { ok = false; break; }
        }
        if (ok) return true;
    }
    return false;
}

function linkLooksLikeLink(text) {
    if (!text) return false;
    var t = linkNormalizeText(text);
    if (LINK_PROTOCOL_RE.test(t)) return true;
    if (/\bwww\s*\./.test(t)) return true;
    if (linkDottedDomainIsLink(t)) return true;
    if (linkDottedIpIsLink(t)) return true;

    var runs = linkCollectRuns(t);
    for (var i = 0; i < runs.length; i++) {
        if (linkRunIsLink(runs[i])) return true;
    }
    return false;
}

function containsUrl(text) {
    if (!text) return false;
    return linkLooksLikeLink(text);
}

// Banned competitor mentions (KindleHub / kindlehub.pro / Unreader / InkChat).
// KEEP IN SYNC with js/promo-ban.js - the client uses the same folding rules so
// the UI and the server agree on what counts as a mention.
//
// The KindleHub owner evades naive regexes with spelled-out dots
// ("kindlehubDOTpro"), Cyrillic/Greek homoglyphs ("kindlеhub"), leetspeak
// ("Unr3ad3r"), separators ("kindle.hub") and the "khub" abbreviation, so the
// text is folded to ASCII (homoglyphs -> letters, leet -> letters, diacritics
// stripped) and compacted (non-alphanumerics dropped) before matching.
const PROMO_HOMOGLYPHS = {
    // Cyrillic
    "\u0430": "a", "\u0432": "b", "\u0435": "e", "\u0451": "e", "\u043A": "k",
    "\u043C": "m", "\u043D": "h", "\u043E": "o", "\u0440": "p", "\u0441": "c",
    "\u0442": "t", "\u0443": "y", "\u0445": "x", "\u0456": "i", "\u0457": "i",
    "\u0455": "s", "\u0501": "d", "\u04CF": "l", "\u0458": "j", "\u051B": "q",
    "\u051D": "w", "\u0261": "g", "\u044C": "b", "\u043F": "n",
    // Greek
    "\u03B1": "a", "\u03B2": "b", "\u03B5": "e", "\u03B9": "i", "\u03BA": "k",
    "\u03BD": "v", "\u03BF": "o", "\u03C1": "p", "\u03C3": "o", "\u03C4": "t",
    "\u03C5": "u", "\u03C7": "x", "\u03C9": "w", "\u03B3": "y", "\u03B7": "n",
    "\u03BC": "u", "\u03C0": "n", "\u03B6": "z",
    // Latin small caps / dotless forms
    "\u0131": "i", "\u0251": "a", "\u2113": "l", "\u026A": "i", "\u0280": "r",
    "\u0274": "n", "\u028F": "y", "\u0262": "g", "\u029C": "h", "\u0299": "b",
    "\u1D0B": "k", "\u1D1C": "u", "\u1D0F": "o", "\u1D00": "a", "\u1D04": "c",
    "\u1D05": "d", "\u1D07": "e", "\u1D0A": "j", "\u029F": "l", "\u1D0D": "m",
    "\u1D18": "p", "\uA731": "s", "\uA730": "f", "\u1D1B": "t"
};
const PROMO_LEET = {
    "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b",
    "9": "g", "@": "a", "$": "s", "!": "i", "|": "i"
};
const PROMO_TERMS = ["kindlehub", "unreader", "inkchat"];

function promoFoldChar(ch) {
    if (!ch) return "";
    const code = ch.charCodeAt(0);
    let c = ch;
    if (code > 127 && typeof ch.normalize === "function") {
        try {
            const n = ch.normalize("NFKD");
            if (n) c = n.charAt(0);
        } catch (e) {
            c = ch;
        }
    }
    c = c.toLowerCase();
    if (c.length !== 1) c = ch.charAt(0).toLowerCase();
    return PROMO_HOMOGLYPHS[c] || PROMO_LEET[c] || c;
}

function promoFoldText(text) {
    const s = String(text || "");
    let folded = "";
    let compact = "";
    const map = [];
    for (let i = 0; i < s.length; i++) {
        const f = promoFoldChar(s.charAt(i));
        folded += f;
        if (f.length === 1 && /[a-z0-9]/.test(f)) {
            compact += f;
            map.push(i);
        }
    }
    return { folded: folded, compact: compact, map: map };
}

function containsPromotedTerm(text) {
    if (!text) return false;
    const s = String(text);
    const info = promoFoldText(s);

    // Compact terms catch separators / homoglyphs / "DOT" spellings.
    for (let t = 0; t < PROMO_TERMS.length; t++) {
        const term = PROMO_TERMS[t];
        let from = 0;
        let at = info.compact.indexOf(term, from);
        while (at !== -1) {
            from = at + 1;
            const start = info.map[at];
            // "unreader"/"inkchat" need a word boundary or ordinary phrases
            // ("run reader" -> "runreader") would match. "kindlehub" is
            // distinctive enough to match inside a word.
            const before = start > 0 ? promoFoldChar(s.charAt(start - 1)) : "";
            if (term === "kindlehub" || !/[a-z0-9]/.test(before)) return true;
            at = info.compact.indexOf(term, from);
        }
    }

    // Standalone "khub" / "K-Hub" abbreviation.
    const khubRe = /(^|[^a-z0-9])k[\W_]*hub(?![a-z0-9])/g;
    return khubRe.test(info.folded);
}

function containsDih(text) {
    if (!text) return false;
    // Match "dih" as a standalone word or any word ending in "dih",
    // without blocking words that merely start with "dih" (e.g. dihalide).
    return /\bdih\b|\b\w+dih\b/i.test(String(text));
}

// Every content write used to pay an RTDB GET for timeouts/{uid}, which is
// empty for virtually every user. Cache the verdict briefly; a timeout still
// takes effect within 30s, and repeat attempts from a timed-out user stop
// costing a Firebase round trip each.
const timeoutCache = new Map(); // uid -> { expires: number, result: object }
const TIMEOUT_CACHE_TTL_MS = 30 * 1000;

function cacheTimeoutResult(uid, result) {
    timeoutCache.set(uid, { expires: Date.now() + TIMEOUT_CACHE_TTL_MS, result });
    if (timeoutCache.size > 500) {
        const now = Date.now();
        for (const [key, entry] of timeoutCache) {
            if (entry.expires <= now) timeoutCache.delete(key);
        }
    }
    return result;
}

async function checkTimeout(uid, env, userToken, accessToken) {
    const cached = timeoutCache.get(uid);
    if (cached && cached.expires > Date.now()) return cached.result;

    let result = { timedOut: false };
    try {
        // Timeouts are enforced from the SOCIAL RTDB. This Worker runs with
        // ReKindle Social credentials and cannot read the primary project's
        // `timeouts/{uid}` (the user token belongs to the social project and
        // the social service account gets 401 from rekindle-dd1fa), so the old
        // primary read silently failed and no timeout was ever enforced here.
        // The moderation UIs write the primary copy for the client banner and
        // mirror it here; see docs/agent/moderation-reports.md.
        const res = await rtdbSocialGet(`timeouts/${uid}`, accessToken);
        const data = res.data;
        if (data && typeof data.until === "number") {
            const now = Date.now();
            if (data.until > now) {
                const remainingMinutes = Math.ceil((data.until - now) / 60000);
                result = { timedOut: true, remainingMinutes };
            }
        }
    } catch (e) {
        // Fail open: a transient RTDB error must not block every social write.
        console.error("[Moderate] Timeout check failed:", e.message);
    }
    return cacheTimeoutResult(uid, result);
}

/* ------------------------------------------------------------------ */
/*  FIREBASE TOKEN VERIFICATION                                        */
/* ------------------------------------------------------------------ */
const GOOGLE_JWK_URL = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
const GOOGLE_JWK_TTL_MS = 6 * 60 * 60 * 1000; // Google's Cache-Control max-age is ~6h

async function fetchGoogleJwks() {
    const cacheKey = new Request(GOOGLE_JWK_URL);
    let cache = null;
    try {
        cache = caches.default;
        const cached = await cache.match(cacheKey);
        if (cached) {
            const ts = Number(cached.headers.get("x-cache-ts") || 0);
            if (ts > 0 && Date.now() - ts < GOOGLE_JWK_TTL_MS) {
                try {
                    return await cached.json();
                } catch (e) {
                    // Corrupt cached entry — fall through to network
                }
            }
        }
    } catch (e) {
        cache = null; // Cache API unavailable — fall through to network
    }

    const keysRes = await fetch(GOOGLE_JWK_URL);
    if (!keysRes.ok) throw new Error("Could not fetch Google public keys: " + keysRes.status);

    if (cache) {
        try {
            const headers = new Headers(keysRes.headers);
            headers.set("x-cache-ts", String(Date.now()));
            headers.set("Cache-Control", "public, max-age=21600");
            await cache.put(cacheKey, new Response(keysRes.clone().body, { status: keysRes.status, headers }));
        } catch (e) {
            // Cache write failures are non-fatal
        }
    }
    return keysRes.json();
}

async function verifyFirebaseToken(token, env) {
    const parts = token.split(".");
    if (parts.length !== 3) throw new Error("Malformed token: expected 3 parts");

    const b64decode = (base64) => {
        const padded = base64 + "=".repeat((4 - base64.length % 4) % 4);
        return JSON.parse(atob(padded));
    };

    let header, payload;
    try {
        header = b64decode(parts[0]);
        payload = b64decode(parts[1]);
    } catch (e) {
        throw new Error("Failed to decode token payload: " + e.message);
    }

    const now = Math.floor(Date.now() / 1000);
    if (payload.exp < now) throw new Error("Token expired");

    // Accept tokens from either the main Firebase project or the social project
    const sa = resolveServiceAccount(env);
    const allowedAuds = [env.FIREBASE_PROJECT_ID, sa.projectId].filter(Boolean);
    if (allowedAuds.length === 0) {
        throw new Error("No Firebase project IDs configured. Set FIREBASE_PROJECT_ID or SOCIAL_SERVICE_ACCOUNT_JSON with a project_id.");
    }
    if (!allowedAuds.includes(payload.aud)) {
        throw new Error(`Invalid audience: token aud="${payload.aud}" not in allowed=[${allowedAuds.join(", ")}]`);
    }
    const validIss = allowedAuds.map(id => `https://securetoken.google.com/${id}`);
    if (!validIss.includes(payload.iss)) {
        throw new Error(`Invalid issuer: token iss="${payload.iss}" not in allowed=[${validIss.join(", ")}]`);
    }

    const keys = await fetchGoogleJwks();

    const jwk = keys.keys.find(k => k.kid === header.kid);
    if (!jwk) throw new Error("Unknown signing key: kid=" + header.kid);

    const cryptoKey = await crypto.subtle.importKey(
        "jwk", jwk,
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false, ["verify"]
    );

    const data = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const sig = Uint8Array.from(atob(parts[2].replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));

    const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", cryptoKey, sig, data);
    if (!valid) throw new Error("Invalid token signature");

    return payload;
}

/* ------------------------------------------------------------------ */
/*  GOOGLE SERVICE ACCOUNT AUTH                                        */
/* ------------------------------------------------------------------ */
async function getCachedAccessToken(env) {
    const now = Date.now();
    if (cachedAccessToken && cachedTokenExpiry > now + 60000) {
        return cachedAccessToken;
    }
    const token = await getGoogleAccessToken(env);
    cachedAccessToken = token;
    cachedTokenExpiry = now + 3600000;
    return token;
}

async function getGoogleAccessToken(env) {
    const sa = resolveServiceAccount(env);
    const clientEmail = sa.clientEmail;
    const privateKeyPEM = sa.privateKey;

    // Unescape literal newlines that may have come from CLI input
    let normalizedPem = privateKeyPEM.replace(/\\n/g, "\n");

    // Regex pull body
    const match = normalizedPem.match(/-----BEGIN PRIVATE KEY-----([\s\S]+?)-----END PRIVATE KEY-----/);
    let privateKeyBody = match ? match[1] : normalizedPem
        .replace(/-----BEGIN PRIVATE KEY-----/g, "")
        .replace(/-----END PRIVATE KEY-----/g, "");
    privateKeyBody = privateKeyBody.replace(/\s+/g, "");

    if (!privateKeyBody) throw new Error("Could not extract private key body from PEM");

    let binaryKey;
    try {
        binaryKey = str2ab(atob(privateKeyBody));
    } catch (e) {
        throw new Error("Failed to base64-decode private key: " + e.message);
    }

    let key;
    try {
        key = await crypto.subtle.importKey(
            "pkcs8",
            binaryKey,
            { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
            false,
            ["sign"]
        );
    } catch (e) {
        throw new Error(`ImportKey failed. Key size: ${binaryKey.byteLength} bytes. Error: ${e.message}`);
    }

    const now = Math.floor(Date.now() / 1000);
    const header = { alg: "RS256", typ: "JWT" };
    const claim = {
        iss: clientEmail,
        scope: "https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email",
        aud: "https://oauth2.googleapis.com/token",
        exp: now + 3600,
        iat: now
    };

    const encodedHeader = b64url(JSON.stringify(header));
    const encodedClaim = b64url(JSON.stringify(claim));
    const unsignedToken = `${encodedHeader}.${encodedClaim}`;

    const signature = await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        key,
        new TextEncoder().encode(unsignedToken)
    );

    const signedToken = `${unsignedToken}.${b64urlEncode(signature)}`;

    const params = new URLSearchParams();
    params.append("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer");
    params.append("assertion", signedToken);

    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params
    });

    const tokenData = await tokenRes.json();
    if (tokenData.error) {
        throw new Error("Google OAuth2 Error: " + JSON.stringify(tokenData));
    }
    return tokenData.access_token;
}

function str2ab(str) {
    const buf = new ArrayBuffer(str.length);
    const view = new Uint8Array(buf);
    for (let i = 0; i < str.length; i++) view[i] = str.charCodeAt(i);
    return buf;
}

function b64url(str) {
    return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlEncode(buffer) {
    let binary = "";
    const bytes = new Uint8Array(buffer);
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/* ------------------------------------------------------------------ */
/*  ASCII EMOJI STRIPPING                                              */
/* ------------------------------------------------------------------ */
// These are the ASCII art emojis from @emojis.js. They must be stripped
// before OpenAI moderation because the model incorrectly flags innocent
// emoticons (e.g. Lenny face, shrug) as sexual or harassing.
const ASCII_EMOJI_ARTS = [
    "\\˚ㄥ˚\\", "☁ ▅▒░☼‿☼░▒▅ ☁", "ˁ˚ᴥ˚ˀ", "⎦˚◡˚⎣", "<*_*>",
    "(-(-_(-_-)_-)-)", "(✿ ♥‿♥)", "㋡", "(⌒▽⌒)", "(◔/‿\\◔)",
    "(⋗_⋖)", "ة_ة", "\\(^-^)/", "◕_◕", "(っ◕‿◕)っ", "( ͠° ͟ʖ ͡°)",
    "ʘ‿ʘ", "(｡◕‿◕｡)", "☜(⌒▽⌒)☞", "ヽ(´▽`)/", "ヽ(´ー｀)ノ",
    "⊂(◉‿◉)つ", "(づ￣ ³￣)づ", "“ヽ(´▽｀)ノ”", "♥‿♥", "( ˘ ³˘)♥",
    "\\(ᵔᵕᵔ)/", "ᴖ̮ ̮ᴖ", "-`ღ´-", "ಠ_ಠ", "(╬ ಠ益ಠ)", "ლ(ಠ益ಠლ)",
    "ಠ‿ಠ", "ಥ_ಥ", "ಥ﹏ಥ", "٩◔̯◔۶", "(´･_･`)", "(ಥ⌣ಥ)", "눈_눈",
    "( ఠ ͟ʖ ఠ)", "( ͡ಠ ʖ̯ ͡ಠ)", "( ಠ ʖ̯ ಠ)", "(ᵟຶ︵ ᵟຶ)", "¯\\_(ツ)_/¯",
    "( ͡° ͜ʖ ͡°)", "ᕙ(⇀‸↼‶)ᕗ", "┌(ㆆ㉨ㆆ)ʃ", "(•̀ᴗ•́)و ̑̑",
    "(☞ﾟヮﾟ)☞", "(っ▀¯▀)つ", "(∩｀-´)⊃━☆ﾟ.*･｡ﾟ", "(╯°□°）╯︵ ┻━┻",
    "┬─┬ ノ( ゜-゜ノ)", "┬─┬⃰͡ (ᵔᵕᵔ͜ )", "(ง'̀-'́)ง", "ʕ•ᴥ•ʔ",
    "ʕᵔᴥᵔʔ", "ʕ •`ᴥ•´ʔ", "V•ᴥ•V", "ฅ^•ﻌ•^ฅ", "ʕ •́؈•̀ ₎",
    "{•̃_•̃}", "(ᵔᴥᵔ)", "[¬º-°]¬", "ƪ(ړײ)‎ƪ​​", "¯\\(°_o)/¯",
    "⊙﹏⊙", "¯\\_(⊙︿⊙)_/¯", "¿ⓧ_ⓧﮌ", "(⊙.☉)7", "٩(๏_๏)۶",
    "(⊙_◎)", "ミ●﹏☉ミ", "(Ծ‸ Ծ)", "⥀.⥀", "♨_♨", "(._.)"
];

// Sort longest first so we don't accidentally leave partial matches when
// a longer emoji contains a shorter one.
ASCII_EMOJI_ARTS.sort((a, b) => b.length - a.length);

function stripAsciiEmojis(text) {
    if (!text || typeof text !== "string") return text;
    let cleaned = text;
    for (const emoji of ASCII_EMOJI_ARTS) {
        cleaned = cleaned.split(emoji).join("");
    }
    return cleaned.trim();
}

/* ------------------------------------------------------------------ */
/*  OPENAI MODERATION                                                  */
/* ------------------------------------------------------------------ */
const moderationCache = new Map(); // text -> { result, expiry }
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

async function moderateContent(text, apiKey, imageUrl) {
    if (!apiKey) throw new Error("OpenAI API key not configured");

    // Strip ASCII emojis before moderation — the OpenAI model flags innocent
    // emoticons (e.g. Lenny face) as sexual/harassing.
    const strippedText = text ? stripAsciiEmojis(text) : "";

    if (!strippedText && !imageUrl) return { flagged: false, categories: {} };

    // Check cache (text-only, using stripped text)
    if (!imageUrl && strippedText) {
        const cached = moderationCache.get(strippedText);
        if (cached && cached.expiry > Date.now()) {
            return cached.result;
        }
    }

    let requestBody;
    if (imageUrl) {
        const input = [{ type: "image_url", image_url: { url: imageUrl } }];
        if (strippedText) {
            input.unshift({ type: "text", text: strippedText });
        }
        requestBody = {
            model: "omni-moderation-latest",
            input: input
        };
        console.log("[MODERATION] Sending image to OpenAI. Image URL length:", imageUrl.length, "hasText:", !!strippedText, "categories with image support: sexual, violence, violence/graphic, self-harm, self-harm/intent, self-harm/instructions");
    } else {
        requestBody = {
            model: "omni-moderation-latest",
            input: strippedText
        };
    }

    const callOpenAI = async () => {
        return fetch("https://api.openai.com/v1/moderations", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${apiKey}`
            },
            body: JSON.stringify(requestBody)
        });
    };

    let resp = await callOpenAI();

    // Retry once on 429
    if (resp.status === 429) {
        const retryAfter = resp.headers.get("retry-after");
        const delayMs = retryAfter ? parseInt(retryAfter) * 1000 : 2000;
        await new Promise(r => setTimeout(r, delayMs));
        resp = await callOpenAI();
    }

    if (!resp.ok) {
        const errText = await resp.text();
        let payload = null;
        try { payload = JSON.parse(errText); } catch (e) { payload = null; }
        const apiCode = (payload && payload.error && payload.error.code) || "";
        const apiMessage = (payload && payload.error && payload.error.message) || errText;

        // OpenAI returns 403 with unsupported_country_region_territory when the
        // request originates in a region it cannot serve. That is an
        // infrastructure limitation, not a problem with the user's message or
        // account, and the client must say so instead of showing a generic
        // "chat unavailable" transport error.
        const regionBlocked = resp.status === 451 ||
            /unsupported_country_region_territory/i.test(apiCode + " " + apiMessage) ||
            (resp.status === 403 && /country|region|territory|unsupported/i.test(apiMessage));
        if (regionBlocked) {
            const e = new Error("Automatic content moderation is not available in your region.");
            e.code = "moderation_region_blocked";
            e.status = 503;
            throw e;
        }

        console.error("[MODERATION] OpenAI unavailable:", resp.status, apiCode, apiMessage.slice(0, 300));
        const e = new Error("Automatic content moderation is temporarily unavailable.");
        e.code = "moderation_unavailable";
        e.status = 503;
        throw e;
    }

    const data = await resp.json();
    const result = data.results && data.results[0];
    if (!result) {
        console.log("[MODERATION] No results from OpenAI");
        return { flagged: false, categories: {} };
    }

    const rawResult = {
        flagged: result.flagged === true,
        categories: result.categories || {},
        categoryScores: result.category_scores || {},
        appliedInputTypes: result.category_applied_input_types || {}
    };

    // Text uses REKINDLE's per-category thresholds so ordinary words ("die",
    // "evil") do not reject a whole message; images keep the model's verdict.
    // See moderation-policy.mjs and scripts/test-moderation-policy.js.
    const policy = applyModerationPolicy(rawResult, { isImage: !!imageUrl });

    const moderationResult = {
        flagged: policy.flagged,
        categories: policy.categories,
        categoryScores: rawResult.categoryScores,
        appliedInputTypes: rawResult.appliedInputTypes
    };

    if (rawResult.flagged && !policy.flagged) {
        console.log("[MODERATION] OpenAI flagged but policy suppressed:", JSON.stringify(policy.suppressed), "scores:", JSON.stringify(rawResult.categoryScores));
    }

    console.log("[MODERATION] OpenAI result — flagged:", moderationResult.flagged, "categories:", JSON.stringify(moderationResult.categories), "scores:", JSON.stringify(moderationResult.categoryScores), "appliedInputTypes:", JSON.stringify(moderationResult.appliedInputTypes));

    // Store in cache (text-only, using stripped text)
    if (!imageUrl && strippedText && typeof strippedText === "string") {
        moderationCache.set(strippedText, { result: moderationResult, expiry: Date.now() + CACHE_TTL_MS });
    }

    return moderationResult;
}

function formatFlaggedCategories(categories) {
    const friendlyNames = {
        sexual: "sexual content",
        hate: "hate speech",
        harassment: "harassment",
        "self-harm": "self-harm",
        "sexual/minors": "sexual content involving minors",
        "hate/threatening": "threatening hate speech",
        "violence/graphic": "graphic violence",
        violence: "violence",
        "harassment/threatening": "threatening harassment",
        "self-harm/intent": "self-harm intent",
        "self-harm/instructions": "self-harm instructions"
    };
    const flagged = Object.entries(categories)
        .filter(([key, value]) => value === true && key !== "flagged")
        .map(([key]) => friendlyNames[key] || key.replace(/\//g, " / "));
    if (flagged.length === 0) return "inappropriate content";
    if (flagged.length === 1) return flagged[0];
    return flagged.slice(0, -1).join(", ") + " and " + flagged[flagged.length - 1];
}

function moderationErrorMessage(mod) {
    const reasons = formatFlaggedCategories(mod.categories);
    return "Your message was flagged for " + reasons + " and cannot be posted.";
}

/* ------------------------------------------------------------------ */
/*  REPORT COMMENTS                                                    */
/* ------------------------------------------------------------------ */
// Every report must explain itself. The client modal checks the same rule
// before sending (js/reports.js), but the client is bypassable, so this is
// the authoritative gate for all report types.
//
// KEEP IN SYNC with hasProperWord()/reportCommentError() in js/reports.js.
const REPORT_COMMENT_MAX = 500;

function hasProperWord(text) {
    if (!text) return false;
    try {
        return new RegExp("\\p{L}{2,}", "u").test(text);
    } catch (e) {
        return /[A-Za-z]{2,}/.test(text);
    }
}

function reportCommentError(comment) {
    const text = String(comment || "").trim();
    if (!text) {
        return "Please add a comment explaining what is wrong with this content.";
    }
    if (!hasProperWord(text)) {
        return "Please write at least one word — symbols, numbers or emoji alone are not enough.";
    }
    if (text.length > REPORT_COMMENT_MAX) {
        return `Please keep the comment under ${REPORT_COMMENT_MAX} characters.`;
    }
    return "";
}

/* ------------------------------------------------------------------ */
/*  LOGGING                                                            */
/* ------------------------------------------------------------------ */
async function logAutomodRejection(env, uid, contentType, text, categories, options) {
    try {
        const opts = options || {};
        const entry = {
            uid,
            contentType,
            // DM text is private: never copy it into the general automod log.
            // Categories are enough to audit the decision.
            text: opts.storeText === false ? "[redacted: private message]" : String(text || "").substring(0, 500),
            categories,
            timestamp: { ".sv": "timestamp" },
            source: "openai_moderation"
        };
        // automod_log is writable only by the owner and the social service
        // account (rtdb-social-rules.json). This used to pass the caller's ID
        // token, which every ordinary user is denied, so the catch below
        // silently swallowed every rejection and the log stayed empty.
        const token = await getCachedAccessToken(env);
        await rtdbPushWithAccessToken("automod_log", entry, token);
    } catch (e) {
        console.error("Failed to log automod rejection:", e);
    }
}

/* ------------------------------------------------------------------ */
/*  RATE LIMITING (RTDB-backed token bucket, global)                   */
/* ------------------------------------------------------------------ */
// Per-user, per-content-type token-bucket state lives in the social RTDB
// so it is shared across all Cloudflare Worker isolates and cannot be
// bypassed by parallel requests or different regions.
const RATE_LIMIT_CONFIG = {
    kindlechat: { capacity: 5, refillMs: 12000 },
    topic: { capacity: 3, refillMs: 28800000 },      // 8 hours
    topic_comment: { capacity: 5, refillMs: 12000 },  // match kindlechat
    neighbourhood_post: { capacity: 5, refillMs: 300000 },
    neighbourhood_comment: { capacity: 10, refillMs: 30000 },
    // Direct messages: replies are conversational but capped per user, and
    // starting conversations is much rarer (Pro-only + acceptance gate).
    dm: { capacity: 8, refillMs: 8000 },
    dm_request: { capacity: 5, refillMs: 7200000 },   // 2 hours, plus a 3-pending cap
    report: { capacity: 60, refillMs: 3600000, refillAmount: 60 }  // 60 per hour, burst allowed
};

async function rtdbSocialGet(path, accessToken) {
    const url = `https://rekindle-socials-default-rtdb.firebaseio.com/${path}.json`;
    const resp = await fetch(url, {
        method: "GET",
        headers: {
            "Accept": "application/json",
            "Authorization": `Bearer ${accessToken}`
        }
    });
    const etag = resp.headers.get("ETag") || resp.headers.get("etag");
    if (!resp.ok) {
        const errText = await resp.text();
        throw new Error(`RTDB get failed (${resp.status}): ${errText}`);
    }
    const data = await resp.json();
    return { data, etag };
}

async function rtdbSocialPut(path, data, etag, accessToken) {
    const url = `https://rekindle-socials-default-rtdb.firebaseio.com/${path}.json`;
    const headers = {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "Authorization": `Bearer ${accessToken}`
    };
    if (etag) headers["If-Match"] = etag;
    const resp = await fetch(url, {
        method: "PUT",
        headers,
        body: JSON.stringify(data)
    });
    if (resp.status === 412) {
        return { ok: false, conflict: true };
    }
    if (!resp.ok) {
        const errText = await resp.text();
        throw new Error(`RTDB put failed (${resp.status}): ${errText}`);
    }
    return { ok: true };
}

async function consumeRateLimitToken(uid, contentType, accessToken, spamOpts) {
    const config = RATE_LIMIT_CONFIG[contentType];
    if (!config) return { allowed: true };

    const path = `kindlechat/server_rate_limits/${uid}/${contentType}`;
    const maxRetries = 5;
    const baseBackoffMs = 25;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
        const { data, etag } = await rtdbSocialGet(path, accessToken);
        const now = Date.now();

        let bucket;
        if (data && typeof data.tokens === "number" && typeof data.lastRefill === "number") {
            bucket = data;
        } else {
            bucket = { tokens: config.capacity, lastRefill: now };
        }

        // Strike mute is checked before a token is spent. While it is active
        // every attempt is rejected and the mute is not extended (so the
        // cooldown actually ends); no PUT is needed on these requests.
        if (contentType === "kindlechat" && spamOpts && typeof spamOpts.text === "string" && spamOpts.text.length) {
            const muted = activeChatMute(bucket, now);
            if (muted) {
                return {
                    allowed: false,
                    spamBlocked: true,
                    retryAfter: muted.retryAfter,
                    message: muted.message
                };
            }
        }

        // Refill tokens based on elapsed time
        const elapsed = now - bucket.lastRefill;
        const refills = Math.floor(elapsed / config.refillMs);
        const refillAmount = config.refillAmount || 1;
        bucket.tokens = Math.min(config.capacity, bucket.tokens + (refills * refillAmount));
        bucket.lastRefill = bucket.lastRefill + (refills * config.refillMs);

        if (bucket.tokens < 1) {
            const retryAfter = config.refillMs - ((now - bucket.lastRefill) % config.refillMs);
            return { allowed: false, retryAfter: Math.ceil(retryAfter / 1000) };
        }

        bucket.tokens -= 1;
        bucket.updatedAt = now;

        // Repetition + long-duplicate + strike guard: evaluated on the bucket
        // we already read above and persisted in the same PUT, so it costs no
        // extra Firebase operations.
        let spamBlock = null;
        if (spamOpts && typeof spamOpts.text === "string" && spamOpts.text.length) {
            if (contentType === "kindlechat") {
                const evaluation = evaluateChatSpam(bucket, spamOpts.text, now, spamOpts.isArt === true);
                bucket.rep = evaluation.rep;
                bucket.dups = evaluation.dups;
                bucket.strikes = evaluation.strikes;
                bucket.muteUntil = evaluation.muteUntil;
                spamBlock = evaluation.blocked;
            } else {
                // DMs keep the original repetition-only behaviour. The long
                // paste ring and chat mute are KindleChat-specific so this
                // change cannot mute a private conversation.
                const evaluation = evaluateChatRepetition(bucket.rep, spamOpts.text, now, spamOpts.isArt === true);
                bucket.rep = evaluation.rep;
                spamBlock = evaluation.blocked;
            }
        }

        const putResult = await rtdbSocialPut(path, bucket, etag, accessToken);
        if (putResult.ok) {
            if (spamBlock) {
                return {
                    allowed: false,
                    spamBlocked: true,
                    retryAfter: spamBlock.retryAfter,
                    message: spamBlock.message
                };
            }
            return { allowed: true };
        }

        // 412 conflict — another isolate updated the bucket. Retry with backoff.
        const backoff = baseBackoffMs * Math.pow(2, attempt);
        await new Promise(r => setTimeout(r, backoff));
    }

    // Too many conflicts. Be safe and reject.
    return { allowed: false, retryAfter: Math.ceil(config.refillMs / 1000) };
}

/* ------------------------------------------------------------------ */
/*  DIRECT MESSAGES (social RTDB only)                                 */
/* ------------------------------------------------------------------ */
// EVERY path here lives in the rekindle-socials RTDB. DM content must never
// be written to the primary (rekindle-dd1fa) database: the chat, its reports
// and the moderation worker all operate against the social project.
const DM_THREADS_PATH = "kindlechat/dm_threads";
const DM_MESSAGES_PATH = "kindlechat/dm_messages";
const DM_USER_THREADS_PATH = "kindlechat/dm_user_threads";
const DM_PREFS_PATH = "kindlechat/dm_prefs";
const DM_BLOCKS_PATH = "kindlechat/dm_blocks";
const DM_CONFIG_PATH = "kindlechat/config";
const DM_MAX_MESSAGE = 1000;
const DM_MAX_REQUEST = 300;
const DM_MAX_PENDING_OUTGOING = 3;
const DM_FLAG_CACHE_MS = 60000;

let dmFlagCache = { key: null, value: false, ts: 0 };

// Deterministic thread id. UIDs are alphanumeric in Firebase, and sorting
// makes the id identical no matter who initiates, so two people can never
// create two parallel threads and a blocked pair can never restart.
function dmThreadId(uidA, uidB) {
    const a = String(uidA || "").trim();
    const b = String(uidB || "").trim();
    if (!a || !b || a === b) return "";
    if (!/^[A-Za-z0-9]{6,128}$/.test(a) || !/^[A-Za-z0-9]{6,128}$/.test(b)) return "";
    return "dm_" + [a, b].sort().join("_");
}

// Reports for DM messages must carry the thread id in their contentPath
// (a message id alone cannot identify the thread). This parser is strict so
// a forged path cannot reach an arbitrary RTDB location during auto-delete.
function parseDmMessagePath(path) {
    const parts = String(path || "").split("/");
    if (parts.length !== 4) return null;
    if (parts[0] !== "kindlechat" || parts[1] !== "dm_messages") return null;
    const threadId = parts[2];
    const messageId = parts[3];
    if (!/^dm_[A-Za-z0-9]+_[A-Za-z0-9]+$/.test(threadId)) return null;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(messageId)) return null;
    return { threadId, messageId };
}

function dmFlagKeyForOrigin(origin) {
    // Beta gets its own switch because beta and production share the same
    // social project. Everything else (prod/lite/legacy/no-origin) uses the
    // production switch.
    return origin === "https://beta.rekindle.ink" ? "dm_beta_enabled" : "dm_enabled";
}

async function isDmEnabledForOrigin(origin, accessToken) {
    const key = dmFlagKeyForOrigin(origin);
    const now = Date.now();
    if (dmFlagCache.key === key && (now - dmFlagCache.ts) < DM_FLAG_CACHE_MS) {
        return dmFlagCache.value;
    }
    try {
        const res = await rtdbSocialGet(DM_CONFIG_PATH, accessToken);
        const value = !!(res.data && res.data[key] === true);
        dmFlagCache = { key, value, ts: now };
        return value;
    } catch (e) {
        // Fail closed: if the switch cannot be read, do not open new DMs.
        console.error("[DM] config read failed:", e.message);
        dmFlagCache = { key, value: false, ts: now };
        return false;
    }
}

async function rtdbSocialQuery(path, query, accessToken) {
    const url = `https://rekindle-socials-default-rtdb.firebaseio.com/${path}.json?${query}&access_token=${encodeURIComponent(accessToken)}`;
    const resp = await fetch(url);
    if (!resp.ok) {
        const errText = await resp.text();
        throw new Error(`RTDB query failed (${resp.status}): ${errText}`);
    }
    return await resp.json();
}

async function getDmThreadWithEtag(threadId, accessToken) {
    const res = await rtdbSocialGet(`${DM_THREADS_PATH}/${threadId}`, accessToken);
    return {
        thread: res.data && typeof res.data === "object" ? res.data : null,
        etag: res.etag || null
    };
}

async function countPendingOutgoingDmRequests(uid, accessToken) {
    try {
        const data = await rtdbSocialQuery(
            `${DM_USER_THREADS_PATH}/${uid}`,
            'orderBy="status"&equalTo="pending"',
            accessToken
        );
        if (!data || typeof data !== "object") return 0;
        let count = 0;
        Object.keys(data).forEach(function (threadId) {
            const row = data[threadId];
            if (row && row.requestedBy === uid) count++;
        });
        return count;
    } catch (e) {
        // A failed count must not silently disable the cap; treat as over cap.
        console.error("[DM] pending count failed:", e.message);
        return DM_MAX_PENDING_OUTGOING;
    }
}

async function getDmAllowRequests(uid, accessToken) {
    try {
        const res = await rtdbSocialGet(`${DM_PREFS_PATH}/${uid}/allowRequests`, accessToken);
        // Missing prefs (null) means the default: requests allowed.
        return res.data !== false;
    } catch (e) {
        // Fail closed: if the preference cannot be read, do not create a new
        // conversation. The acceptance gate is a second layer, not a reason
        // to ignore an explicit opt-out.
        console.error("[DM] preference read failed:", e.message);
        return false;
    }
}

async function hasDmBlock(uidA, uidB, accessToken) {
    try {
        const [forward, reverse] = await Promise.all([
            rtdbSocialGet(`${DM_BLOCKS_PATH}/${uidA}/${uidB}`, accessToken),
            rtdbSocialGet(`${DM_BLOCKS_PATH}/${uidB}/${uidA}`, accessToken)
        ]);
        return forward.data === true || reverse.data === true;
    } catch (e) {
        // Fail closed: if the block list cannot be read, do not create a new
        // conversation (a missed request is safer than a missed block).
        console.error("[DM] block check failed:", e.message);
        return true;
    }
}

function isValidDmText(text, maxLength) {
    return typeof text === "string" && text.trim().length > 0 && text.length <= maxLength;
}

// A block overwrites the thread status, so dm_block records the status it
// replaced in blockedFromStatus. Unblocking puts the conversation back the way
// it was: an accepted conversation reopens, a pending request returns to the
// inbox for a fresh accept/decline. Threads blocked before blockedFromStatus
// existed fall back on the transition timestamps.
function dmStatusAfterUnblock(thread) {
    const prior = thread && thread.blockedFromStatus;
    if (prior === "pending" || prior === "accepted" || prior === "declined") return prior;
    if (thread && thread.acceptedAt) return "accepted";
    if (thread && thread.declinedAt) return "declined";
    return "pending";
}

function dmIndexRow(otherUid, thread, lastMessageAt, lastMessageUid) {
    const row = {
        otherUid,
        requestedBy: thread.requestedBy,
        status: thread.status,
        // Use the RTDB server timestamp so the inbox and the client's
        // lastReadAt (also a server timestamp) share one clock.
        lastMessageAt: typeof lastMessageAt === "number" ? lastMessageAt : { ".sv": "timestamp" },
        lastMessageUid: lastMessageUid || thread.requestedBy || ""
    };
    if (thread.blockedBy) row.blockedBy = thread.blockedBy;
    return row;
}

async function writeDmIndexRow(uid, threadId, row, accessToken) {
    // PATCH (not PUT): lastReadAt is written by the client and must survive
    // every new message. PATCH also creates the row on first contact.
    await rtdbPatchWithAccessToken(`${DM_USER_THREADS_PATH}/${uid}/${threadId}`, row, accessToken);
}

// Mirrors a thread status transition into both participants' inbox rows.
// Two reads here are fine: transitions are rare, and a missing row is rebuilt
// from the thread. blockedBy must be removed when the block is lifted or both
// inboxes keep showing "You blocked this person".
async function writeDmStatusToIndexRows(uid, other, threadId, thread, accessToken) {
    const myRowPath = `${DM_USER_THREADS_PATH}/${uid}/${threadId}`;
    const otherRowPath = `${DM_USER_THREADS_PATH}/${other}/${threadId}`;
    const [myRowRes, otherRowRes] = await Promise.all([
        rtdbSocialGet(myRowPath, accessToken).catch(function () { return { data: null }; }),
        rtdbSocialGet(otherRowPath, accessToken).catch(function () { return { data: null }; })
    ]);
    const myRow = (myRowRes.data && typeof myRowRes.data === "object")
        ? myRowRes.data
        : dmIndexRow(other, thread, null, thread.requestedBy);
    const otherRow = (otherRowRes.data && typeof otherRowRes.data === "object")
        ? otherRowRes.data
        : dmIndexRow(uid, thread, null, thread.requestedBy);
    myRow.status = thread.status;
    otherRow.status = thread.status;
    if (thread.blockedBy) {
        myRow.blockedBy = thread.blockedBy;
        otherRow.blockedBy = thread.blockedBy;
    } else {
        delete myRow.blockedBy;
        delete otherRow.blockedBy;
    }
    await Promise.all([
        rtdbSetWithAccessToken(myRowPath, myRow, accessToken),
        rtdbSetWithAccessToken(otherRowPath, otherRow, accessToken)
    ]);
}

function otherDmParticipant(thread, uid) {
    const participants = (thread && thread.participants) || {};
    const others = Object.keys(participants).filter(function (p) { return p !== uid; });
    return others.length === 1 ? others[0] : "";
}

// Report-scoped context. Only called when a participant reports a message, so
// moderators never get a blanket read rule on private conversations.
async function getDmReportContext(threadId, accessToken) {
    try {
        const data = await rtdbSocialQuery(
            `${DM_MESSAGES_PATH}/${threadId}`,
            'orderBy="timestamp"&limitToLast=10',
            accessToken
        );
        if (!data || typeof data !== "object") return [];
        return Object.keys(data).map(function (key) {
            const msg = data[key] || {};
            return {
                uid: msg.uid || "",
                text: String(msg.text || "").substring(0, 500),
                timestamp: typeof msg.timestamp === "number" ? msg.timestamp : 0
            };
        }).sort(function (a, b) { return a.timestamp - b.timestamp; });
    } catch (e) {
        console.error("[DM] report context fetch failed:", e.message);
        return [];
    }
}

/* ------------------------------------------------------------------ */
/*  TEXT NORMALISATION / HASHING (used by the chat repetition guard)   */
/* ------------------------------------------------------------------ */
// `kindlechat/user_recent` is retired: nothing records to it any more, so
// the per-type duplicate checks were removed rather than left spending one
// RTDB read per topic / comment / post. Chat repeats are handled by the
// bucket-backed guard below; these helpers only normalise and hash text.
const DUPLICATE_WINDOW_MS = 5 * 60 * 1000;      // exact-repeat window for chat

function normalizeForDedupe(text) {
    if (!text) return "";
    return String(text)
        .toLowerCase()
        .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
        .replace(/[^\p{L}\p{N}\s]/gu, " ")
        .replace(/\s+/g, " ")
        .trim();
}

function hashDedupeKey(text) {
    const normalized = normalizeForDedupe(text);
    let hash = 5381;
    for (let i = 0; i < normalized.length; i++) {
        hash = ((hash << 5) + hash) + normalized.charCodeAt(i);
    }
    return String(hash >>> 0);
}

/* ------------------------------------------------------------------ */
/*  KINDLE CHAT REPETITION GUARD                                       */
/* ------------------------------------------------------------------ */
// Repetition state lives INSIDE the existing server_rate_limits bucket, so
// this guard adds ZERO Firebase reads/writes: that bucket is already read
// and written once per message by consumeRateLimitToken().
//
// Why not kindlechat/user_recent? Those writes were fire-and-forget after
// the response had been sent (no ctx.waitUntil) and they silently stopped
// persisting: the newest entry is 2026-09-21, so exact-duplicate blocking
// had been dead for a month. That is how the 2026-10-19 "hello hello
// hello" flood went straight through. Replacing the three extra
// user_recent ops per chat message (check GET + record PUT + cleanup GET)
// with this guard is a net REDUCTION of 3 Firebase operations.
//
// Stored shape (compact string, hashes only - never message text):
//   bucket.rep = "<ts>:<textHash>:<dominantHash>:<tokHash> <tokHash>|..."
// holding the user's most recent message shapes (newest first).
const CHAT_REP_WINDOW_MS = 10 * 60 * 1000;           // near-repeat window
const CHAT_REP_DUP_WINDOW_MS = DUPLICATE_WINDOW_MS;  // 5 min, same as the old dedupe window
const CHAT_REP_SIMILARITY = 0.5;                     // Jaccard over de-duplicated token hashes
const CHAT_REP_LIMIT = 2;                            // 3rd near-identical message is rejected
const CHAT_REP_MAX_ENTRIES = 4;
const CHAT_REP_MAX_TOKENS = 16;

// Long-message duplicate ring (2026-11-24). Four shape slots are enough to
// catch a "hello hello hello" burst, but they are NOT enough for a flood that
// interleaves a handful of different lines between identical pastes: the
// 2026-11-24 spammer posted the same 819-char anthem five times, with four
// other lines in between each pair, so every copy evicted the one before it
// and the exact-duplicate check never fired. Keeping a separate, larger ring
// of fingerprints for substantial messages catches that without touching
// ordinary short chat ("lol", "hi", "ok") - which is why the ring only records
// messages of CHAT_LONG_DUP_MIN_CHARS+ characters.
//
// Stored alongside the shapes in the same rate-limit bucket (no extra ops):
//   bucket.dups = "<ts>:<textHash>:<shapeKey>|..."
// shapeKey hashes the de-duplicated token set, so stretched variants
// ("USSRRR..." vs "USSRRRRR...") and reordered repeats of the same paragraph
// share a key while a genuinely new long message does not.
const CHAT_LONG_DUP_WINDOW_MS = 10 * 60 * 1000;
const CHAT_LONG_DUP_MAX_ENTRIES = 24;
const CHAT_LONG_DUP_MIN_CHARS = 40;

// Repeated rejected spam attempts escalate to a real cooldown. Individual
// 429s did not deter the 2026-11-24 flood: the account simply switched to
// another Soviet phrase after each block. Three blocks inside ten minutes
// now mute chat for ten minutes. Respectful users never reach three blocks,
// so this cannot catch them; a spammer cannot outlast the window by rotating
// vocabulary because the long-duplicate ring keeps matching.
const CHAT_SPAM_STRIKE_WINDOW_MS = 10 * 60 * 1000;
const CHAT_SPAM_STRIKE_LIMIT = 3;
const CHAT_SPAM_MUTE_MS = 10 * 60 * 1000;

// Collapses character runs ("hello", "hellllo", "hhhhh...") and drops
// @mentions (conversation context, not content), so stretched spam and
// plain greetings compare equal. Character dominance is measured on the
// un-collapsed text, or a 120-character "aaaa...saaaa" mash would look
// like a three-letter word.
function chatTextShapes(text) {
    const raw = String(text || "")
        .toLowerCase()
        .replace(/(^|\s)@[a-z0-9_.\-]+/g, " ")
        .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
        .replace(/[^\p{L}\p{N}\s]/gu, " ")
        .replace(/\s+/g, " ")
        .trim();
    if (!raw) return { toks: [], dom: "" };
    const cleaned = raw.replace(/(.)\1+/g, "$1");
    const words = cleaned.split(" ");
    const counts = Object.create(null);
    const order = [];
    for (const w of words) {
        if (!w) continue;
        if (counts[w]) { counts[w]++; } else { counts[w] = 1; order.push(w); }
    }
    // A "dominant" token means one word (or one letter) carries the message:
    // "hello hello hello", "hi hi hi hi bhi hi", "aaaaaa". Those shapes must
    // match each other even when junk words are sprinkled in (Jaccard alone
    // dilutes them). Single-character dominants are tagged "#x" so a mashed
    // "a a a" and "aaaaaa" compare equal without colliding with words.
    let dominant = "";
    const letters = raw.replace(/\s+/g, "");
    if (letters.length >= 8) {
        const charCounts = Object.create(null);
        let topChar = "", topCharCount = 0;
        for (const ch of letters) {
            charCounts[ch] = (charCounts[ch] || 0) + 1;
            if (charCounts[ch] > topCharCount) { topCharCount = charCounts[ch]; topChar = ch; }
        }
        if (topCharCount >= Math.ceil(letters.length * 0.7)) dominant = hashDedupeKey("#" + topChar);
    }
    if (!dominant) {
        let topWord = "", topCount = 0;
        for (const w of order) {
            if (counts[w] > topCount) { topCount = counts[w]; topWord = w; }
        }
        if (words.length === 1 || topCount >= Math.max(2, Math.ceil(words.length * 0.5))) {
            dominant = topWord.length === 1 ? hashDedupeKey("#" + topWord) : hashDedupeKey(topWord);
        }
    }
    return {
        toks: order.slice(0, CHAT_REP_MAX_TOKENS).map(hashDedupeKey),
        dom: dominant,
        // Length drives the near-repeat exemption below. Keep it in the
        // stored entry too: an edited long message must be compared as a
        // long message, not just against the shape of the new text.
        len: normalizeForDedupe(text).length
    };
}

function decodeChatRep(rep) {
    if (!rep || typeof rep !== "string") return [];
    const out = [];
    for (const part of rep.split("|")) {
        const bits = part.split(":");
        if (bits.length < 3) continue;
        const t = Number(bits[0]);
        if (!t) continue;
        out.push({
            t: t,
            h: bits[1] || "",
            dom: bits[2] || "",
            toks: bits[3] ? bits[3].split(" ").filter(Boolean) : [],
            len: Number(bits[4]) || 0
        });
    }
    return out;
}

function encodeChatRep(entries) {
    return entries.map(e => e.t + ":" + e.h + ":" + (e.dom || "") + ":" + (e.toks || []).join(" ") + ":" + (e.len || 0)).join("|");
}

function chatTokenOverlap(a, b) {
    if (!a.length || !b.length) return 0;
    const B = Object.create(null);
    for (const t of b) B[t] = 1;
    let shared = 0;
    for (const t of a) { if (B[t]) shared++; }
    // a and b are already de-duplicated, so this is a plain Jaccard index
    return shared / (a.length + b.length - shared);
}

function chatShapesMatch(shape, entry) {
    if (shape.dom && entry.dom && shape.dom === entry.dom) return true;
    // Long messages are edited, not spammed: resending a paragraph with a few
    // words changed is normal (Kindle keyboards make full rewrites painful),
    // and Jaccard still sees the two versions as ~70-80% identical. Exact
    // duplicates and identical token sets are caught by the dups ring, and
    // real floods have a dominant word/letter, which is checked above. So do
    // not apply the near-repeat rule to two substantial messages.
    // (2026-12-04 report: "says i sent something already when i changed it by
    // four words ... then later i get a temp ban".)
    if (shape.len >= CHAT_LONG_DUP_MIN_CHARS && entry.len >= CHAT_LONG_DUP_MIN_CHARS) return false;
    return chatTokenOverlap(shape.toks, entry.toks) >= CHAT_REP_SIMILARITY;
}

// Returns { blocked: {retryAfter, message}|null, rep: <state to persist> }.
// The attempt is always recorded - blocked ones included - so a spammer
// cannot outlast the window by hammering send.
function evaluateChatRepetition(rep, text, now, isArt) {
    const entries = decodeChatRep(rep).filter(e => now - e.t >= 0 && now - e.t < CHAT_REP_WINDOW_MS);
    const textHash = hashDedupeKey(normalizeForDedupe(text));
    let blocked = null;

    if (isArt) {
        // Same drawing reposted (the placeholder caption must not be compared)
        for (const e of entries) {
            const age = now - e.t;
            if (e.h === textHash && age < CHAT_REP_DUP_WINDOW_MS) {
                blocked = {
                    retryAfter: Math.ceil((CHAT_REP_DUP_WINDOW_MS - age) / 1000),
                    message: "You already posted this pixel art recently. Modify it to post again."
                };
                break;
            }
        }
    } else {
        const shape = chatTextShapes(text);
        if (shape.toks.length) {
            // 1. Exact repeat within the duplicate window
            for (const e of entries) {
                const age = now - e.t;
                if (e.h === textHash && age < CHAT_REP_DUP_WINDOW_MS) {
                    blocked = {
                        retryAfter: Math.ceil((CHAT_REP_DUP_WINDOW_MS - age) / 1000),
                        message: "You just sent that message. Say something different - repeated messages are blocked to keep chat readable."
                    };
                    break;
                }
            }
            // 2. Same message reworded or stretched a few times in the window
            if (!blocked) {
                const ages = [];
                for (const e of entries) {
                    if (!e.toks.length) continue;
                    if (chatShapesMatch(shape, e)) ages.push(now - e.t);
                }
                if (ages.length >= CHAT_REP_LIMIT) {
                    ages.sort((x, y) => x - y);   // newest first
                    const wait = Math.ceil((CHAT_REP_WINDOW_MS - ages[CHAT_REP_LIMIT - 1]) / 1000);
                    blocked = {
                        retryAfter: Math.max(10, wait),
                        message: "You have sent the same message a few times. Please say something new - repeated messages are blocked to keep chat readable."
                    };
                }
            }
        }
    }

    const shape = isArt ? { toks: [], dom: "", len: 0 } : chatTextShapes(text);
    const next = [{ t: now, h: textHash, dom: shape.dom, toks: shape.toks, len: shape.len }]
        .concat(entries)
        .slice(0, CHAT_REP_MAX_ENTRIES);
    return { blocked: blocked, rep: encodeChatRep(next) };
}

function decodeChatDups(dups) {
    if (!dups || typeof dups !== "string") return [];
    const out = [];
    for (const part of dups.split("|")) {
        const bits = part.split(":");
        if (bits.length < 2) continue;
        const t = Number(bits[0]);
        if (!t) continue;
        out.push({ t: t, h: bits[1] || "", k: bits[2] || "" });
    }
    return out;
}

function encodeChatDups(entries) {
    return entries.map(e => e.t + ":" + e.h + ":" + (e.k || "")).join("|");
}

// Fingerprints only substantial messages. Returns the ring even when the
// message is too short, so callers can persist it unchanged.
function evaluateChatLongDuplicate(dups, text, now, shape) {
    const entries = decodeChatDups(dups)
        .filter(e => now - e.t >= 0 && now - e.t < CHAT_LONG_DUP_WINDOW_MS);
    const normalized = normalizeForDedupe(text);
    let blocked = null;

    if (normalized.length >= CHAT_LONG_DUP_MIN_CHARS) {
        const textHash = hashDedupeKey(normalized);
        const shapeKey = hashDedupeKey(shape.toks.join(","));
        for (const e of entries) {
            if (e.h === textHash || (e.k && e.k === shapeKey)) {
                const age = now - e.t;
                blocked = {
                    retryAfter: Math.ceil((CHAT_LONG_DUP_WINDOW_MS - age) / 1000),
                    message: "You just sent that message. Say something different - repeated messages are blocked to keep chat readable."
                };
                break;
            }
        }
        entries.unshift({ t: now, h: textHash, k: shapeKey });
    }

    return {
        blocked: blocked,
        dups: encodeChatDups(entries.slice(0, CHAT_LONG_DUP_MAX_ENTRIES))
    };
}

function chatMuteBlock(muteUntil, now) {
    const retryAfter = Math.max(1, Math.ceil((muteUntil - now) / 1000));
    return {
        retryAfter: retryAfter,
        message: "You are temporarily blocked from chatting for repeated spam. Please wait " +
            Math.ceil(retryAfter / 60) + " minute(s)."
    };
}

function activeChatMute(bucket, now) {
    if (bucket && typeof bucket.muteUntil === "number" && bucket.muteUntil > now) {
        return chatMuteBlock(bucket.muteUntil, now);
    }
    return null;
}

// Combined repetition + long-duplicate + strike evaluation. Pure: the caller
// persists the returned bucket in the same PUT it already performs for the
// token bucket, so this adds no Firebase operations.
function evaluateChatSpam(bucket, text, now, isArt) {
    // Pixel-art grid data is not chat text: skip the (large) string shaping.
    const shape = isArt ? { toks: [], dom: "", len: 0 } : chatTextShapes(text);
    const repEval = evaluateChatRepetition(bucket.rep, text, now, isArt);
    let blocked = repEval.blocked;
    let dups = bucket.dups;

    if (!isArt) {
        const longEval = evaluateChatLongDuplicate(bucket.dups, text, now, shape);
        dups = longEval.dups;
        if (!blocked) blocked = longEval.blocked;
    }

    let strikes = Array.isArray(bucket.strikes)
        ? bucket.strikes.filter(t => typeof t === "number" && now - t >= 0 && now - t < CHAT_SPAM_STRIKE_WINDOW_MS)
        : [];
    let muteUntil = (typeof bucket.muteUntil === "number" && bucket.muteUntil > now) ? bucket.muteUntil : 0;

    if (blocked) {
        strikes.push(now);
        if (strikes.length >= CHAT_SPAM_STRIKE_LIMIT) {
            muteUntil = now + CHAT_SPAM_MUTE_MS;
            strikes = [];
            // The attempt that trips the limit sees the mute too, so the
            // response explains why every following message is rejected.
            blocked = chatMuteBlock(muteUntil, now);
        }
    }

    return { blocked: blocked, rep: repEval.rep, dups: dups, strikes: strikes, muteUntil: muteUntil };
}

/* ------------------------------------------------------------------ */
/*  LEGACY IN-MEMORY RATE LIMITER (kept for non-social types)          */
/* ------------------------------------------------------------------ */
const rateLimits = new Map();

function checkRateLimit(key, maxTokens, refillMs) {
    const now = Date.now();
    let entry = rateLimits.get(key);
    if (!entry) {
        entry = { tokens: maxTokens, lastRefill: now };
        rateLimits.set(key, entry);
    }

    const elapsed = now - entry.lastRefill;
    const refilled = Math.floor(elapsed / refillMs);
    entry.tokens = Math.min(maxTokens, entry.tokens + refilled);
    entry.lastRefill = entry.lastRefill + (refilled * refillMs);

    if (entry.tokens < 1) {
        const retryAfter = refillMs - ((now - entry.lastRefill) % refillMs);
        return { allowed: false, retryAfter };
    }

    entry.tokens -= 1;
    return { allowed: true };
}

/* Discord report notifications were removed 2026-10-25 by request: reports
   stay in /reports and the moderation console, but no Discord embed is sent.
   The /discord-interaction endpoint (buttons) remains for the old Worker. */

/* ------------------------------------------------------------------ */
/*  DISCORD INTERACTIONS                                               */
/* ------------------------------------------------------------------ */
async function verifyDiscordSignature(request, publicKey) {
    const signature = request.headers.get("X-Signature-Ed25519");
    const timestamp = request.headers.get("X-Signature-Timestamp");
    if (!signature || !timestamp || !publicKey) return false;

    const body = await request.clone().text();
    const message = new TextEncoder().encode(timestamp + body);

    try {
        const key = await crypto.subtle.importKey(
            "raw",
            hexToUint8Array(publicKey),
            { name: "Ed25519" },
            false,
            ["verify"]
        );
        return await crypto.subtle.verify("Ed25519", key, hexToUint8Array(signature), message);
    } catch (e) {
        console.error("[DISCORD] Signature verification failed:", e.message);
        return false;
    }
}

function hexToUint8Array(hex) {
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < hex.length; i += 2) {
        bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
    }
    return bytes;
}

async function handleDiscordInteraction(request, env) {
    const publicKey = env.DISCORD_PUBLIC_KEY;
    if (!publicKey) {
        return new Response(JSON.stringify({ error: "DISCORD_PUBLIC_KEY not configured" }), { status: 500 });
    }

    const isValid = await verifyDiscordSignature(request, publicKey);
    if (!isValid) {
        return new Response(JSON.stringify({ error: "Invalid signature" }), { status: 401 });
    }

    const body = await request.json();

    // Handle PING (Discord verification)
    if (body.type === 1) {
        return new Response(JSON.stringify({ type: 1 }), { status: 200, headers: { "Content-Type": "application/json" } });
    }

    // Handle button clicks
    if (body.type === 3 && body.data?.component_type === 2) {
        const customId = body.data.custom_id;
        const [action, contentType, contentId, reportedUserId] = customId.split(":");
        const accessToken = await getCachedAccessToken(env);

        let message = "";
        let success = false;

        try {
            if (action === "delete") {
                let contentPath = getContentPath(contentType, contentId);
                // A comment id does not identify its parent post/topic, and a
                // DM message id only identifies its thread, so fall back to the
                // path stored on the pending report (getContentPath returns ""
                // for those types).
                if (!contentPath) {
                    const report = await getExistingPendingReport(contentType, contentId, accessToken);
                    if (report && report.contentPath) contentPath = report.contentPath;
                }
                const deleted = await autoDeleteContent(contentType, contentId, contentPath, accessToken);
                if (deleted) {
                    message = "Content deleted successfully.";
                    success = true;
                } else {
                    message = "Failed to delete content. It may have already been removed.";
                }
            } else if (action === "timeout") {
                if (reportedUserId) {
                    const until = Date.now() + (24 * 3600000);
                    await rtdbPushWithAccessToken(`timeouts/${reportedUserId}`, {
                        until,
                        reason: "Discord moderation action",
                        moderatorUid: "discord",
                        moderatorName: "Discord",
                        createdAt: Date.now()
                    }, accessToken);
                    message = `User timed out for 24 hours.`;
                    success = true;
                } else {
                    message = "No user ID available for timeout.";
                }
            } else if (action === "dismiss") {
                message = "Report dismissed.";
                success = true;
            }
        } catch (e) {
            message = `Action failed: ${e.message}`;
            console.error("[DISCORD] Action failed:", e);
        }

        return new Response(JSON.stringify({
            type: 4, // CHANNEL_MESSAGE_WITH_SOURCE
            data: {
                content: success ? `✅ ${message}` : `❌ ${message}`,
                flags: 64 // EPHEMERAL
            }
        }), { status: 200, headers: { "Content-Type": "application/json" } });
    }

    return new Response(JSON.stringify({ error: "Unknown interaction type" }), { status: 400 });
}

function getContentPath(contentType, contentId) {
    if (contentType === "kindlechat") return `kindlechat/messages/${contentId}`;
    if (contentType === "topic") return `topics/${contentId}`;
    if (contentType === "neighbourhood_post") return `neighbourhood_posts/${contentId}`;
    if (contentType === "suggestion") return `suggestions/${contentId}`;
    // Comment ids are only unique inside their parent document, so the parent
    // path has to come from the stored report's contentPath. The same is true
    // for DM messages (only unique inside their thread) and suggestion
    // comments (inside their suggestion). See handleDiscordInteraction.
    if (contentType === "topic_comment") return "";
    if (contentType === "neighbourhood_comment") return "";
    if (contentType === "suggestion_comment") return "";
    if (contentType === "dm_message") return "";
    return "";
}

/* ------------------------------------------------------------------ */
/*  MAIN HANDLER                                                       */
/* ------------------------------------------------------------------ */
export default {
    async fetch(request, env) {
        const origin = request.headers.get("Origin");
        const headers = corsHeaders(origin);
        const url = new URL(request.url);

        // --- DISCORD INTERACTIONS ENDPOINT ---
        if (request.method === "POST" && url.pathname === "/discord-interaction") {
            return handleDiscordInteraction(request, env);
        }

        // --- HEALTH / DIAGNOSTICS ENDPOINT ---
        if (request.method === "GET" && url.pathname === "/health") {
            try {
                const sa = resolveServiceAccount(env);
                const token = await getGoogleAccessToken(env);
                return new Response(JSON.stringify({
                    ok: true,
                    serviceAccountEmail: sa.clientEmail,
                    serviceAccountProjectId: sa.projectId,
                    firebaseProjectId: env.FIREBASE_PROJECT_ID || null,
                    googleTokenPrefix: token ? token.substring(0, 20) + "..." : null,
                    openaiKeySet: !!env.OPENAI_API_KEY
                }), { status: 200, headers });
            } catch (e) {
                return new Response(JSON.stringify({
                    ok: false,
                    error: e.message
                }), { status: 500, headers });
            }
        }

        if (request.method === "OPTIONS") {
            return new Response(null, { status: 204, headers });
        }

        if (request.method !== "POST") {
            return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers });
        }

        try {
            const authHeader = request.headers.get("Authorization");
            const token = authHeader ? authHeader.split(" ")[1] : null;
            if (!token) {
                return new Response(JSON.stringify({ error: "Missing authorization token" }), { status: 401, headers });
            }

            const payload = await verifyFirebaseToken(token, env);
            const uid = payload.sub;
            const email = payload.email || "";
            const username = email.split("@")[0];
            const isAdmin = email === "ukiyo@rekindle.ink";

            const body = await request.json();
            const { type, text } = body;

            if (!type) {
                return new Response(JSON.stringify({ error: "Missing type" }), { status: 400, headers });
            }

            const accessToken = await getCachedAccessToken(env);

            // --- TIMEOUT CHECK ---
            // Reports and DM safety actions (accept/decline/block/unblock) must
            // remain available even to a timed-out user; only content writes
            // are blocked by a timeout.
            const TIMEOUT_EXEMPT_TYPES = ["report", "dm_accept", "dm_decline", "dm_block", "dm_unblock"];
            if (!TIMEOUT_EXEMPT_TYPES.includes(type)) {
                const timeoutCheck = await checkTimeout(uid, env, token, accessToken);
                if (timeoutCheck.timedOut) {
                    return new Response(JSON.stringify({
                        error: `You are timed out. Please wait ${timeoutCheck.remainingMinutes} minute(s) before posting.`
                    }), { status: 403, headers });
                }
            }

            // --- KINDLECHAT ---
            if (type === "kindlechat") {
                const trimmed = String(text).substring(0, 1000);
                const isFlipnote = body.is_flipnote === true;
                const isPixelArt = body.is_pixel_art === true;
                if (isFlipnote && isPixelArt) {
                    return new Response(JSON.stringify({ error: "Invalid art post." }), { status: 400, headers });
                }
                if (!trimmed && !isFlipnote && !isPixelArt) {
                    return new Response(JSON.stringify({ error: "Empty message" }), { status: 400, headers });
                }
                if (containsUrl(trimmed)) {
                    return new Response(JSON.stringify({ error: "Links and URLs are not allowed." }), { status: 400, headers });
                }
                if (containsPromotedTerm(trimmed)) {
                    return new Response(JSON.stringify({ error: "Promotional content is not allowed." }), { status: 400, headers });
                }
                if (containsDih(trimmed)) {
                    return new Response(JSON.stringify({ error: "That word is not allowed." }), { status: 400, headers });
                }

                // Pixel art and flipbooks are rebuilt from validated fields
                // here, before the rate limiter, so a malformed art post costs
                // no token. `body.pixel_art` is deliberately ignored: the PNG
                // is rasterised from the grid at 16x16 or 32x32 (see
                // pixel-art-guard.mjs). This is what blocks the desktop
                // extension that posted 256x256 art on 2026-11-25.
                let artFields = null;
                let pixelArt = null;
                let gridSize = null;
                let gridText = "";
                if (isPixelArt) {
                    const gridCheck = parsePixelGrid(body.grid_data);
                    if (!gridCheck.ok) {
                        return new Response(JSON.stringify({ error: gridCheck.error }), { status: 400, headers });
                    }
                    if (isBlankGrid(gridCheck.grid)) {
                        return new Response(JSON.stringify({ error: "Blank pixel art cannot be posted." }), { status: 400, headers });
                    }
                    gridSize = gridCheck.size;
                    gridText = JSON.stringify(gridCheck.grid);
                    pixelArt = renderPixelGridPng(gridCheck.grid, gridSize);
                    artFields = { is_pixel_art: true, grid_data: gridText, pixel_art: pixelArt };
                } else if (isFlipnote) {
                    const flipCheck = validateFlipnote(body.flipnote_data);
                    if (!flipCheck.ok) {
                        return new Response(JSON.stringify({ error: flipCheck.error }), { status: 400, headers });
                    }
                    artFields = { is_flipnote: true, flipnote_data: flipCheck.data };
                }

                // Rate limit + repetition guard in a single RTDB round-trip.
                // The repetition state rides on the rate-limit bucket, so this
                // replaces the old user_recent duplicate checks (3 ops/message)
                // without adding any Firebase reads or writes.
                // Flipbooks are skipped: their placeholder caption is shared by
                // every flipbook, so comparing captions would false-positive.
                let spamOpts = null;
                if (!isFlipnote) {
                    spamOpts = isPixelArt
                        ? { text: gridText, isArt: true }
                        : { text: trimmed, isArt: false };
                }
                const rl = await consumeRateLimitToken(uid, "kindlechat", accessToken, spamOpts);
                if (!rl.allowed) {
                    return new Response(JSON.stringify({
                        allowed: false,
                        error: rl.message || `Rate limit exceeded. Please wait ${rl.retryAfter} second(s) before posting.`,
                        retryAfter: rl.retryAfter
                    }), { status: 429, headers });
                }

                const skipOpenAIModeration = isFlipnote || isPixelArt;

                // Moderation: text-only messages are checked; pixel art / flipbook bypass OpenAI.
                if (!skipOpenAIModeration && trimmed) {
                    const mod = await moderateContent(trimmed, env.OPENAI_API_KEY);
                    if (mod.flagged) {
                        await logAutomodRejection(env, uid, "kindlechat", trimmed, mod.categories);
                        return new Response(JSON.stringify({ error: moderationErrorMessage(mod) }), { status: 400, headers });
                    }
                }

                const msgData = {
                    uid,
                    timestamp: { ".sv": "timestamp" },
                    text: trimmed
                };
                if (artFields) Object.assign(msgData, artFields);
                // Quoted replies are the only extra a text message may carry.
                if (body.replyTo && typeof body.replyTo === "object") msgData.replyTo = body.replyTo;
                addDetectedLang(msgData, body);

                console.log("[WORKER] kindlechat request — isFlipnote:", isFlipnote, "isPixelArt:", isPixelArt, "pixelArtLength:", pixelArt ? pixelArt.length : 0, "gridSize:", gridSize, "skipOpenAIModeration:", skipOpenAIModeration);

                console.log("[WORKER] kindlechat post — token claims:", { email: payload.email, ageVerified: payload.ageVerified, moderator: payload.moderator, aud: payload.aud });
                const result = await rtdbPushWithAccessToken("kindlechat/messages", msgData, accessToken);

                // Maintain a lightweight art index so the KindleChat gallery can load only art posts.
                if (isFlipnote || isPixelArt) {
                    const thumbnail = isPixelArt ? pixelArt : (artFields && artFields.flipnote_data && artFields.flipnote_data.frames.length > 0 ? artFields.flipnote_data.frames[0] : null);
                    const artIndexEntry = {
                        uid,
                        type: isPixelArt ? "pixel_art" : "flipbook",
                        timestamp: { ".sv": "timestamp" },
                        thumbnail,
                        text: trimmed || ""
                    };
                    await rtdbSetWithAccessToken(`kindlechat/art_index/${result.name}`, artIndexEntry, accessToken).catch(e => console.error("[WORKER] art_index write failed:", e.message));
                }

                // Duplicate/repetition state was already recorded on the
                // rate-limit bucket by consumeRateLimitToken() above.

                return new Response(JSON.stringify({ allowed: true, key: result.name }), { status: 200, headers });
            }

            // --- DIRECT MESSAGE REQUEST ---
            // Pro members start the conversation; every first contact is a
            // moderated request that the recipient must accept. All DM data is
            // written by this worker into the SOCIAL RTDB.
            if (type === "dm_request") {
                const toUid = typeof body.toUid === "string" ? body.toUid.trim() : "";
                const text = typeof body.text === "string" ? body.text : "";

                if (!toUid || toUid === uid) {
                    return new Response(JSON.stringify({
                        error: toUid === uid ? "You can't message yourself." : "Choose a user to message."
                    }), { status: 400, headers });
                }
                if (!/^[A-Za-z0-9]{6,128}$/.test(toUid)) {
                    return new Response(JSON.stringify({ error: "Invalid recipient." }), { status: 400, headers });
                }

                const threadId = dmThreadId(uid, toUid);
                if (!threadId) {
                    return new Response(JSON.stringify({ error: "Invalid recipient." }), { status: 400, headers });
                }

                if (!(await isDmEnabledForOrigin(origin, accessToken))) {
                    return new Response(JSON.stringify({
                        error: "Direct messages are temporarily unavailable.",
                        code: "dm_disabled"
                    }), { status: 403, headers });
                }

                // Only ReKindle+ members may start new conversations. The
                // recipient can be any age-verified user.
                if (payload.pro !== true) {
                    return new Response(JSON.stringify({
                        error: "ReKindle+ is required to start new conversations.",
                        code: "pro_required"
                    }), { status: 403, headers });
                }
                if (payload.ageVerified !== true) {
                    return new Response(JSON.stringify({
                        error: "Age verification is required to send direct messages.",
                        code: "age_required"
                    }), { status: 403, headers });
                }

                if (!isValidDmText(text, DM_MAX_REQUEST)) {
                    return new Response(JSON.stringify({
                        error: `Message requests must be 1-${DM_MAX_REQUEST} characters.`
                    }), { status: 400, headers });
                }
                if (containsUrl(text)) {
                    return new Response(JSON.stringify({ error: "Links and URLs are not allowed." }), { status: 400, headers });
                }
                if (containsPromotedTerm(text)) {
                    return new Response(JSON.stringify({ error: "Promotional content is not allowed." }), { status: 400, headers });
                }
                if (containsDih(text)) {
                    return new Response(JSON.stringify({ error: "That word is not allowed." }), { status: 400, headers });
                }

                const rl = await consumeRateLimitToken(uid, "dm_request", accessToken);
                if (!rl.allowed) {
                    return new Response(JSON.stringify({
                        allowed: false,
                        error: `Too many message requests. Please wait ${rl.retryAfter} second(s).`,
                        retryAfter: rl.retryAfter
                    }), { status: 429, headers });
                }

                // If a thread already exists, the caller is a participant, so
                // it is safe (and more useful) to report an accepted thread even
                // if the recipient has since turned requests off.
                const existing = await getDmThreadWithEtag(threadId, accessToken);
                if (existing.thread) {
                    if (existing.thread.status === "accepted") {
                        return new Response(JSON.stringify({
                            error: "You already have a conversation with this person.",
                            code: "dm_exists",
                            threadId
                        }), { status: 409, headers });
                    }
                    return new Response(JSON.stringify({
                        error: "This person can't receive message requests right now."
                    }), { status: 409, headers });
                }

                const pendingOutgoing = await countPendingOutgoingDmRequests(uid, accessToken);
                if (pendingOutgoing >= DM_MAX_PENDING_OUTGOING) {
                    return new Response(JSON.stringify({
                        error: `You can have at most ${DM_MAX_PENDING_OUTGOING} unanswered message requests. Wait for a reply or cancellation before starting another.`,
                        code: "dm_pending_cap"
                    }), { status: 429, headers });
                }

                if (!(await getDmAllowRequests(toUid, accessToken))) {
                    return new Response(JSON.stringify({
                        error: "This person can't receive message requests right now."
                    }), { status: 403, headers });
                }
                if (await hasDmBlock(uid, toUid, accessToken)) {
                    // Never reveal who blocked whom.
                    return new Response(JSON.stringify({
                        error: "This person can't receive message requests right now."
                    }), { status: 403, headers });
                }

                const mod = await moderateContent(text, env.OPENAI_API_KEY);
                if (mod.flagged) {
                    await logAutomodRejection(env, uid, "dm_request", text, mod.categories, { storeText: false });
                    return new Response(JSON.stringify({ error: moderationErrorMessage(mod) }), { status: 400, headers });
                }

                const thread = {
                    participants: { [uid]: true, [toUid]: true },
                    requestedBy: uid,
                    status: "pending",
                    createdAt: { ".sv": "timestamp" }
                };

                try {
                    await rtdbSetWithAccessToken(`${DM_THREADS_PATH}/${threadId}`, thread, accessToken);
                    const messageResult = await rtdbPushWithAccessToken(`${DM_MESSAGES_PATH}/${threadId}`, addDetectedLang({
                        uid,
                        text,
                        timestamp: { ".sv": "timestamp" }
                    }, body), accessToken);
                    await Promise.all([
                        writeDmIndexRow(uid, threadId, dmIndexRow(toUid, thread, null, uid), accessToken),
                        writeDmIndexRow(toUid, threadId, dmIndexRow(uid, thread, null, uid), accessToken)
                    ]);
                    console.log("[DM] request created:", threadId);
                    return new Response(JSON.stringify({
                        success: true,
                        threadId,
                        messageId: messageResult.name
                    }), { status: 200, headers });
                } catch (e) {
                    // Best-effort rollback so a partial write does not leave an
                    // invisible half-thread behind.
                    await rtdbDeleteWithAccessToken(`${DM_THREADS_PATH}/${threadId}`, accessToken).catch(function () { });
                    await rtdbDeleteWithAccessToken(`${DM_MESSAGES_PATH}/${threadId}`, accessToken).catch(function () { });
                    await rtdbDeleteWithAccessToken(`${DM_USER_THREADS_PATH}/${uid}/${threadId}`, accessToken).catch(function () { });
                    await rtdbDeleteWithAccessToken(`${DM_USER_THREADS_PATH}/${toUid}/${threadId}`, accessToken).catch(function () { });
                    throw e;
                }
            }

            // --- DIRECT MESSAGE REPLY ---
            if (type === "dm_message") {
                const threadId = typeof body.threadId === "string" ? body.threadId : "";
                const text = typeof body.text === "string" ? body.text : "";

                if (!/^dm_[A-Za-z0-9]+_[A-Za-z0-9]+$/.test(threadId)) {
                    return new Response(JSON.stringify({ error: "Invalid conversation." }), { status: 400, headers });
                }
                if (!(await isDmEnabledForOrigin(origin, accessToken))) {
                    return new Response(JSON.stringify({
                        error: "Direct messages are temporarily unavailable.",
                        code: "dm_disabled"
                    }), { status: 403, headers });
                }
                if (!isValidDmText(text, DM_MAX_MESSAGE)) {
                    return new Response(JSON.stringify({
                        error: `Messages must be 1-${DM_MAX_MESSAGE} characters.`
                    }), { status: 400, headers });
                }
                if (containsUrl(text)) {
                    return new Response(JSON.stringify({ error: "Links and URLs are not allowed." }), { status: 400, headers });
                }
                if (containsPromotedTerm(text)) {
                    return new Response(JSON.stringify({ error: "Promotional content is not allowed." }), { status: 400, headers });
                }
                if (containsDih(text)) {
                    return new Response(JSON.stringify({ error: "That word is not allowed." }), { status: 400, headers });
                }

                const { thread } = await getDmThreadWithEtag(threadId, accessToken);
                if (!thread || !thread.participants || thread.participants[uid] !== true) {
                    return new Response(JSON.stringify({ error: "Conversation not found." }), { status: 404, headers });
                }
                if (thread.status !== "accepted") {
                    return new Response(JSON.stringify({
                        error: "This conversation is not open.",
                        code: "dm_not_open"
                    }), { status: 403, headers });
                }

                const rl = await consumeRateLimitToken(uid, "dm", accessToken, { text, isArt: false });
                if (!rl.allowed) {
                    return new Response(JSON.stringify({
                        allowed: false,
                        error: rl.message || `Please wait ${rl.retryAfter} second(s) before sending another message.`,
                        retryAfter: rl.retryAfter
                    }), { status: 429, headers });
                }

                const mod = await moderateContent(text, env.OPENAI_API_KEY);
                if (mod.flagged) {
                    await logAutomodRejection(env, uid, "dm", text, mod.categories, { storeText: false });
                    return new Response(JSON.stringify({ error: moderationErrorMessage(mod) }), { status: 400, headers });
                }

                const result = await rtdbPushWithAccessToken(`${DM_MESSAGES_PATH}/${threadId}`, addDetectedLang({
                    uid,
                    text,
                    timestamp: { ".sv": "timestamp" }
                }, body), accessToken);

                const other = otherDmParticipant(thread, uid);
                if (other) {
                    // The message itself is the source of truth. If an inbox
                    // index write fails, do NOT report failure to the sender
                    // (they would resend and duplicate the message); log it for
                    // a repair instead.
                    await Promise.all([
                        writeDmIndexRow(uid, threadId, dmIndexRow(other, thread, null, uid), accessToken),
                        writeDmIndexRow(other, threadId, dmIndexRow(uid, thread, null, uid), accessToken)
                    ]).catch(function (e) {
                        console.error("[DM] index update failed after message write:", e.message);
                    });
                }

                return new Response(JSON.stringify({ success: true, messageId: result.name }), { status: 200, headers });
            }

            // --- DM ACCEPT / DECLINE / BLOCK / UNBLOCK ---
            // These are deliberately NOT behind the Pro check or the kill
            // switch: a recipient must always be able to accept, decline,
            // block or unblock, including while timed out.
            if (type === "dm_accept" || type === "dm_decline" || type === "dm_block" || type === "dm_unblock") {
                const threadId = typeof body.threadId === "string" ? body.threadId : "";
                if (!/^dm_[A-Za-z0-9]+_[A-Za-z0-9]+$/.test(threadId)) {
                    return new Response(JSON.stringify({ error: "Invalid conversation." }), { status: 400, headers });
                }

                const { thread, etag } = await getDmThreadWithEtag(threadId, accessToken);
                if (!thread || !thread.participants || thread.participants[uid] !== true) {
                    return new Response(JSON.stringify({ error: "Conversation not found." }), { status: 404, headers });
                }

                const other = otherDmParticipant(thread, uid);
                if (!other) {
                    return new Response(JSON.stringify({ error: "Conversation not found." }), { status: 404, headers });
                }

                if (type === "dm_unblock") {
                    if (thread.status !== "blocked") {
                        // Idempotent: a retried unblock is not an error.
                        return new Response(JSON.stringify({
                            success: true,
                            status: thread.status
                        }), { status: 200, headers });
                    }
                    if (thread.blockedBy !== uid) {
                        // Only the blocker can lift their own block. The blocked
                        // party gets the same generic answer as their closed
                        // banner, so this action never reveals who blocked whom.
                        return new Response(JSON.stringify({ error: "This conversation is closed." }), { status: 403, headers });
                    }

                    // Remove the caller's block first: if a later write fails,
                    // the thread status still enforces the block, never the
                    // reverse.
                    await rtdbDeleteWithAccessToken(`${DM_BLOCKS_PATH}/${uid}/${other}`, accessToken);

                    // dm_block's idempotent branch lets the other participant
                    // block back. Their block outlives this unblock, so the
                    // thread stays closed and ownership moves to them.
                    let otherBlocked = false;
                    try {
                        const reverse = await rtdbSocialGet(`${DM_BLOCKS_PATH}/${other}/${uid}`, accessToken);
                        otherBlocked = reverse.data === true;
                    } catch (e) {
                        // Fail closed: an unreadable block list must not
                        // resurrect a conversation someone may have blocked.
                        console.error("[DM] reverse block check failed:", e.message);
                        otherBlocked = true;
                    }

                    const restored = Object.assign({}, thread);
                    restored.unblockedAt = { ".sv": "timestamp" };
                    if (otherBlocked) {
                        restored.status = "blocked";
                        restored.blockedBy = other;
                        restored.blockedAt = { ".sv": "timestamp" };
                    } else {
                        restored.status = dmStatusAfterUnblock(thread);
                        delete restored.blockedBy;
                        delete restored.blockedAt;
                        delete restored.blockedFromStatus;
                    }

                    const unblockPut = await rtdbSocialPut(`${DM_THREADS_PATH}/${threadId}`, restored, etag, accessToken);
                    if (!unblockPut.ok) {
                        return new Response(JSON.stringify({ error: "Conversation changed. Please try again." }), { status: 409, headers });
                    }

                    await writeDmStatusToIndexRows(uid, other, threadId, restored, accessToken);
                    console.log("[DM] unblocked:", threadId, restored.status);

                    return new Response(JSON.stringify({
                        success: true,
                        status: restored.status,
                        blockedBy: restored.blockedBy || null
                    }), { status: 200, headers });
                }

                if (type === "dm_accept") {
                    if (thread.status === "accepted") {
                        return new Response(JSON.stringify({ success: true, status: "accepted" }), { status: 200, headers });
                    }
                    if (thread.status !== "pending") {
                        return new Response(JSON.stringify({ error: "This message request is no longer available." }), { status: 409, headers });
                    }
                    if (thread.requestedBy === uid) {
                        return new Response(JSON.stringify({ error: "Only the recipient can accept this request." }), { status: 403, headers });
                    }
                }

                if (type === "dm_decline") {
                    if (thread.status === "declined") {
                        return new Response(JSON.stringify({ success: true, status: "declined" }), { status: 200, headers });
                    }
                    if (thread.status !== "pending") {
                        return new Response(JSON.stringify({ error: "This message request is no longer available." }), { status: 409, headers });
                    }
                    if (thread.requestedBy === uid) {
                        return new Response(JSON.stringify({ error: "Only the recipient can decline this request." }), { status: 403, headers });
                    }
                }

                if (type === "dm_block" && thread.status === "blocked") {
                    // Idempotent: make sure the block record exists too.
                    await rtdbSetWithAccessToken(`${DM_BLOCKS_PATH}/${uid}/${other}`, true, accessToken).catch(function () { });
                    return new Response(JSON.stringify({ success: true, status: "blocked" }), { status: 200, headers });
                }

                const updated = Object.assign({}, thread);
                if (type === "dm_accept") {
                    updated.status = "accepted";
                    updated.acceptedAt = { ".sv": "timestamp" };
                } else if (type === "dm_decline") {
                    updated.status = "declined";
                    updated.declinedAt = { ".sv": "timestamp" };
                } else {
                    updated.status = "blocked";
                    updated.blockedBy = uid;
                    updated.blockedAt = { ".sv": "timestamp" };
                    // Remember what the block replaced so dm_unblock can put
                    // the conversation back the way it was.
                    updated.blockedFromStatus = thread.status;
                }

                const putResult = await rtdbSocialPut(`${DM_THREADS_PATH}/${threadId}`, updated, etag, accessToken);
                if (!putResult.ok) {
                    return new Response(JSON.stringify({ error: "Conversation changed. Please try again." }), { status: 409, headers });
                }

                if (type === "dm_block") {
                    await rtdbSetWithAccessToken(`${DM_BLOCKS_PATH}/${uid}/${other}`, true, accessToken);
                }

                await writeDmStatusToIndexRows(uid, other, threadId, updated, accessToken);

                return new Response(JSON.stringify({ success: true, status: updated.status }), { status: 200, headers });
            }

            // --- TOPIC ---
            if (type === "topic") {
                const title = (body.title || "").trim();
                const subheading = (body.subheading || "").trim();
                const icon = body.icon;
                const poll = body.poll || null;

                if (!title || title.length > 20) {
                    return new Response(JSON.stringify({ error: "Title must be 1-20 characters." }), { status: 400, headers });
                }
                if (subheading.length > 35) {
                    return new Response(JSON.stringify({ error: "Subheading must be 0-35 characters." }), { status: 400, headers });
                }
                if (!icon || typeof icon !== "string") {
                    return new Response(JSON.stringify({ error: "Icon is required." }), { status: 400, headers });
                }
                if (containsUrl(title) || containsUrl(subheading)) {
                    return new Response(JSON.stringify({ error: "Links and URLs are not allowed." }), { status: 400, headers });
                }
                if (containsPromotedTerm(title) || containsPromotedTerm(subheading)) {
                    return new Response(JSON.stringify({ error: "Promotional content is not allowed." }), { status: 400, headers });
                }

                // Validate poll if provided
                let validatedPoll = null;
                if (poll && typeof poll === "object") {
                    const question = (poll.question || "").trim();
                    const options = Array.isArray(poll.options) ? poll.options.map(o => String(o || "").trim()).filter(o => o.length > 0) : [];
                    if (question.length < 1 || question.length > 100) {
                        return new Response(JSON.stringify({ error: "Poll question must be 1-100 characters." }), { status: 400, headers });
                    }
                    if (options.length < 2 || options.length > 4) {
                        return new Response(JSON.stringify({ error: "Poll must have 2-4 options." }), { status: 400, headers });
                    }
                    const invalidOption = options.find(o => o.length > 50);
                    if (invalidOption) {
                        return new Response(JSON.stringify({ error: "Poll options must be 50 characters or less." }), { status: 400, headers });
                    }
                    validatedPoll = { question, options };
                }
                if (validatedPoll) {
                    if (containsUrl(validatedPoll.question) || validatedPoll.options.some(function(o) { return containsUrl(o); })) {
                        return new Response(JSON.stringify({ error: "Links and URLs are not allowed." }), { status: 400, headers });
                    }
                    if (containsPromotedTerm(validatedPoll.question) || validatedPoll.options.some(function(o) { return containsPromotedTerm(o); })) {
                        return new Response(JSON.stringify({ error: "Promotional content is not allowed." }), { status: 400, headers });
                    }
                }

                // Rate limit: token bucket (no bypass)
                const rl = await consumeRateLimitToken(uid, "topic", accessToken);
                if (!rl.allowed) {
                    return new Response(JSON.stringify({ error: `Rate limit exceeded. You can create ${RATE_LIMIT_CONFIG.topic.capacity} topics every ${Math.round(RATE_LIMIT_CONFIG.topic.refillMs / 3600000)} hours. Please wait ${rl.retryAfter} second(s).`, retryAfter: rl.retryAfter }), { status: 429, headers });
                }

                // Moderation
                let textToModerate = title + " " + subheading;
                if (validatedPoll) {
                    textToModerate += " " + validatedPoll.question + " " + validatedPoll.options.join(" ");
                }
                const mod = await moderateContent(textToModerate, env.OPENAI_API_KEY);
                if (mod.flagged) {
                    await logAutomodRejection(env, uid, "topic", textToModerate, mod.categories);
                    return new Response(JSON.stringify({ error: moderationErrorMessage(mod) }), { status: 400, headers });
                }

                const topicData = {
                    title,
                    subheading,
                    body: "",
                    icon,
                    authorId: uid,
                    timestamp: new Date(),
                    lastActive: new Date(),
                    commentCount: 0
                };
                if (validatedPoll) {
                    topicData.poll = validatedPoll;
                }
                addDetectedLang(topicData, body);
                const id = await firestoreCreate("topics", topicData, accessToken);

                return new Response(JSON.stringify({ success: true, id }), { status: 200, headers });
            }

            // --- TOPIC COMMENT ---
            if (type === "topic_comment") {
                const topicId = body.topicId;
                const rawBody = (body.body || "").trim();

                if (!topicId) {
                    return new Response(JSON.stringify({ error: "Missing topic ID." }), { status: 400, headers });
                }
                if (!rawBody || rawBody.length > 1000) {
                    return new Response(JSON.stringify({ error: "Comment must be 1-1000 characters." }), { status: 400, headers });
                }
                if (containsUrl(rawBody)) {
                    return new Response(JSON.stringify({ error: "Links and URLs are not allowed." }), { status: 400, headers });
                }
                if (containsPromotedTerm(rawBody)) {
                    return new Response(JSON.stringify({ error: "Promotional content is not allowed." }), { status: 400, headers });
                }

                const commentText = rawBody.replace(/(\n\s*){3,}/g, "\n\n").trim();

                // Rate limit: token bucket (no bypass) - matches kindlechat rates
                const rl = await consumeRateLimitToken(uid, "topic_comment", accessToken);
                if (!rl.allowed) {
                    return new Response(JSON.stringify({ error: `Rate limit exceeded. Please wait ${rl.retryAfter} second(s) before commenting.`, retryAfter: rl.retryAfter }), { status: 429, headers });
                }

                // Moderation
                const mod = await moderateContent(commentText, env.OPENAI_API_KEY);
                if (mod.flagged) {
                    await logAutomodRejection(env, uid, "topic_comment", commentText, mod.categories);
                    return new Response(JSON.stringify({ error: moderationErrorMessage(mod) }), { status: 400, headers });
                }

                // Create comment
                const commentId = await firestoreCreate(`topics/${topicId}/comments`, addDetectedLang({
                    body: commentText,
                    authorId: uid,
                    timestamp: new Date()
                }, body), accessToken);

                // Atomically increment commentCount and update lastActive
                try {
                    await firestoreCommitTransform(`topics/${topicId}`, [
                        { fieldPath: "commentCount", increment: { integerValue: "1" } },
                        { fieldPath: "lastActive", setToServerValue: "REQUEST_TIME" }
                    ], accessToken);
                } catch (e) {
                    console.error("Error incrementing topic commentCount:", e);
                }

                // Read back the new count for the client
                let newCount = 1;
                try {
                    const topicResp = await fetch(`https://firestore.googleapis.com/v1/projects/rekindle-socials/databases/(default)/documents/topics/${topicId}`, {
                        headers: { "Authorization": `Bearer ${accessToken}` }
                    });
                    if (topicResp.ok) {
                        const topicDoc = await topicResp.json();
                        const countField = topicDoc.fields?.commentCount;
                        newCount = countField ? (countField.integerValue ? parseInt(countField.integerValue) : countField.doubleValue || 0) : 0;
                    }
                } catch (e) {
                    console.error("Error fetching topic count after increment:", e);
                }

                return new Response(JSON.stringify({ success: true, id: commentId, commentCount: newCount }), { status: 200, headers });
            }

            // --- NEIGHBOURHOOD POST ---
            if (type === "neighbourhood_post") {
                const trimmed = String(text).trim();
                const wordCount = trimmed.split(/\s+/).length;

                if (wordCount < 10) {
                    return new Response(JSON.stringify({ error: "Keep it meaningful! Minimum 10 words." }), { status: 400, headers });
                }
                if (trimmed.length > 280) {
                    return new Response(JSON.stringify({ error: "Message too long (max 280 chars)." }), { status: 400, headers });
                }
                if (containsUrl(trimmed)) {
                    return new Response(JSON.stringify({ error: "Links and URLs are not allowed." }), { status: 400, headers });
                }
                if (containsPromotedTerm(trimmed)) {
                    return new Response(JSON.stringify({ error: "Promotional content is not allowed." }), { status: 400, headers });
                }

                // Rate limit: token bucket (no bypass)
                const rl = await consumeRateLimitToken(uid, "neighbourhood_post", accessToken);
                if (!rl.allowed) {
                    return new Response(JSON.stringify({ error: `Rate limit exceeded. Please wait ${rl.retryAfter} second(s) before posting.`, retryAfter: rl.retryAfter }), { status: 429, headers });
                }

                // Moderation
                const mod = await moderateContent(trimmed, env.OPENAI_API_KEY);
                if (mod.flagged) {
                    await logAutomodRejection(env, uid, "neighbourhood_post", trimmed, mod.categories);
                    return new Response(JSON.stringify({ error: moderationErrorMessage(mod) }), { status: 400, headers });
                }

                const id = await firestoreCreate("neighbourhood_posts", addDetectedLang({
                    uid,
                    text: trimmed,
                    timestamp: new Date()
                }, body), accessToken);

                return new Response(JSON.stringify({ success: true, id }), { status: 200, headers });
            }

            // --- NEIGHBOURHOOD COMMENT ---
            if (type === "neighbourhood_comment") {
                const postId = body.postId;
                const trimmed = String(text).trim();

                if (!postId) {
                    return new Response(JSON.stringify({ error: "Missing post ID." }), { status: 400, headers });
                }
                if (trimmed.length < 2 || trimmed.length > 200) {
                    return new Response(JSON.stringify({ error: "Comment must be 2-200 characters." }), { status: 400, headers });
                }
                if (containsUrl(trimmed)) {
                    return new Response(JSON.stringify({ error: "Links and URLs are not allowed." }), { status: 400, headers });
                }
                if (containsPromotedTerm(trimmed)) {
                    return new Response(JSON.stringify({ error: "Promotional content is not allowed." }), { status: 400, headers });
                }

                // Rate limit: token bucket (no bypass)
                const rl = await consumeRateLimitToken(uid, "neighbourhood_comment", accessToken);
                if (!rl.allowed) {
                    return new Response(JSON.stringify({ error: `Rate limit exceeded. Please wait ${rl.retryAfter} second(s) before commenting.`, retryAfter: rl.retryAfter }), { status: 429, headers });
                }

                // Moderation
                const mod = await moderateContent(trimmed, env.OPENAI_API_KEY);
                if (mod.flagged) {
                    await logAutomodRejection(env, uid, "neighbourhood_comment", trimmed, mod.categories);
                    return new Response(JSON.stringify({ error: moderationErrorMessage(mod) }), { status: 400, headers });
                }

                const id = await firestoreCreate(`neighbourhood_posts/${postId}/comments`, addDetectedLang({
                    uid,
                    text: trimmed,
                    timestamp: new Date()
                }, body), accessToken);

                // Keep the denormalised counter on the post in step. The feed
                // renders it straight from the post document, so showing a
                // count never costs a read of the comments subcollection.
                // Rules allow a commentCount-only update from any age-verified
                // client, so the client can do the same on delete.
                try {
                    await firestoreCommitTransform(`neighbourhood_posts/${postId}`, [
                        { fieldPath: "commentCount", increment: { integerValue: "1" } }
                    ], accessToken);
                } catch (e) {
                    console.error("Error incrementing neighbourhood commentCount:", e);
                }

                return new Response(JSON.stringify({ success: true, id }), { status: 200, headers });
            }

            // --- REPORT ---
            if (type === "report") {
                const { contentType, contentId, contentPath, reportedUserId, reason, comment, contentSnapshot } = body;
                
                if (!contentType || !contentId || !reason) {
                    return new Response(JSON.stringify({ error: "Missing required report fields." }), { status: 400, headers });
                }
                
                const validContentTypes = ["kindlechat", "topic", "topic_comment", "neighbourhood_post", "neighbourhood_comment", "suggestion", "suggestion_comment", "dm_message"];
                if (!validContentTypes.includes(contentType)) {
                    return new Response(JSON.stringify({ error: "Invalid content type." }), { status: 400, headers });
                }
                
                // Content that one report used to remove outright. Since
                // 2026-10-26 a single report only removes it when moderation
                // confirms the content, or when a second person reports it:
                // the board had repeat reports of one user deleting other
                // people's messages, and every message already passed
                // moderation on the way in, so a re-check usually finds
                // nothing. See docs/agent/moderation-reports.md.
                const IMMEDIATE_DELETE_TYPES = ["kindlechat", "topic_comment", "neighbourhood_comment", "suggestion_comment", "dm_message"];
                // Content that requires two reports from different users
                const TWO_REPORT_DELETE_TYPES = ["topic", "neighbourhood_post", "suggestion"];
                const isImmediateType = IMMEDIATE_DELETE_TYPES.includes(contentType);
                
                // Validate lengths
                // A report without a real explanation is not actionable, so it
                // never reaches /reports. Applies to every contentType, and is
                // checked before the rate limiter so bad requests are free.
                const reportCommentProblem = reportCommentError(comment);
                if (reportCommentProblem) {
                    return new Response(JSON.stringify({ error: reportCommentProblem }), { status: 400, headers });
                }
                if (contentSnapshot && contentSnapshot.length > 2000) {
                    return new Response(JSON.stringify({ error: "Content snapshot is too long (max 2000 characters)." }), { status: 400, headers });
                }

                // DM reports: the client only supplies ids. Derive the content
                // path, author and snapshot from the social RTDB after proving
                // the reporter is a participant. This stops a forged report
                // from auto-deleting someone else's message.
                let reportContentPath = "";
                let reportReportedUserId = "";
                let reportContentSnapshot = "";
                let reportContentResolved = true;
                let dmContext = null;
                if (contentType === "dm_message") {
                    const parsed = parseDmMessagePath(contentPath);
                    if (!parsed || parsed.messageId !== contentId) {
                        return new Response(JSON.stringify({ error: "Invalid DM report path." }), { status: 400, headers });
                    }
                    const { thread } = await getDmThreadWithEtag(parsed.threadId, accessToken);
                    if (!thread || !thread.participants || thread.participants[uid] !== true) {
                        return new Response(JSON.stringify({ error: "Conversation not found." }), { status: 404, headers });
                    }
                    const msgRes = await rtdbSocialGet(`${DM_MESSAGES_PATH}/${parsed.threadId}/${parsed.messageId}`, accessToken);
                    const msg = msgRes.data;
                    if (!msg || typeof msg !== "object") {
                        return new Response(JSON.stringify({ error: "This message is no longer available." }), { status: 404, headers });
                    }
                    reportContentPath = `kindlechat/dm_messages/${parsed.threadId}/${parsed.messageId}`;
                    reportReportedUserId = msg.uid || "";
                    reportContentSnapshot = String(msg.text || "").substring(0, 2000);
                    dmContext = await getDmReportContext(parsed.threadId, accessToken);
                } else {
                    // Every non-DM report is verified server-side now: the client
                    // snapshot/path is never trusted for the moderation verdict.
                    const resolved = await resolveReportedContent(contentType, contentPath, contentId, env, accessToken);
                    reportContentPath = resolved.path;
                    reportReportedUserId = resolved.uid;
                    reportContentSnapshot = resolved.text.substring(0, 2000);
                    reportContentResolved = resolved.resolved;
                }
                
                // Rate limit: token bucket (no bypass)
                const rl = await consumeRateLimitToken(uid, "report", accessToken);
                if (!rl.allowed) {
                    return new Response(JSON.stringify({ error: `Rate limit exceeded. You can submit up to ${RATE_LIMIT_CONFIG.report.capacity} reports per hour. Please wait ${rl.retryAfter} second(s).`, retryAfter: rl.retryAfter }), { status: 429, headers });
                }
                
                // Check if another user already reported this content (used for 2-report types)
                const existingReport = await getExistingPendingReport(contentType, contentId, accessToken);
                const isSecondReport = existingReport && existingReport.reporterId !== uid;
                
                // Create report in RTDB (always pending until auto-delete succeeds)
                const reportData = {
                    reporterId: uid,
                    reporterName: username,
                    reportedUserId: reportReportedUserId,
                    reportedUserName: "",
                    contentType,
                    contentId,
                    contentPath: reportContentPath,
                    reason,
                    comment: String(comment || "").trim().substring(0, REPORT_COMMENT_MAX),
                    contentSnapshot: reportContentSnapshot,
                    status: "pending",
                    createdAt: Date.now()
                };
                if (dmContext && dmContext.length) reportData.dmContext = dmContext;
                
                const reportId = await rtdbPushWithAccessToken(REPORTS_PATH, reportData, accessToken);
                reportData.reportId = reportId;
                
                // Decide whether to auto-delete now.
                //
                // Two-report types still need a second, different reporter.
                // Chat/comment/DM types need either a second reporter or a
                // moderation hit on the snapshot: a single report from someone
                // who simply wants the message gone no longer deletes it. A
                // failed moderation call keeps the OLD behaviour (delete), so
                // an OpenAI/network outage cannot leave harassment up.
                let shouldAutoDelete = false;
                let deleteNote = "";
                let heldForReview = false;

                if (TWO_REPORT_DELETE_TYPES.includes(contentType)) {
                    if (isSecondReport) {
                        shouldAutoDelete = true;
                        deleteNote = "Auto-deleted after 2 reports";
                    }
                } else if (isImmediateType) {
                    if (isSecondReport) {
                        shouldAutoDelete = true;
                        deleteNote = "Auto-deleted after 2 reports";
                    } else if (reportContentSnapshot && env.OPENAI_API_KEY) {
                        let moderationChecked = false;
                        let flagged = false;
                        try {
                            const mod = await moderateContent(reportContentSnapshot, env.OPENAI_API_KEY);
                            moderationChecked = !!(mod && typeof mod.flagged === "boolean");
                            flagged = !!(mod && mod.flagged);
                        } catch (modErr) {
                            console.error("[REPORT] Moderation re-check failed:", modErr.message);
                        }
                        if (!moderationChecked || flagged) {
                            // Fail safe: no verdict, or a real violation.
                            shouldAutoDelete = true;
                            deleteNote = flagged
                                ? "Auto-deleted after 1 report (moderation confirmed)"
                                : "Auto-deleted after 1 report (moderation unavailable)";
                        } else {
                            heldForReview = true;
                        }
                    } else if (!reportContentResolved) {
                        // Could not read the content (deleted, or the lookup
                        // failed): never let one reporter delete on that basis.
                        heldForReview = true;
                    } else {
                        shouldAutoDelete = true;
                        deleteNote = "Auto-deleted after 1 report (moderation unavailable)";
                    }
                }

                if (heldForReview) {
                    // Keep the report pending so the owner can still see it (and
                    // act), but do not remove the content.
                    console.log(`[REPORT] Moderation cleared ${contentType}/${contentId}; holding report ${reportId} for review.`);
                    try {
                        await rtdbUpdateReport(reportId, {
                            resolutionNote: "Held for review (moderation found nothing)"
                        }, accessToken);
                    } catch (e) {
                        console.error("[REPORT] Failed to annotate held report:", e.message);
                    }
                }

                if (shouldAutoDelete) {
                    console.log(`[REPORT] ${isSecondReport ? 'Second' : 'First'} report on ${contentType}/${contentId}. Auto-deleting...`);
                    const deleted = await autoDeleteContent(contentType, contentId, reportContentPath, accessToken);
                    
                    if (deleted) {
                        // Mark reports as resolved only when deletion succeeds
                        try {
                            if (existingReport) {
                                await rtdbUpdateReport(existingReport.reportId, {
                                    status: "resolved",
                                    resolvedAt: Date.now(),
                                    resolvedBy: "system",
                                    resolutionNote: deleteNote
                                }, accessToken);
                            }
                            await rtdbUpdateReport(reportId, {
                                status: "resolved",
                                resolvedAt: Date.now(),
                                resolvedBy: "system",
                                resolutionNote: deleteNote
                            }, accessToken);
                            reportData.status = "resolved";
                            reportData.resolutionNote = deleteNote;
                        } catch (e) {
                            console.error("[REPORT] Failed to update reports after auto-delete:", e.message);
                        }
                    } else {
                        // Deletion failed — keep reports pending so moderators can act
                        reportData.resolutionNote = "Auto-delete failed";
                    }
                }

                // No Discord embed is sent: reports are visible in /reports and
                // the moderation console (notifications removed 2026-10-25).
                return new Response(JSON.stringify({ success: true, id: reportId }), { status: 200, headers });
            }

            return new Response(JSON.stringify({ error: "Unknown content type" }), { status: 400, headers });

        } catch (err) {
            console.error("Moderate Worker Error:", err.message, err.stack);
            if (err && err.code === "moderation_region_blocked") {
                return new Response(JSON.stringify({
                    error: "Posting is unavailable because automatic content moderation is not available in your region. This is a service limitation, not your account or device. Please try again later.",
                    code: "moderation_region_blocked"
                }), { status: 503, headers });
            }
            if (err && err.code === "moderation_unavailable") {
                return new Response(JSON.stringify({
                    error: "Posting is temporarily unavailable because automatic content moderation is offline. Please try again in a few minutes.",
                    code: "moderation_unavailable"
                }), { status: 503, headers });
            }
            return new Response(JSON.stringify({ error: "Something went wrong on our side. Please try again.", code: "internal" }), { status: 500, headers });
        }
    }
};

// Exported for scripts/test-chat-spam.js, scripts/test-dm.js,
// scripts/test-reports.js and scripts/test-worker-cors.js (unit tests).
// Wrangler only uses the default export, so these are inert in production.
export {
    corsHeaders,
    containsUrl,
    chatTextShapes,
    chatTokenOverlap,
    evaluateChatRepetition,
    evaluateChatLongDuplicate,
    evaluateChatSpam,
    activeChatMute,
    dmThreadId,
    parseDmMessagePath,
    dmFlagKeyForOrigin,
    isValidDmText,
    dmStatusAfterUnblock,
    reportCommentError,
    hasProperWord
};
