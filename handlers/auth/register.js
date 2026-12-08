import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { getAuth, getFirestore } from "../../lib/firebase-admin.js";
import admin from "firebase-admin";
import { signToken } from "../../lib/auth-middleware.js";
import { isValidEmail, normalizeEmail, verifyOtpProofToken } from "../../lib/email-otp.js";
import {
  validateFamilyId,
  validatePassword,
  validateName,
  collectErrors,
} from "../../lib/validators.js";

const ID_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function generateCode(prefix, length = 6) {
  const bytes = crypto.randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
  }
  return `${prefix}-${out}`;
}

function generateNamedFamilyId(familyName) {
  const core = (familyName || "")
    .replace(/\b(the|family|parivar|home|space)\b/gi, " ")
    .replace(/[^A-Za-z0-9]/g, "")
    .toUpperCase()
    .slice(0, 10);
  const prefix = core.length >= 2 ? core : "FAM";
  const digits = String(crypto.randomInt(1000, 10000));
  return `${prefix}-${digits}`;
}

async function resolveFamilyByIdOrJoinId(firestore, rawId) {
  const directRef = firestore.collection("families").doc(rawId);
  const directDoc = await directRef.get();
  if (directDoc.exists) return directDoc;

  const byJoinSnap = await firestore
    .collection("families")
    .where("joinId", "==", rawId)
    .limit(1)
    .get();
  return byJoinSnap.empty ? null : byJoinSnap.docs[0];
}

/**
 * POST /api/auth/register
 *
 * Simple 3-field registration: { familyName, adminName, password }
 * (Also accepts optional legacy `familyId` if provided.)
 *
 * Automatically generates:
 * - Unique personal User ID (USR-XXXXXX)
 * - Unique Family Join ID (FAM-XXXXXX)
 * Uses a Firestore transaction to verify uniqueness before saving.
 */
