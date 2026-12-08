import admin from "firebase-admin";
import jwt from "jsonwebtoken";
import { getAuth, getFirestore } from "../lib/firebase-admin.js";

const ALLOWED_ACTIONS = new Set([
  "SIGN_UP",
  "LOGIN",
  "OTP_VERIFIED",
  "SESSION_START",
  "CALL_START",
]);

/**
 * Extracts the real client IP address safely on Vercel.
 * Priority: x-forwarded-for (left-most client IP) -> x-real-ip -> req.socket.remoteAddress
 */
function extractClientIp(req) {
  const xff = req.headers?.["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim().length > 0) {
    const firstIp = xff.split(",")[0].trim();
    if (firstIp) return firstIp.replace(/^::ffff:/, "");
  } else if (Array.isArray(xff) && xff.length > 0) {
    const firstIp = String(xff[0]).split(",")[0].trim();
    if (firstIp) return firstIp.replace(/^::ffff:/, "");
  }

  const realIp = req.headers?.["x-real-ip"];
  if (typeof realIp === "string" && realIp.trim().length > 0) {
    return realIp.trim().replace(/^::ffff:/, "");
  }

  const socketIp = req.socket?.remoteAddress || req.connection?.remoteAddress || "";
  return String(socketIp).replace(/^::ffff:/, "") || "unknown";
}

function sanitizeDeviceInfo(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const cleanStr = (val, maxLen = 100) =>
    typeof val === "string" ? val.trim().slice(0, maxLen) : null;

  return {
    manufacturer: cleanStr(raw.manufacturer, 64),
    model: cleanStr(raw.model, 64),
    osVersion: cleanStr(raw.osVersion, 48),
    appVersion: cleanStr(raw.appVersion, 48),
    installationId: cleanStr(raw.installationId, 96),
  };
}

/**
 * POST /api/log-session
 *
 * Captures user IP address, non-sensitive device metadata, and server timestamps
 * into `user_security_logs` and updates `lastIp` / `lastActiveAt` on `users`.
 */
export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ success: false, error: "Method not allowed." });
  }

  try {
    const {
      uid: bodyUid,
      userCode: bodyUserCode,
      action,
      deviceInfo,
      firebaseIdToken,
    } = req.body || {};

    const cleanAction = typeof action === "string" ? action.trim().toUpperCase() : "";
    if (!ALLOWED_ACTIONS.has(cleanAction)) {
      return res.status(400).json({
        success: false,
        error: "Valid action is required (SIGN_UP, LOGIN, OTP_VERIFIED, SESSION_START, CALL_START).",
      });
    }

    // Verify identity via AAILA Bearer JWT or Firebase ID Token when present
    let verifiedUid = null;
    let verifiedFamilyId = null;

    const authHeader = req.headers?.authorization;
    if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
      const token = authHeader.slice(7).trim();
      const secret = process.env.JWT_SECRET;
      if (secret) {
        try {
          const decoded = jwt.verify(token, secret);
          verifiedUid = decoded?.uid || null;
          verifiedFamilyId = decoded?.familyId || null;
        } catch {
          // Fall through to check firebaseIdToken if provided
        }
      }
      if (!verifiedUid) {
        try {
          const fbDecoded = await getAuth().verifyIdToken(token);
          verifiedUid = fbDecoded?.uid || null;
        } catch {
          // Invalid token
        }
      }
    }

    if (!verifiedUid && typeof firebaseIdToken === "string" && firebaseIdToken.trim().length > 0) {
      try {
        const fbDecoded = await getAuth().verifyIdToken(firebaseIdToken.trim());
        verifiedUid = fbDecoded?.uid || null;
      } catch {
        return res.status(401).json({ success: false, error: "Invalid Firebase ID token." });
      }
    }

    const effectiveUid = verifiedUid || (typeof bodyUid === "string" ? bodyUid.trim() : "");
    const effectiveUserCode = typeof bodyUserCode === "string" ? bodyUserCode.trim().toUpperCase() : "";

    if (!effectiveUid && cleanAction !== "OTP_VERIFIED") {
      return res.status(401).json({
        success: false,
        error: "Authenticated uid or valid token is required.",
      });
    }

    const firestore = getFirestore();
    const clientIp = extractClientIp(req);
    const nowIso = new Date().toISOString();
    const cleanDevice = sanitizeDeviceInfo(deviceInfo);

    const logEntry = {
      uid: effectiveUid || "anonymous_otp",
      userCode: effectiveUserCode || null,
      familyId: verifiedFamilyId || null,
      action: cleanAction,
      ipAddress: clientIp,
      userAgent: typeof req.headers?.["user-agent"] === "string"
        ? req.headers["user-agent"].slice(0, 200)
        : null,
      deviceInfo: cleanDevice,
      timestamp: nowIso,
      serverTimestamp: admin.firestore.FieldValue.serverTimestamp(),
    };

    const logRef = await firestore.collection("user_security_logs").add(logEntry);

    // Update lastIp and lastActiveAt on the user's document in `users`
    if (effectiveUserCode && effectiveUserCode.startsWith("USR-")) {
      await firestore
        .collection("users")
        .doc(effectiveUserCode)
        .set(
          {
            lastIp: clientIp,
            lastActiveAt: nowIso,
          },
          { merge: true }
        )
        .catch(() => {});
    } else if (effectiveUid) {
      const userSnap = await firestore
        .collection("users")
        .where("uid", "==", effectiveUid)
        .limit(1)
        .get()
        .catch(() => null);
      if (userSnap && !userSnap.empty) {
        await userSnap.docs[0].ref
          .set(
            {
              lastIp: clientIp,
              lastActiveAt: nowIso,
            },
            { merge: true }
          )
          .catch(() => {});
      }
    }

    return res.status(201).json({
      success: true,
      logId: logRef.id,
      timestamp: nowIso,
    });
  } catch (err) {
    console.error("Error writing security audit log:", err);
    return res.status(500).json({
      success: false,
      error: "Failed to record security log.",
    });
  }
}
