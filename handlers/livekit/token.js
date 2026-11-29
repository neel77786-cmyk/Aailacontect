import { requireApprovedMember } from "../../lib/auth-middleware.js";
import { generateLiveKitToken } from "../../lib/livekit.js";
import { getFirebaseAdmin, getFirestore } from "../../lib/firebase-admin.js";

/**
 * POST /api/livekit/token
 *
 * Generates a LiveKit access token ONLY for verified, APPROVED members of the family.
 */
async function tokenHandler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ success: false, error: "Method not allowed." });
  }

  try {
    const { uid, familyId, name } = req.user;
    const { roomName, participantName, notifyGroup } = req.body || {};

    if (!roomName || typeof roomName !== "string" || roomName.trim().length === 0) {
      return res.status(400).json({
        success: false,
        error: "roomName is required.",
      });
    }

    const displayName =
      (typeof name === "string" && name.trim().length > 0 ? name.trim() : null) ||
      participantName?.trim() ||
      `User-${uid.substring(0, 6)}`;

    // Scope room name to the family for strict isolation
    const scopedRoomName = `${familyId}_${roomName.trim()}`;
    const participantIdentity = `${familyId}_${uid}`;

    const result = await generateLiveKitToken(
      participantIdentity,
      displayName,
      scopedRoomName
    );

    console.log(`[LIVEKIT] token family=${familyId} uid=${uid} room=${scopedRoomName}`);

    if (notifyGroup === true) {
      try {
        const firestore = getFirestore();
        const memSnap = await firestore
          .collection("families")
          .doc(familyId)
          .collection("members")
          .where("status", "==", "APPROVED")
          .get();
        const tokenSet = new Set();
        memSnap.docs.forEach((doc) => {
          if (doc.id === uid) return;
          const d = doc.data();
          if (d.fcmToken) tokenSet.add(d.fcmToken);
          if (Array.isArray(d.fcmTokens)) {
            d.fcmTokens.forEach((t) => {
              if (typeof t === "string" && t.trim().length > 0) tokenSet.add(t.trim());
            });
          }
        });
        const tokens = Array.from(tokenSet);
        if (tokens.length > 0) {
          await getFirebaseAdmin()
            .messaging()
            .sendEachForMulticast({
              tokens,
              android: { priority: "high", ttl: 30000 },
              data: {
                type: "group_call",
                familyId: String(familyId),
                roomName: String(roomName.trim()),
                callerName: String(displayName),
                title: "Family Group Video Call",
                body: `${displayName} started a Family Group Call. Open Calls tab to join!`,
              },
            })
            .catch(() => {});
        }
      } catch {
        // Non-fatal group notification
      }
    }

    return res.status(200).json({
      success: true,
      token: result.token,
      url: result.url,
      room: scopedRoomName,
    });
  } catch (err) {
    console.error("Error generating LiveKit token:", err);

    if (err.message?.includes("Missing LiveKit")) {
      return res.status(503).json({
        success: false,
        error: "LiveKit is not configured on this server.",
      });
    }

    return res.status(500).json({
      success: false,
      error: "Failed to generate LiveKit token.",
    });
  }
}

export default requireApprovedMember(tokenHandler);
