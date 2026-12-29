/**
 * Super admin API for Cricksy.
 *
 * Endpoints (all require a Firebase ID token for a user listed in
 * Firestore `adminUsers/{uid}` with role `super_admin`):
 *   GET  /api/admin/notifications/audience?platform=all|ios|android
 *   POST /api/admin/notifications/send
 *   GET  /api/admin/adoption/summary?days=30
 *
 * Uses a Firebase service account configured via:
 *   FIREBASE_SERVICE_ACCOUNT_JSON  (JSON string — recommended on Render)
 *   FIREBASE_SERVICE_ACCOUNT_PATH  (local JSON file path)
 *   GOOGLE_APPLICATION_CREDENTIALS (standard Google ADC path)
 */

const fs = require("fs");
const path = require("path");
const express = require("express");

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const EXPO_MAX_BATCH = 100;
const ANDROID_CHANNEL_ID = "daily-engagement";

let cachedAdmin = null;
let initError = null;

function getAdmin() {
  if (cachedAdmin) {
    return cachedAdmin;
  }
  if (initError) {
    throw initError;
  }

  try {
    const admin = require("firebase-admin");

    if (!admin.apps.length) {
      const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
      const explicitPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
      const adcPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;

      if (rawJson) {
        const serviceAccount = JSON.parse(rawJson);
        admin.initializeApp({
          credential: admin.credential.cert(serviceAccount),
          projectId: process.env.FIREBASE_PROJECT_ID || serviceAccount.project_id
        });
      } else if (explicitPath) {
        const serviceAccount = JSON.parse(fs.readFileSync(path.resolve(explicitPath), "utf8"));
        admin.initializeApp({
          credential: admin.credential.cert(serviceAccount),
          projectId: process.env.FIREBASE_PROJECT_ID || serviceAccount.project_id
        });
      } else if (adcPath) {
        admin.initializeApp({
          credential: admin.credential.applicationDefault(),
          projectId: process.env.FIREBASE_PROJECT_ID
        });
      } else {
        throw new Error(
          "Firebase admin credentials are not configured. Set FIREBASE_SERVICE_ACCOUNT_JSON or FIREBASE_SERVICE_ACCOUNT_PATH."
        );
      }
    }

    cachedAdmin = admin;
    return admin;
  } catch (error) {
    initError = new Error(`Admin API unavailable: ${error.message}`);
    throw initError;
  }
}

function isExpoPushToken(token) {
  return typeof token === "string" && /^(Expo(nent)?PushToken)\[.+\]$/.test(token);
}

function chunkItems(items, size) {
  const groups = [];
  for (let index = 0; index < items.length; index += size) {
    groups.push(items.slice(index, index + size));
  }
  return groups;
}

function normalizePlatform(value) {
  const platform = String(value || "all").toLowerCase();
  return platform === "ios" || platform === "android" ? platform : "all";
}

function isValidAdminLink(raw) {
  if (!raw) {
    return true;
  }
  try {
    const parsed = new URL(raw);
    return ["https:", "http:", "flickcricket:"].includes(parsed.protocol);
  } catch {
    return false;
  }
}

async function loadOptedInTokens(db, platform) {
  const snapshot = await db.collection("pushTokens").where("enabled", "==", true).get();
  const seen = new Set();
  const recipients = [];

  snapshot.docs.forEach((docSnap) => {
    const data = docSnap.data() || {};
    const token = String(data.token || "");
    const tokenPlatform = String(data.platform || "");
    if (!data.enabled || !isExpoPushToken(token)) {
      return;
    }
    if (platform !== "all" && tokenPlatform !== platform) {
      return;
    }
    if (seen.has(token)) {
      return;
    }
    seen.add(token);
    recipients.push({
      id: docSnap.id,
      token,
      uid: String(data.uid || ""),
      platform: tokenPlatform
    });
  });

  return recipients;
}