export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ success: false, error: "Method not allowed." });
  }

  try {
    const {
      familyName,
      adminName,
      familyId,
      familyJoinId,
      accountRole = "ADMIN",
      password,
      email,
      otpToken,
      requireAdminApproval = true,
      privateDirectoryOnly = true,
      memberUnit = 5,
      termsAccepted = true,
    } = req.body || {};

    const cleanTermsAccepted = Boolean(termsAccepted);

    const cleanRole = String(accountRole || "ADMIN").trim().toUpperCase() === "MEMBER" ? "MEMBER" : "ADMIN";
    const rawTargetFamilyId = (familyJoinId || familyId || "").trim().toUpperCase();

    if (cleanRole === "MEMBER") {
      const memberErrors = collectErrors([
        validateFamilyId(rawTargetFamilyId),
        validateName(adminName, "Your name"),
        validatePassword(password),
      ]);
      if (memberErrors) {
        return res.status(400).json({ success: false, errors: memberErrors });
      }
    } else {
      const validationList = [
        validateName(familyName, "Family name"),
        validateName(adminName, "Your name"),
        validatePassword(password),
      ];
      if (familyId && typeof familyId === "string" && familyId.trim().isNotEmpty !== false) {
        validationList.push(validateFamilyId(familyId));
      }
      const errors = collectErrors(validationList);
      if (errors) {
        return res.status(400).json({ success: false, errors });
      }
    }

    const parsedMemberUnit = Math.min(Math.max(parseInt(memberUnit, 10) || 5, 1), 1000);
    const cleanEmail = normalizeEmail(email || "");
    const cleanFamilyName = (familyName || "").trim();
    const cleanAdminName = adminName.trim();
    const auth = getAuth();
    const firestore = getFirestore();

    if (cleanEmail && !isValidEmail(cleanEmail)) {
      return res.status(400).json({
        success: false,
        error: "Please enter a valid email address.",
      });
    }

    let emailVerified = false;
    if (otpToken && typeof otpToken === "string") {
      const verified = verifyOtpProofToken(otpToken, cleanEmail, "register");
      if (!verified) {
        return res.status(401).json({
          success: false,
          error: "Email OTP verification expired or invalid. Please verify your email again.",
        });
      }
      emailVerified = true;
    }

    if (cleanEmail) {
      const dupSnap = await firestore
        .collection("users")
        .where("email", "==", cleanEmail)
        .limit(1)
        .get();
      if (!dupSnap.empty) {
        return res.status(409).json({
          success: false,
          error: `An account already exists with ${cleanEmail}.`,
        });
      }
    }

    // Hash password securely with bcryptjs (used for both MEMBER and ADMIN registration)
    const passwordHash = await bcrypt.hash(password, 10);

    // Handle MEMBER registration: join an existing family (strictly 1 Admin per family)
    if (cleanRole === "MEMBER") {
      const targetFamDoc = await resolveFamilyByIdOrJoinId(firestore, rawTargetFamilyId);
      if (!targetFamDoc || !targetFamDoc.exists) {
        return res.status(404).json({
          success: false,
          error: `Family ID or Join ID "${rawTargetFamilyId}" does not exist.`,
        });
      }
      const targetFamRef = targetFamDoc.ref;
      const resolvedTargetFamilyId = targetFamDoc.id;
      const targetFamData = targetFamDoc.data();
      const famUnit = Number(targetFamData.memberUnit || 0);
      if (famUnit > 0) {
        const approvedSnap = await targetFamRef
          .collection("members")
          .where("status", "==", "APPROVED")
          .get();
        if (approvedSnap.size >= famUnit) {
          return res.status(403).json({
            success: false,
            error: `Family member unit limit (${famUnit}) is full. Ask the Family Admin to increase the unit.`,
          });
        }
      }

      let memberUserCode = generateCode("USR", 6);
      for (let attempt = 0; attempt < 5; attempt++) {
        const uDoc = await firestore.collection("users").doc(memberUserCode).get();
        if (!uDoc.exists) break;
        memberUserCode = generateCode("USR", 6);
      }

      const syntheticMemberEmail = `member.${memberUserCode.toLowerCase()}@aaila.family`;
      const memberAuthRecord = await auth.createUser({
        email: syntheticMemberEmail,
        password,
        displayName: cleanAdminName,
      });
      const mUid = memberAuthRecord.uid;
      const nowIso = new Date().toISOString();
      const needsApproval = targetFamData.requireAdminApproval ?? true;
      const memberStatus = needsApproval ? "PENDING" : "APPROVED";

      const batch = firestore.batch();
      batch.set(firestore.collection("users").doc(memberUserCode), {
        uid: mUid,
        userCode: memberUserCode,
        name: cleanAdminName,
        email: cleanEmail || null,
        emailVerified,
        passwordHash,
        ownFamilyId: resolvedTargetFamilyId,
        families: [resolvedTargetFamilyId],
        termsAccepted: cleanTermsAccepted,
        termsAcceptedAt: cleanTermsAccepted ? nowIso : null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      batch.set(targetFamRef.collection("members").doc(mUid), {
        uid: mUid,
        userCode: memberUserCode,
        memberId: memberUserCode,
        name: cleanAdminName,
        email: cleanEmail || null,
        relationship: "Family Member",
        role: "MEMBER",
        status: memberStatus,
        onlineStatus: memberStatus === "APPROVED" ? "AVAILABLE" : "OFFLINE",
        statusNote: memberStatus === "APPROVED" ? "Joined family space" : "Waiting for admin approval",
        initials: cleanAdminName.substring(0, 2).toUpperCase(),
        avatarColorIndex: cleanAdminName.split("").reduce((acc, ch) => acc + ch.charCodeAt(0), 0) % 6,
        lastSeen: nowIso,
        createdAt: nowIso,
      });
      await batch.commit();

      if (memberStatus === "PENDING" && targetFamData.adminUid) {
        const adminDoc = await targetFamRef.collection("members").doc(targetFamData.adminUid).get();
        if (adminDoc.exists) {
          const aData = adminDoc.data();
          const tSet = new Set();
          if (aData.fcmToken) tSet.add(aData.fcmToken);
          if (Array.isArray(aData.fcmTokens)) {
            aData.fcmTokens.forEach((t) => {
              if (typeof t === "string" && t.trim()) tSet.add(t.trim());
            });
          }
          const tokens = Array.from(tSet);
          if (tokens.length > 0) {
            await admin
              .messaging()
              .sendEachForMulticast({
                tokens,
                android: { priority: "high", ttl: 30000 },
                data: {
                  type: "join_request",
                  familyId: rawTargetFamilyId,
                  requesterId: mUid,
                  requesterName: cleanAdminName,
                  title: "New Join Request",
                  body: `${cleanAdminName} wants to join ${targetFamData.familyName || rawTargetFamilyId}`,
                },
              })
              .catch(() => {});
          }
        }
      }

      const memberToken = memberStatus === "APPROVED" ? signToken(mUid, resolvedTargetFamilyId, "MEMBER") : null;
      return res.status(201).json({
        success: true,
        userId: memberUserCode,
        authUid: mUid,
        familyId: resolvedTargetFamilyId,
        familyJoinId: targetFamData.joinId || resolvedTargetFamilyId,
        familyName: targetFamData.familyName || "Family Space",
        adminName: targetFamData.adminName || "Admin",
        memberUnit: famUnit,
        role: "MEMBER",
        status: memberStatus,
        token: memberToken,
        expiresIn: process.env.JWT_EXPIRY || "365d",
      });
    }

    // Generate collision-resistant unique User ID, named Family ID (e.g. HASAN-4821), and Join ID (FAM-XXXXXX)
    let userCode = generateCode("USR", 6);
    let cleanFamilyId = familyId?.trim()
      ? familyId.trim().toUpperCase()
      : generateNamedFamilyId(cleanFamilyName);
    const cleanJoinId = generateCode("FAM", 6);

    // Reserve both IDs atomically in a Firestore transaction
    let reserved = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      const userRef = firestore.collection("users").doc(userCode);
      const famRef = firestore.collection("families").doc(cleanFamilyId);

      const ok = await firestore.runTransaction(async (tx) => {
        const [uDoc, fDoc] = await Promise.all([tx.get(userRef), tx.get(famRef)]);
        if (uDoc.exists) {
          userCode = generateCode("USR", 6);
          return false;
        }
        if (fDoc.exists) {
          if (familyId?.trim()) {
            throw Object.assign(new Error(`Family Space "${cleanFamilyId}" already exists.`), {
              statusCode: 409,
            });
          }
          cleanFamilyId = generateNamedFamilyId(cleanFamilyName);
          return false;
        }
        return true;
      });

      if (ok) {
        reserved = true;
        break;
      }
    }

    if (!reserved) {
      return res.status(503).json({
        success: false,
        error: "Could not allocate unique IDs. Please try again.",
      });
    }

    const syntheticEmail = `admin.${cleanFamilyId.toLowerCase()}@aaila.family`;

    let userRecord;
    try {
      userRecord = await auth.createUser({
        email: syntheticEmail,
        password,
        displayName: cleanAdminName,
      });
    } catch (authErr) {
      if (authErr.code === "auth/email-already-exists") {
        return res.status(409).json({
          success: false,
          error: "An account for this Family ID already exists.",
        });
      }
      throw authErr;
    }

    const uid = userRecord.uid;
    const now = new Date().toISOString();

    const userAccountData = {
      uid,
      userCode,
      name: cleanAdminName,
      email: cleanEmail || null,
      emailVerified,
      passwordHash,
      ownFamilyId: cleanFamilyId,
      families: [cleanFamilyId],
      termsAccepted: cleanTermsAccepted,
      termsAcceptedAt: cleanTermsAccepted ? now : null,
      createdAt: now,
      updatedAt: now,
    };

    const familyData = {
      familyId: cleanFamilyId,
      joinId: cleanJoinId,
      familyJoinId: cleanJoinId,
      familyName: cleanFamilyName,
      adminName: cleanAdminName,
      adminUid: uid,
      adminUserCode: userCode,
      requireAdminApproval,
      privateDirectoryOnly,
      memberUnit: parsedMemberUnit,
      createdAt: now,
      updatedAt: now,
    };

    const memberData = {
      uid,
      userCode,
      memberId: userCode,
      name: cleanAdminName,
      email: cleanEmail || null,
      relationship: "Family Admin",
      role: "ADMIN",
      status: "APPROVED",
      onlineStatus: "AVAILABLE",
      statusNote: "Family Organizer",
      initials: cleanAdminName.substring(0, 2).toUpperCase(),
      avatarColorIndex: cleanAdminName.split("").reduce((acc, ch) => acc + ch.charCodeAt(0), 0) % 6,
      lastSeen: now,
      createdAt: now,
    };

    // Write user account, family space, admin member, and default group thread atomically
    const batch = firestore.batch();
    batch.set(firestore.collection("users").doc(userCode), userAccountData);
    batch.set(firestore.collection("families").doc(cleanFamilyId), familyData);
    batch.set(
      firestore.collection("families").doc(cleanFamilyId).collection("members").doc(uid),
      memberData
    );
    batch.set(
      firestore
        .collection("families")
        .doc(cleanFamilyId)
        .collection("threads")
        .doc("thread_family_circle"),
      {
        id: "thread_family_circle",
        title: `${cleanFamilyName} Circle`,
        subtitle: "Private Family Group",
        memberId: null,
        isGroup: true,
        initials: "FC",
        lastMessagePreview: "Welcome to your private family chat!",
        updatedAt: now,
        createdAt: now,
      }
    );
    await batch.commit();

    const token = signToken(uid, cleanFamilyId, "ADMIN");

    return res.status(201).json({
      success: true,
      userId: userCode,
      authUid: uid,
      familyId: cleanFamilyId,
      familyJoinId: cleanJoinId,
      familyName: cleanFamilyName,
      adminName: cleanAdminName,
      memberUnit: parsedMemberUnit,
      role: "ADMIN",
      token,
      expiresIn: process.env.JWT_EXPIRY || "24h",
    });
  } catch (err) {
    if (err.statusCode === 409) {
      return res.status(409).json({ success: false, error: err.message });
    }
    console.error("Registration error:", err);

    const msg = err?.message || "";
    const code = err?.code;

    if (msg.includes("Missing Firebase Admin SDK")) {
      return res.status(500).json({
        success: false,
        error: "Server config error: Firebase Admin environment variables are missing in Vercel.",
      });
    }
    if (msg.includes("JWT_SECRET")) {
      return res.status(500).json({
        success: false,
        error: "Server config error: JWT_SECRET is missing in Vercel.",
      });
    }
    if (msg.includes("PEM") || msg.includes("private key") || code === "app/invalid-credential") {
      return res.status(500).json({
        success: false,
        error: "Firebase credential error: check FIREBASE_PRIVATE_KEY and FIREBASE_CLIENT_EMAIL in Vercel.",
      });
    }
    if (code === 5 || msg.includes("NOT_FOUND") || msg.includes("database")) {
      return res.status(500).json({
        success: false,
        error: "Cloud Firestore database not found. Create Firestore in Firebase Console first.",
      });
    }

    return res.status(500).json({
      success: false,
      error: `Registration failed (${code || "server_error"}): ${msg || "Internal server error."}`,
    });
  }
}
