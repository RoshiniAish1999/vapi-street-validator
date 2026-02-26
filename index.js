require("dotenv").config();
const express = require("express");
const axios = require("axios");
const admin = require("firebase-admin");
admin.initializeApp({
  credential: admin.credential.cert({
    type: "service_account",
    project_id: process.env.FIREBASE_PROJECT_ID,
    private_key_id: process.env.FIREBASE_PRIVATE_KEY_ID,
    private_key: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
    client_email: process.env.FIREBASE_CLIENT_EMAIL,
    client_id: process.env.FIREBASE_CLIENT_ID,
    auth_uri: "https://accounts.google.com/o/oauth2/auth",
    token_uri: "https://oauth2.googleapis.com/token"
  })
});
const db = admin.firestore();

// ── Express Init ───────────────────────────────
const app = express();
app.use(express.json());

// ── Health Check ───────────────────────────────
app.get("/", (req, res) => res.send("Vapi Street Validator running ✅"));

// ── TOOL WEBHOOK: Street Validator ────────────
app.post("/validate-street", async (req, res) => {
  const toolCallId = req.body?.message?.toolCalls?.[0]?.id;
  const args = req.body?.message?.toolCalls?.[0]?.function?.arguments || req.body;
  const { street, callId } = typeof args === "string" ? JSON.parse(args) : args;

  if (!street) {
    return res.json({
      results: [{ toolCallId, result: JSON.stringify({ valid: false, message: "No street provided" }) }]
    });
  }

  try {
    // 1. Validate with Nominatim
    const query = encodeURIComponent(`${street}, Germany`);
    const { data } = await axios.get(
      `https://nominatim.openstreetmap.org/search?q=${query}&format=json&addressdetails=1&limit=3&countrycodes=de`,
      { headers: { "User-Agent": "VapiStreetValidator/1.0 (contact@yourdomain.com)" } }
    );

    const valid = data.length > 0;
    const best = data[0];
    const addr = best?.address || {};
    const matchedStreet = addr.road || addr.pedestrian || addr.footway || null;
    const city = addr.city || addr.town || addr.village || null;

    // 2. Save to your existing Firestore
    if (callId) {
      await db.collection("calls").doc(callId).set({
        validatedStreet: matchedStreet || street,
        rawStreetInput: street,
        city: city || null,
        streetValid: valid,
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
    }

    // 3. Respond to Vapi
    return res.json({
      results: [{
        toolCallId,
        result: JSON.stringify({
          valid,
          matchedStreet: matchedStreet || null,
          city: city || null
        })
      }]
    });

  } catch (err) {
    console.error("validateStreet error:", err.message);
    return res.json({
      results: [{
        toolCallId,
        result: JSON.stringify({ valid: false, message: "Validation error" })
      }]
    });
  }
});

// ── SERVER WEBHOOK: Call Events ───────────────
app.post("/vapi-webhook", async (req, res) => {
  const event = req.body?.message?.type;
  const call = req.body?.message?.call;
  const callId = call?.id;

  if (!callId) return res.sendStatus(200);

  const ref = db.collection("calls").doc(callId);

  try {
    if (event === "call-started") {
      await ref.set({
        callId,
        status: "active",
        startedAt: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
    }

    if (event === "call-ended") {
      await ref.set({
        status: "completed",
        endedAt: admin.firestore.FieldValue.serverTimestamp(),
        summary: call?.analysis?.summary || null,
        duration: call?.endedAt && call?.startedAt
          ? (new Date(call.endedAt) - new Date(call.startedAt)) / 1000
          : null
      }, { merge: true });
    }

    if (event === "transcript") {
      const transcript = req.body?.message?.transcript;
      if (transcript) {
        await ref.set({
          transcript: admin.firestore.FieldValue.arrayUnion(transcript)
        }, { merge: true });
      }
    }

  } catch (err) {
    console.error("vapiWebhook error:", err.message);
  }

  return res.sendStatus(200);
});

// ── Start Server ───────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));