async function sendExpoMessages(messages) {
  const tickets = [];
  const invalidTokens = [];
  const errors = [];

  for (const group of chunkItems(messages, EXPO_MAX_BATCH)) {
    const headers = {
      Accept: "application/json",
      "Accept-Encoding": "gzip, deflate",
      "Content-Type": "application/json"
    };
    const accessToken = process.env.EXPO_ACCESS_TOKEN;
    if (accessToken) {
      headers.Authorization = `Bearer ${accessToken}`;
    }

    let response;
    try {
      response = await fetch(EXPO_PUSH_URL, {
        method: "POST",
        headers,
        body: JSON.stringify(group)
      });
    } catch (error) {
      errors.push(`Expo push network error: ${String(error?.message || error)}`);
      group.forEach((message) => tickets.push({ status: "error", message: String(error?.message || error), to: message.to }));
      continue;
    }

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = payload?.errors ? JSON.stringify(payload.errors) : response.statusText;
      errors.push(`Expo push HTTP ${response.status}: ${detail}`);
      group.forEach((message) => tickets.push({ status: "error", message: `HTTP ${response.status}`, to: message.to }));
      continue;
    }

    const groupTickets = Array.isArray(payload.data) ? payload.data : [];
    group.forEach((message, index) => {
      const ticket = groupTickets[index] ?? { status: "error", message: "Missing ticket" };
      tickets.push({ ...ticket, to: message.to });
      if (ticket.status === "error") {
        const code = ticket.details?.error;
        if (code === "DeviceNotRegistered" || code === "InvalidCredentials") {
          invalidTokens.push(message.to);
        }
      }
    });
  }

  return { tickets, invalidTokens, errors };
}

async function disableInvalidTokens(db, tokens) {
  if (!tokens.length) {
    return;
  }
  const uniqueTokens = [...new Set(tokens)];
  for (const group of chunkItems(uniqueTokens, 400)) {
    const batch = db.batch();
    group.forEach((token) => {
      const ref = db.collection("pushTokens").doc(String(token).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 700));
      batch.set(
        ref,
        {
          enabled: false,
          updatedAt: Date.now(),
          lastError: "DeviceNotRegistered"
        },
        { merge: true }
      );
    });
    await batch.commit();
  }
}

function wrapAsync(handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch((error) => {
      const status = Number(error?.status) || 500;
      if (status >= 500) {
        console.error("[admin-api]", error);
      }
      res.status(status).json({ error: error?.message || "Admin API error" });
    });
  };
}

