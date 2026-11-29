import crypto from "node:crypto";
import admin from "firebase-admin";
import { getFirestore } from "../../lib/firebase-admin.js";
import { requireAuth } from "../../lib/auth-middleware.js";

function extractFamilyCore(name) {
  if (typeof name !== "string") return "";
  return name
    .toLowerCase()
    .replace(/\b(the|family|parivar|home|space)\b/g, " ")
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

function isMatchingFamilyName(a, b) {
  const coreA = extractFamilyCore(a);
  const coreB = extractFamilyCore(b);
  if (!coreA || !coreB) return false;
  return coreA === coreB || coreA.includes(coreB) || coreB.includes(coreA);
}

/**
 * /api/family/invites
 *
 * GET    - List active invite codes and pending join requests (Admin)
 * POST   - Generate a new secure invite code with expiry and usage limit (Admin)
 * DELETE - Revoke an invite code by ?code=... (Admin)
 */
async function invitesHandler(req, res) {
  const { uid, familyId, role } = req.user;
  const firestore = getFirestore();

  if (req.method === "GET") {
    try {
      const mode = req.query?.mode?.toString().trim().toLowerCase() || "";

      const incomingSnap = await firestore
        .collection("familyInvites")
        .where("targetUid", "==", uid)
        .where("status", "==", "PENDING")
        .get();

      const incomingInvites = incomingSnap.docs.map((doc) => {
        const d = doc.data();
        return {
          id: doc.id,
          familyId: d.familyId || "",
          familyName: d.familyName || "",
          inviterName: d.inviterName || "Family Admin",
          targetUid: d.targetUid || uid,
          targetName: d.targetName || "",
          status: d.status || "PENDING",
          createdAt: d.createdAt || null,
        };
      });

      let discoverableMembers = [];
      if (mode === "discover") {
        const callerFamilyDoc = await firestore.collection("families").doc(familyId).get();
        const callerFamilyName = callerFamilyDoc.exists ? (callerFamilyDoc.data().familyName || "") : "";

        const currentMembersSnap = await firestore
          .collection("families")
          .doc(familyId)
          .collection("members")
          .get();
        const existingUids = new Set(
          currentMembersSnap.docs
            .filter((d) => d.data().status === "APPROVED")
            .map((d) => d.id)
        );
        existingUids.add(uid);

        const candidateMap = new Map();
        const familiesSnap = await firestore.collection("families").get();
        for (const famDoc of familiesSnap.docs) {
          const famData = famDoc.data();
          const famName = famData.familyName || "";
          if (!isMatchingFamilyName(callerFamilyName, famName)) continue;

          const memSnap = await famDoc.ref.collection("members").get();
          for (const mDoc of memSnap.docs) {
            if (existingUids.has(mDoc.id)) continue;
            const mData = mDoc.data();
            if (!candidateMap.has(mDoc.id)) {
              const name = mData.name || "Family Member";
              candidateMap.set(mDoc.id, {
                uid: mDoc.id,
                name,
                familyName: famName,
                role: mData.role || "MEMBER",
                initials: mData.initials || name.substring(0, 2).toUpperCase(),
              });
            }
          }
        }
        discoverableMembers = Array.from(candidateMap.values());
      }

      const invitesSnap = await firestore
        .collection("families")
        .doc(familyId)
        .collection("invites")
        .get();

      const invites = invitesSnap.docs.map((doc) => doc.data());

      const membersSnap = await firestore
        .collection("families")
        .doc(familyId)
        .collection("members")
        .where("status", "==", "PENDING")
        .get();

      const pendingRequests = membersSnap.docs.map((doc) => {
        const d = doc.data();
        return {
          id: doc.id,
          name: d.name || "Member",
          relationship: d.relationship || "Family",
          role: d.role || "MEMBER",
          initials: d.initials || "??",
          createdAt: d.createdAt || null,
        };
      });

      return res.status(200).json({
        success: true,
        invites,
        pendingRequests,
        incomingInvites,
        discoverableMembers,
      });
    } catch (err) {
      console.error("Error fetching invites:", err);
      return res.status(500).json({ success: false, error: "Failed to load invitations." });
    }
  }

  if (req.method === "POST") {
    const action = req.body?.action?.toString().trim().toUpperCase() || "";

    if (action === "SEND_MEMBER_INVITE") {
      const targetUid = req.body?.targetUid?.toString().trim() || "";
      const targetUserCode = req.body?.targetUserCode?.toString().trim() || "";
      const targetName = req.body?.targetName?.toString().trim() || "Member";
      if (!targetUid) {
        return res.status(400).json({ success: false, error: "Target member is required." });
      }
      try {
        const existingPending = await firestore
          .collection("familyInvites")
          .where("familyId", "==", familyId)
          .where("targetUid", "==", targetUid)
          .where("status", "==", "PENDING")
          .limit(1)
          .get();
        if (!existingPending.empty) {
          return res.status(200).json({
            success: true,
            status: "PENDING",
            familyId,
            familyName: existingPending.docs[0].data().familyName || "",
          });
        }

        const famDoc = await firestore.collection("families").doc(familyId).get();
        const familyName = famDoc.exists ? (famDoc.data().familyName || "Family") : "Family";
        const inviterDoc = await firestore
          .collection("families")
          .doc(familyId)
          .collection("members")
          .doc(uid)
          .get();
        const inviterName = inviterDoc.exists ? (inviterDoc.data().name || "Family Admin") : "Family Admin";

        const inviteId = `inv_${crypto.randomBytes(6).toString("hex")}`;
        const nowIso = new Date().toISOString();
        await firestore.collection("familyInvites").doc(inviteId).set({
          id: inviteId,
          familyId,
          familyName,
          inviterUid: uid,
          inviterName,
          targetUid,
          targetUserCode,
          targetName,
          status: "PENDING",
          createdAt: nowIso,
        });

        // Best-effort FCM push notification strictly to the selected targetUid
        try {
          const tokens = new Set();
          let ownFam = null;
          if (targetUserCode) {
            const uDoc = await firestore.collection("users").doc(targetUserCode).get();
            ownFam = uDoc.exists ? uDoc.data().ownFamilyId : null;
          } else {
            const uSnap = await firestore
              .collection("users")
              .where("uid", "==", targetUid)
              .limit(1)
              .get();
            if (!uSnap.empty) {
              ownFam = uSnap.docs[0].data().ownFamilyId || null;
            }
          }
          if (ownFam) {
            const mDoc = await firestore
              .collection("families")
              .doc(ownFam)
              .collection("members")
              .doc(targetUid)
              .get();
            if (mDoc.exists) {
              const md = mDoc.data();
              if (md.fcmToken) tokens.add(md.fcmToken);
              if (Array.isArray(md.fcmTokens)) md.fcmTokens.forEach((t) => { if (t) tokens.add(t); });
            }
          }
          if (tokens.size > 0) {
            const messaging = admin.messaging();
            await Promise.all(
              Array.from(tokens).map((token) =>
                messaging
                  .send({
                    token,
                    notification: {
                      title: `Family Invite from ${inviterName}`,
                      body: `${inviterName} invited you to join ${familyName} (Join ID: ${familyId})`,
                    },
                    data: {
                      type: "FAMILY_INVITE",
                      inviteId,
                      familyId,
                      familyName,
                      inviterName,
                    },
                  })
                  .catch(() => {})
              )
            );
          }
        } catch {
          // Non-fatal FCM failure
        }

        return res.status(201).json({
          success: true,
          status: "PENDING",
          familyId,
          familyName,
        });
      } catch (err) {
        console.error("Error sending member invite:", err);
        return res.status(500).json({ success: false, error: "Failed to send member invite." });
      }
    }

    if (action === "RESPOND_INVITE") {
      const inviteId = req.body?.inviteId?.toString().trim() || "";
      const decision = req.body?.decision?.toString().trim().toUpperCase() || "";
      if (!inviteId || !["ACCEPT", "REJECT"].includes(decision)) {
        return res.status(400).json({ success: false, error: "inviteId and valid decision are required." });
      }
      try {
        const inviteRef = firestore.collection("familyInvites").doc(inviteId);
        const inviteDoc = await inviteRef.get();
        if (!inviteDoc.exists) {
          return res.status(404).json({ success: false, error: "Invite not found." });
        }
        const invite = inviteDoc.data();
        if (invite.targetUid !== uid || invite.status !== "PENDING") {
          return res.status(403).json({ success: false, error: "Invite is no longer pending." });
        }

        const nowIso = new Date().toISOString();
        if (decision === "ACCEPT") {
          const callerMemberDoc = await firestore
            .collection("families")
            .doc(familyId)
            .collection("members")
            .doc(uid)
            .get();
          const cData = callerMemberDoc.exists ? callerMemberDoc.data() : {};
          const callerName = cData.name || invite.targetName || "Family Member";
          const userCode = cData.userCode || invite.targetUserCode || uid;

          await firestore
            .collection("families")
            .doc(invite.familyId)
            .collection("members")
            .doc(uid)
            .set(
              {
                uid,
                userCode,
                memberId: userCode,
                name: callerName,
                email: cData.email || null,
                relationship: "Family Member",
                role: "MEMBER",
                status: "APPROVED",
                onlineStatus: "AVAILABLE",
                statusNote: "Accepted family invite",
                initials: callerName.substring(0, 2).toUpperCase(),
                avatarColorIndex: callerName.split("").reduce((acc, ch) => acc + ch.charCodeAt(0), 0) % 6,
                fcmToken: cData.fcmToken || null,
                fcmTokens: Array.isArray(cData.fcmTokens) ? cData.fcmTokens : [],
                lastSeen: nowIso,
                createdAt: nowIso,
              },
              { merge: true }
            );

          if (userCode.startsWith("USR-")) {
            await firestore
              .collection("users")
              .doc(userCode)
              .set(
                { families: admin.firestore.FieldValue.arrayUnion(invite.familyId) },
                { merge: true }
              )
              .catch(() => {});
          }

          await inviteRef.update({ status: "ACCEPTED", respondedAt: nowIso });
          return res.status(200).json({
            success: true,
            status: "ACCEPTED",
            familyId: invite.familyId,
            familyName: invite.familyName,
          });
        }

        await inviteRef.update({ status: "REJECTED", respondedAt: nowIso });
        return res.status(200).json({
          success: true,
          status: "REJECTED",
          familyId: invite.familyId,
          familyName: invite.familyName,
        });
      } catch (err) {
        console.error("Error responding to invite:", err);
        return res.status(500).json({ success: false, error: "Failed to respond to invite." });
      }
    }

    if (role !== "ADMIN") {
      return res.status(403).json({
        success: false,
        error: "Only the Family Admin can generate invitation codes.",
      });
    }

    const { expiresInHours = 24 } = req.body || {};
    const parsedHours = Math.min(Math.max(Number(expiresInHours) || 24, 1), 168);

    try {
      const code = crypto.randomBytes(4).toString("hex").toUpperCase();
      const now = Date.now();
      const expiresAt = new Date(now + parsedHours * 3600 * 1000).toISOString();

      const inviteData = {
        code,
        familyId,
        createdBy: uid,
        createdAt: new Date(now).toISOString(),
        expiresAt,
        maxUses: 0,
        usedCount: 0,
        active: true,
      };

      await firestore
        .collection("families")
        .doc(familyId)
        .collection("invites")
        .doc(code)
        .set(inviteData);

      const baseUrl = process.env.PUBLIC_BACKEND_URL || "https://ailacontect.vercel.app";
      const inviteLink = `${baseUrl}/join?familyId=${encodeURIComponent(familyId)}&code=${encodeURIComponent(code)}`;

      return res.status(201).json({
        success: true,
        invite: {
          ...inviteData,
          inviteLink,
        },
      });
    } catch (err) {
      console.error("Error creating invite:", err);
      return res.status(500).json({ success: false, error: "Failed to generate invite." });
    }
  }

  if (req.method === "DELETE") {
    if (role !== "ADMIN") {
      return res.status(403).json({
        success: false,
        error: "Only the Family Admin can revoke invitations.",
      });
    }

    const code = req.query?.code?.toString().trim().toUpperCase();
    if (!code) {
      return res.status(400).json({ success: false, error: "Invite code is required." });
    }

    try {
      await firestore
        .collection("families")
        .doc(familyId)
        .collection("invites")
        .doc(code)
        .delete();

      return res.status(200).json({ success: true, message: "Invitation revoked." });
    } catch (err) {
      console.error("Error revoking invite:", err);
      return res.status(500).json({ success: false, error: "Failed to revoke invitation." });
    }
  }

  res.setHeader("Allow", "GET, POST, DELETE");
  return res.status(405).json({ success: false, error: "Method not allowed." });
}

export default function handler(req, res) {
  return requireAuth(req, res, () => invitesHandler(req, res));
}