function createAdminRouter() {
  const router = express.Router();

  router.use(
    wrapAsync(async (req, _res, next) => {
      const admin = getAdmin();
      const authHeader = req.headers.authorization || "";
      const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
      if (!token) {
        const error = new Error("Missing bearer token");
        error.status = 401;
        throw error;
      }

      let decoded;
      try {
        decoded = await admin.auth().verifyIdToken(token);
      } catch {
        const error = new Error("Invalid or expired session");
        error.status = 401;
        throw error;
      }

      const db = admin.firestore();
      const adminDoc = await db.collection("adminUsers").doc(decoded.uid).get();
      const role = adminDoc.exists ? adminDoc.data()?.role : null;
      if (!adminDoc.exists || role !== "super_admin") {
        const error = new Error("Super admin access required");
        error.status = 403;
        throw error;
      }

      req.adminUser = {
        uid: decoded.uid,
        email: decoded.email || null
      };
      req.firebaseAdmin = admin;
      req.db = db;
      next();
    })
  );

  router.get(
    "/notifications/audience",
    wrapAsync(async (req, res) => {
      const platform = normalizePlatform(req.query.platform);
      const recipients = await loadOptedInTokens(req.db, platform);
      const userIds = new Set(recipients.map((entry) => entry.uid).filter(Boolean));
      res.json({
        platform,
        eligible_devices: recipients.length,
        eligible_users: userIds.size
      });
    })
  );

  router.post(
    "/notifications/send",
    wrapAsync(async (req, res) => {
      const title = String(req.body?.title || "").trim();
      const body = String(req.body?.body || "").trim();
      const deepLink = req.body?.deepLink ? String(req.body.deepLink).trim() : null;
      const platform = normalizePlatform(req.body?.targetPlatform);

      if (title.length < 1 || title.length > 100) {
        const error = new Error("Title must be between 1 and 100 characters.");
        error.status = 400;
        throw error;
      }
      if (body.length < 1 || body.length > 500) {
        const error = new Error("Message must be between 1 and 500 characters.");
        error.status = 400;
        throw error;
      }
      if (deepLink && !isValidAdminLink(deepLink)) {
        const error = new Error("Deep link must be a valid https://, http://, or flickcricket:// link.");
        error.status = 400;
        throw error;
      }

      const now = Date.now();
      const campaignRef = req.db.collection("adminNotificationCampaigns").doc();
      await campaignRef.set({
        title,
        body,
        deepLink,
        targetPlatform: platform,
        status: "sending",
        targetedCount: 0,
        deliveredCount: 0,
        failedCount: 0,
        createdBy: req.adminUser.uid,
        createdAt: now,
        updatedAt: now,
        sentAt: null,
        errorMessage: null
      });

      const recipients = await loadOptedInTokens(req.db, platform);
      if (recipients.length === 0) {
        await campaignRef.set(
          {
            status: "sent",
            targetedCount: 0,
            deliveredCount: 0,
            failedCount: 0,
            sentAt: Date.now(),
            updatedAt: Date.now(),
            errorMessage: "No opted-in devices matched this campaign."
          },
          { merge: true }
        );
        return res.json({
          success: true,
          campaignId: campaignRef.id,
          targeted: 0,
          delivered: 0,
          failed: 0,
          invalidTokensRemoved: 0,
          message: "No opted-in devices matched this campaign."
        });
      }

      const messages = recipients.map((recipient) => ({
        to: recipient.token,
        sound: "default",
        title,
        body,
        priority: "high",
        channelId: ANDROID_CHANNEL_ID,
        data: {
          type: "admin_campaign",
          campaignId: campaignRef.id,
          ...(deepLink ? { deepLink } : {})
        }
      }));

      const { tickets, invalidTokens, errors } = await sendExpoMessages(messages);
      const delivered = tickets.filter((ticket) => ticket.status === "ok").length;
      const failed = tickets.length - delivered;
      await disableInvalidTokens(req.db, invalidTokens);

      const status = delivered > 0 ? "sent" : "failed";
      const errorMessage = errors.length ? errors.slice(0, 3).join(" | ").slice(0, 500) : null;
      await campaignRef.set(
        {
          status,
          targetedCount: recipients.length,
          deliveredCount: delivered,
          failedCount: failed,
          sentAt: Date.now(),
          updatedAt: Date.now(),
          errorMessage
        },
        { merge: true }
      );

      try {
        await req.db.collection("adoptionEvents").add({
          uid: req.adminUser.uid,
          eventName: "notification_campaign_sent",
          feature: "push_notifications",
          properties: {
            campaignId: campaignRef.id,
            targetPlatform: platform,
            targeted: recipients.length,
            delivered,
            failed,
            status
          },
          platform: "server",
          appVersion: "server",
          createdAt: Date.now()
        });
      } catch (analyticsError) {
        console.warn("[admin-api] Failed to record adoption event:", analyticsError?.message || analyticsError);
      }

      res.json({
        success: status === "sent",
        campaignId: campaignRef.id,
        targeted: recipients.length,
        delivered,
        failed,
        invalidTokensRemoved: new Set(invalidTokens).size,
        error: errorMessage || undefined
      });
    })
  );

  router.get(
    "/adoption/summary",
    wrapAsync(async (req, res) => {
      const days = Math.max(1, Math.min(365, Number(req.query.days) || 30));
      const since = Date.now() - days * 24 * 60 * 60 * 1000;
      const db = req.db;

      const [profilesSnap, promoAdsSnap, campaignsSnap, eventsSnap, tokensSnap] = await Promise.all([
        db.collection("profiles").get(),
        db.collection("promoAds").get(),
        db.collection("adminNotificationCampaigns").get(),
        db.collection("adoptionEvents").where("createdAt", ">=", since).limit(10000).get(),
        db.collection("pushTokens").where("enabled", "==", true).get()
      ]);

      const profileDocs = profilesSnap.docs;
      const totalUsers = profileDocs.length;
      const newUsers = profileDocs.filter((docSnap) => {
        const data = docSnap.data() || {};
        const updated = typeof data.updatedAt?.toMillis === "function" ? data.updatedAt.toMillis() : Number(data.updatedAt || 0);
        const created = typeof data.createdAt?.toMillis === "function" ? data.createdAt.toMillis() : Number(data.createdAt || 0);
        return Math.max(updated, created) >= since;
      }).length;

      const enabledTokens = tokensSnap.docs
        .map((docSnap) => docSnap.data() || {})
        .filter((data) => data.enabled && isExpoPushToken(String(data.token || "")));
      const optedInUids = new Set(enabledTokens.map((data) => String(data.uid || "")).filter(Boolean));

      const promoAds = promoAdsSnap.docs.map((docSnap) => docSnap.data() || {});
      const now = Date.now();
      const activePromoAds = promoAds.filter((ad) => {
        if (!ad.active) return false;
        if (ad.startAt && Number(ad.startAt) > now) return false;
        if (ad.endAt && Number(ad.endAt) <= now) return false;
        return true;
      }).length;

      let campaignsSent = 0;
      let notificationsTargeted = 0;
      let notificationsAccepted = 0;
      let notificationsFailed = 0;
      campaignsSnap.docs.forEach((docSnap) => {
        const data = docSnap.data() || {};
        const sentAt = Number(data.sentAt || 0);
        if (data.status === "sent" && sentAt >= since) {
          campaignsSent += 1;
          notificationsTargeted += Number(data.targetedCount || 0);
          notificationsAccepted += Number(data.deliveredCount || 0);
          notificationsFailed += Number(data.failedCount || 0);
        }
      });

      let promoImpressions = 0;
      let promoClicks = 0;
      let notificationOpens = 0;
      const featureCounts = {};
      const dailyMap = new Map();

      eventsSnap.docs.forEach((docSnap) => {
        const data = docSnap.data() || {};
        const eventName = String(data.eventName || "");
        const feature = String(data.feature || "general");
        featureCounts[feature] = (featureCounts[feature] || 0) + 1;
        if (eventName === "promo_ad_impression") promoImpressions += 1;
        if (eventName === "promo_ad_click") promoClicks += 1;
        if (eventName === "notification_opened") notificationOpens += 1;

        const createdAt = Number(data.createdAt || 0);
        const day = new Date(createdAt).toISOString().slice(0, 10);
        if (!dailyMap.has(day)) {
          dailyMap.set(day, { day, impressions: 0, clicks: 0, opens: 0, total_events: 0 });
        }
        const point = dailyMap.get(day);
        point.total_events += 1;
        if (eventName === "promo_ad_impression") point.impressions += 1;
        if (eventName === "promo_ad_click") point.clicks += 1;
        if (eventName === "notification_opened") point.opens += 1;
      });

      const featureEntries = Object.entries(featureCounts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 12);
      const featureAdoption = Object.fromEntries(featureEntries);
      const daily = [...dailyMap.values()].sort((a, b) => a.day.localeCompare(b.day));

      res.json({
        range_days: days,
        generated_at: new Date().toISOString(),
        total_users: totalUsers,
        new_users: newUsers,
        push_enabled_users: optedInUids.size,
        notification_opted_in_users: optedInUids.size,
        promo_ads_total: promoAds.length,
        promo_ads_active: activePromoAds,
        campaigns_sent: campaignsSent,
        notifications_targeted: notificationsTargeted,
        notifications_accepted: notificationsAccepted,
        notifications_failed: notificationsFailed,
        notification_opens: notificationOpens,
        promo_ad_impressions: promoImpressions,
        promo_ad_clicks: promoClicks,
        feature_adoption: featureAdoption,
        daily
      });
    })
  );

  return router;
}

module.exports = { createAdminRouter };
