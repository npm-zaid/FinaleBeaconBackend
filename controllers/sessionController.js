const crypto = require("crypto");
const Session = require("../models/Session");
const Mentor = require("../models/Mentor");
const { createMeetForSession } = require("../utils/googleMeet");
const {
  generateIcsInvite,
  buildGoogleCalendarUrl,
  sendBookingEmails,
  sendReminderEmails,
} = require("../utils/notifications");

const LOCK_MINUTES = 6;

function hasRazorpayConfig() {
  return Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
}

async function releaseExpiredLocks() {
  const now = new Date();
  await Session.updateMany(
    { status: "pending_payment", lockExpiresAt: { $lte: now } },
    { $set: { status: "expired" } }
  );
}

async function autoCompletePastSessions() {
  const now = Date.now();
  const confirmed = await Session.find({ status: "confirmed" }).select("_id slot duration");
  const pastIds = confirmed
    .filter((s) => {
      const start = new Date(s.slot).getTime();
      if (isNaN(start)) return false;
      const endWithGrace = start + Number(s.duration || 15) * 60 * 1000 + 15 * 60 * 1000;
      return now > endWithGrace;
    })
    .map((s) => s._id);

  if (pastIds.length > 0) {
    await Session.updateMany({ _id: { $in: pastIds } }, { $set: { status: "completed" } });
  }
}

async function finalizeConfirmedSession(session, paymentDetails = {}) {
  const mentor = await Mentor.findById(session.mentor);
  if (!mentor) throw new Error("Mentor not found");

  // Idempotent: if already confirmed with meetLink, optionally resend emails if requested, then return
  if (session.status === "confirmed" && session.meetLink) {
    if (paymentDetails.resendEmails) {
      const icsContent = session.icsContent || generateIcsInvite(session, mentor);
      session.icsContent = icsContent;
      session.mentorName = session.mentorName || mentor.name || "";
      session.mentorEmail = session.mentorEmail || mentor.email || "";
      session.emailNotifications = await sendBookingEmails(session, mentor, icsContent);
      await session.save();
    }
    return {
      session,
      googleCalendarUrl: buildGoogleCalendarUrl(session, mentor),
    };
  }

  // Generate Meet link (Google Calendar API -> mentor default -> fallback room)
  const meet = await createMeetForSession(session, mentor);

  session.meetLink = meet.meetLink;
  session.meetSource = meet.meetSource;
  session.calendarEventId = meet.calendarEventId;
  session.mentorName = session.mentorName || mentor.name || "";
  session.mentorEmail = session.mentorEmail || mentor.email || "";
  session.status = "confirmed";
  session.paymentStatus = "paid";
  session.paidAt = paymentDetails.paidAt || new Date();
  if (paymentDetails.paymentId) session.paymentId = paymentDetails.paymentId;
  if (paymentDetails.paymentOrderId) session.paymentOrderId = paymentDetails.paymentOrderId;
  if (paymentDetails.paymentSignature) session.paymentSignature = paymentDetails.paymentSignature;
  if (paymentDetails.paymentProvider) session.paymentProvider = paymentDetails.paymentProvider;
  if (paymentDetails.upiId) session.upiId = paymentDetails.upiId;
  if (paymentDetails.utrNumber) session.utrNumber = paymentDetails.utrNumber;
  session.lockExpiresAt = null;

  // Remove slot from mentor.slots if present
  if (Array.isArray(mentor.slots) && mentor.slots.includes(session.slot)) {
    mentor.slots = mentor.slots.filter((s) => s !== session.slot);
    await mentor.save();
  }

  // Generate .ics calendar invite & send emails
  const icsContent = generateIcsInvite(session, mentor);
  session.icsContent = icsContent;

  const emailRes = await sendBookingEmails(session, mentor, icsContent);
  session.emailNotifications = emailRes;

  await session.save();

  return {
    session,
    googleCalendarUrl: buildGoogleCalendarUrl(session, mentor),
  };
}

async function checkSlotConflict(mentorId, slot, lockToken = "") {
  await releaseExpiredLocks();
  const now = new Date();
  const conflict = await Session.findOne({
    mentor: mentorId,
    slot,
    $or: [
      { status: { $in: ["confirmed", "pending_verification"] } },
      {
        status: "pending_payment",
        lockExpiresAt: { $gt: now },
        ...(lockToken ? { lockToken: { $ne: lockToken } } : {}),
      },
    ],
  });
  return conflict;
}

// ─── GET /api/sessions/availability?mentorId=... ─────────────────────────────
exports.getAvailability = async (req, res) => {
  try {
    const { mentorId } = req.query;
    if (!mentorId) {
      return res.status(400).json({ success: false, message: "mentorId is required" });
    }
    await releaseExpiredLocks();
    const now = new Date();

    const active = await Session.find({
      mentor: mentorId,
      $or: [
        { status: { $in: ["confirmed", "pending_verification"] } },
        { status: "pending_payment", lockExpiresAt: { $gt: now } },
      ],
    }).select("slot status lockExpiresAt").lean();

    res.status(200).json({
      success: true,
      data: {
        bookedSlots: active
          .filter((s) => s.status === "confirmed" || s.status === "pending_verification")
          .map((s) => s.slot),
        lockedSlots: active
          .filter((s) => s.status === "pending_payment")
          .map((s) => ({ slot: s.slot, expiresAt: s.lockExpiresAt })),
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to check availability", error: error.message });
  }
};

// ─── POST /api/sessions/lock  (6-minute soft hold before checkout) ────────────
exports.lockSlot = async (req, res) => {
  try {
    const { mentorId, slot, duration, lockToken } = req.body;
    if (!mentorId || !slot || !duration) {
      return res.status(400).json({ success: false, message: "mentorId, slot, and duration are required" });
    }

    const mentor = await Mentor.findById(mentorId);
    if (!mentor) return res.status(404).json({ success: false, message: "Mentor not found" });

    const dur = Number(duration) === 30 ? 30 : 15;
    const price = dur === 15 ? mentor.price15 : mentor.price30;
    const expiresAt = new Date(Date.now() + LOCK_MINUTES * 60 * 1000);

    // Check if caller already owns a valid lock for this slot
    if (lockToken) {
      const existingOwn = await Session.findOne({
        mentor: mentor._id,
        slot,
        lockToken,
        status: "pending_payment",
      });
      if (existingOwn) {
        existingOwn.duration = dur;
        existingOwn.price = price;
        existingOwn.lockExpiresAt = expiresAt;
        await existingOwn.save();
        return res.status(200).json({
          success: true,
          data: {
            sessionId: existingOwn._id,
            lockToken: existingOwn.lockToken,
            lockExpiresAt: existingOwn.lockExpiresAt,
            duration: dur,
            price,
          },
        });
      }
    }

    const conflict = await checkSlotConflict(mentor._id, slot, lockToken);
    if (conflict) {
      return res.status(409).json({
        success: false,
        message: conflict.status === "confirmed"
          ? "This slot was just booked by another student."
          : "This slot is currently held by another student in checkout. Please pick another slot or try again in a few minutes.",
      });
    }

    const newLockToken = crypto.randomBytes(16).toString("hex");
    const session = await Session.create({
      mentor: mentor._id,
      mentorName: mentor.name,
      mentorEmail: mentor.email || "",
      slot,
      duration: dur,
      price,
      lockToken: newLockToken,
      lockExpiresAt: expiresAt,
      paymentProvider: hasRazorpayConfig() ? "razorpay" : "sandbox",
      status: "pending_payment",
    });

    res.status(201).json({
      success: true,
      data: {
        sessionId: session._id,
        lockToken: newLockToken,
        lockExpiresAt: expiresAt,
        duration: dur,
        price,
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to lock slot", error: error.message });
  }
};

// ─── POST /api/sessions/checkout  (attach student details & create order) ────
exports.createCheckout = async (req, res) => {
  try {
    const {
      sessionId, lockToken, mentorId, slot, duration,
      studentName, studentEmail, studentPhone,
    } = req.body;

    if (!studentName || !studentEmail) {
      return res.status(400).json({ success: false, message: "Student name and email are required" });
    }

    await releaseExpiredLocks();
    const now = new Date();

    let session = null;
    if (sessionId && lockToken) {
      session = await Session.findOne({ _id: sessionId, lockToken });
    }

    if (session && session.status === "confirmed") {
      return res.status(409).json({ success: false, message: "Session already confirmed" });
    }

    if (!session || session.status !== "pending_payment" || (session.lockExpiresAt && session.lockExpiresAt <= now)) {
      if (!mentorId || !slot || !duration) {
        return res.status(410).json({
          success: false,
          message: "Your slot hold expired. Please select a slot again.",
        });
      }
      const mentor = await Mentor.findById(mentorId);
      if (!mentor) return res.status(404).json({ success: false, message: "Mentor not found" });

      const conflict = await checkSlotConflict(mentor._id, slot, lockToken);
      if (conflict) {
        return res.status(409).json({
          success: false,
          message: "This slot is no longer available. Please pick another slot.",
        });
      }

      const dur = Number(duration) === 30 ? 30 : 15;
      const price = dur === 15 ? mentor.price15 : mentor.price30;
      const newToken = lockToken || crypto.randomBytes(16).toString("hex");

      session = await Session.create({
        mentor: mentor._id,
        mentorName: mentor.name,
        mentorEmail: mentor.email || "",
        slot,
        duration: dur,
        price,
        lockToken: newToken,
        lockExpiresAt: new Date(Date.now() + LOCK_MINUTES * 60 * 1000),
        status: "pending_payment",
      });
    } else {
      // Refresh hold by 5 mins when moving to payment
      session.lockExpiresAt = new Date(Date.now() + LOCK_MINUTES * 60 * 1000);
    }

    session.studentName = studentName.trim();
    session.studentEmail = studentEmail.trim().toLowerCase();
    session.studentPhone = (studentPhone || "").trim();

    const mentorDoc = await Mentor.findById(session.mentor);
    if (mentorDoc) {
      session.mentorName = session.mentorName || mentorDoc.name || "";
      session.mentorEmail = session.mentorEmail || mentorDoc.email || "";
    }
    const targetUpiId = (mentorDoc?.upiId || process.env.PLATFORM_UPI_ID || "").trim();

    if (targetUpiId) {
      const orderId = `UPI-${String(session._id).slice(-6).toUpperCase()}-${Date.now().toString().slice(-4)}`;
      const payeeName = mentorDoc?.name || session.mentorName || "Mentor";
      const note = `1:1 Session ${orderId}`;
      const upiLink =
        `upi://pay?pa=${encodeURIComponent(targetUpiId)}` +
        `&pn=${encodeURIComponent(payeeName)}` +
        `&am=${Number(session.price).toFixed(2)}` +
        `&cu=INR` +
        `&tn=${encodeURIComponent(note)}`;

      session.paymentProvider = "upi";
      session.upiId = targetUpiId;
      session.paymentOrderId = orderId;
      await session.save();

      return res.status(200).json({
        success: true,
        data: {
          mode: "upi",
          upiId: targetUpiId,
          upiLink,
          payeeName,
          orderId,
          amount: Math.round(Number(session.price) * 100),
          amountRupees: Number(session.price),
          currency: "INR",
          sessionId: session._id,
          lockToken: session.lockToken,
          lockExpiresAt: session.lockExpiresAt,
          session,
        },
      });
    }

    if (hasRazorpayConfig()) {
      const amountPaise = Math.round(Number(session.price) * 100);
      const auth = Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString("base64");
      const rzpRes = await fetch("https://api.razorpay.com/v1/orders", {
        method: "POST",
        headers: {
          Authorization: `Basic ${auth}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          amount: amountPaise,
          currency: "INR",
          receipt: `sess_${session._id}`,
          notes: {
            sessionId: String(session._id),
            mentorName: session.mentorName,
            studentEmail: session.studentEmail,
            slot: session.slot,
          },
        }),
      });
      const order = await rzpRes.json();
      if (!rzpRes.ok || !order.id) {
        return res.status(502).json({
          success: false,
          message: order.error?.description || "Failed to initialize Razorpay order",
        });
      }

      session.paymentProvider = "razorpay";
      session.paymentOrderId = order.id;
      await session.save();

      return res.status(200).json({
        success: true,
        data: {
          mode: "razorpay",
          keyId: process.env.RAZORPAY_KEY_ID,
          orderId: order.id,
          amount: amountPaise,
          currency: "INR",
          sessionId: session._id,
          lockToken: session.lockToken,
          lockExpiresAt: session.lockExpiresAt,
          session,
        },
      });
    }

    // Sandbox checkout mode (when Razorpay env keys aren't configured yet)
    const sandboxOrderId = `order_sandbox_${session._id}`;
    session.paymentProvider = "sandbox";
    session.paymentOrderId = sandboxOrderId;
    await session.save();

    return res.status(200).json({
      success: true,
      data: {
        mode: "sandbox",
        orderId: sandboxOrderId,
        amount: Math.round(Number(session.price) * 100),
        currency: "INR",
        sessionId: session._id,
        lockToken: session.lockToken,
        lockExpiresAt: session.lockExpiresAt,
        session,
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: "Checkout initialization failed", error: error.message });
  }
};

// ─── POST /api/sessions/verify-payment  ──────────────────────────────────────
exports.verifyPayment = async (req, res) => {
  try {
    const {
      sessionId, lockToken, utrNumber,
      razorpay_order_id, razorpay_payment_id, razorpay_signature,
      simulateFailure,
    } = req.body;

    if (!sessionId) {
      return res.status(400).json({ success: false, message: "sessionId is required" });
    }

    const session = await Session.findById(sessionId);
    if (!session) return res.status(404).json({ success: false, message: "Session not found" });

    if (session.status === "confirmed") {
      const mentor = await Mentor.findById(session.mentor);
      return res.status(200).json({
        success: true,
        data: {
          session,
          googleCalendarUrl: mentor ? buildGoogleCalendarUrl(session, mentor) : "",
        },
      });
    }

    if (simulateFailure) {
      session.status = "failed";
      session.paymentStatus = "failed";
      session.lockExpiresAt = null;
      await session.save();
      return res.status(402).json({
        success: false,
        message: "Payment failed. Slot lock has been released.",
      });
    }

    if (session.paymentProvider === "upi" || utrNumber) {
      if (!lockToken || session.lockToken !== lockToken) {
        return res.status(403).json({ success: false, message: "Invalid checkout lock token" });
      }
      if (session.status === "pending_verification") {
        return res.status(200).json({
          success: true,
          data: { session, pendingVerification: true },
        });
      }
      if (session.lockExpiresAt && session.lockExpiresAt <= new Date()) {
        session.status = "expired";
        await session.save();
        return res.status(410).json({ success: false, message: "Slot hold expired. Please pick a slot again." });
      }

      const cleanUtr = String(utrNumber || "").trim().replace(/\s+/g, "");
      if (!/^[a-zA-Z0-9_-]{6,40}$/.test(cleanUtr)) {
        return res.status(400).json({
          success: false,
          message: "Please enter a valid UPI Transaction / UTR Reference ID (at least 6 characters).",
        });
      }

      const duplicateUtr = await Session.findOne({
        _id: { $ne: session._id },
        utrNumber: cleanUtr,
        status: { $in: ["pending_verification", "confirmed", "completed"] },
      });
      if (duplicateUtr) {
        return res.status(409).json({
          success: false,
          message: "This UTR / Transaction Reference ID has already been submitted for another booking.",
        });
      }

      // Hold the slot under pending_verification until admin verifies the UPI payment
      session.status = "pending_verification";
      session.paymentStatus = "verification_pending";
      session.paymentProvider = "upi";
      session.utrNumber = cleanUtr;
      session.paymentId = cleanUtr;
      session.lockExpiresAt = null;
      await session.save();

      return res.status(200).json({
        success: true,
        data: { session, pendingVerification: true },
      });
    }

    if (hasRazorpayConfig()) {
      if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
        return res.status(400).json({ success: false, message: "Missing Razorpay payment signature fields" });
      }
      const expectedSig = crypto
        .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
        .update(`${razorpay_order_id}|${razorpay_payment_id}`)
        .digest("hex");

      if (expectedSig !== razorpay_signature) {
        session.status = "failed";
        session.paymentStatus = "failed";
        session.lockExpiresAt = null;
        await session.save();
        return res.status(400).json({ success: false, message: "Invalid payment signature. Slot released." });
      }

      const result = await finalizeConfirmedSession(session, {
        paymentId: razorpay_payment_id,
        paymentOrderId: razorpay_order_id,
        paymentSignature: razorpay_signature,
        paymentProvider: "razorpay",
      });
      return res.status(200).json({ success: true, data: result });
    }

    // Sandbox verification (only active when Razorpay keys are not set)
    if (!lockToken || session.lockToken !== lockToken) {
      return res.status(403).json({ success: false, message: "Invalid checkout lock token" });
    }
    if (session.lockExpiresAt && session.lockExpiresAt <= new Date()) {
      session.status = "expired";
      await session.save();
      return res.status(410).json({ success: false, message: "Slot hold expired. Please pick a slot again." });
    }

    const result = await finalizeConfirmedSession(session, {
      paymentId: `pay_sandbox_${Date.now()}`,
      paymentOrderId: session.paymentOrderId || `order_sandbox_${session._id}`,
      paymentProvider: "sandbox",
    });
    return res.status(200).json({ success: true, data: result });
  } catch (error) {
    res.status(500).json({ success: false, message: "Payment verification failed", error: error.message });
  }
};

// ─── POST /api/sessions/webhook  (Razorpay server-to-server webhook) ─────────
exports.handleWebhook = async (req, res) => {
  try {
    const signature = req.headers["x-razorpay-signature"];
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_KEY_SECRET;
    if (!secret) {
      return res.status(400).json({ success: false, message: "Webhook secret not configured" });
    }

    const rawBody = req.rawBody ? req.rawBody.toString("utf8") : JSON.stringify(req.body);
    const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
    if (!signature || expected !== signature) {
      return res.status(400).json({ success: false, message: "Invalid webhook signature" });
    }

    const event = req.body?.event;
    const paymentEntity = req.body?.payload?.payment?.entity;
    const orderEntity = req.body?.payload?.order?.entity;
    const orderId = paymentEntity?.order_id || orderEntity?.id;
    const sessionId = paymentEntity?.notes?.sessionId || orderEntity?.notes?.sessionId;

    const session = sessionId
      ? await Session.findById(sessionId)
      : orderId
      ? await Session.findOne({ paymentOrderId: orderId })
      : null;

    if (!session) {
      return res.status(200).json({ success: true, ignored: true });
    }

    if (event === "payment.captured" || event === "order.paid") {
      await finalizeConfirmedSession(session, {
        paymentId: paymentEntity?.id || session.paymentId,
        paymentOrderId: orderId || session.paymentOrderId,
        paymentProvider: "razorpay",
      });
    } else if (event === "payment.failed") {
      if (session.status !== "confirmed") {
        session.status = "failed";
        session.paymentStatus = "failed";
        session.lockExpiresAt = null;
        await session.save();
      }
    }

    return res.status(200).json({ success: true });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ─── POST /api/sessions/release-lock  ────────────────────────────────────────
exports.releaseLock = async (req, res) => {
  try {
    const { sessionId, lockToken } = req.body;
    if (!sessionId || !lockToken) {
      return res.status(400).json({ success: false, message: "sessionId and lockToken are required" });
    }
    const session = await Session.findOne({ _id: sessionId, lockToken, status: "pending_payment" });
    if (session) {
      session.status = "expired";
      session.lockExpiresAt = null;
      await session.save();
    }
    res.status(200).json({ success: true, message: "Lock released" });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ─── POST /api/sessions  (legacy direct booking fallback) ─────────────────────
exports.bookSession = async (req, res) => {
  try {
    const { mentorId, slot, duration, studentName, studentEmail, studentPhone } = req.body;
    if (!mentorId || !slot || !duration || !studentName || !studentEmail) {
      return res.status(400).json({
        success: false,
        message: "mentorId, slot, duration, studentName, studentEmail are required",
      });
    }

    const mentor = await Mentor.findById(mentorId);
    if (!mentor) return res.status(404).json({ success: false, message: "Mentor not found" });

    const conflict = await checkSlotConflict(mentor._id, slot);
    if (conflict) {
      return res.status(409).json({
        success: false,
        message: "Slot is already booked or currently held by another student",
      });
    }

    const dur = Number(duration) === 30 ? 30 : 15;
    const price = dur === 15 ? mentor.price15 : mentor.price30;

    const session = await Session.create({
      mentor: mentor._id,
      mentorName: mentor.name,
      mentorEmail: mentor.email || "",
      slot,
      duration: dur,
      price,
      studentName,
      studentEmail,
      studentPhone: studentPhone || "",
      paymentProvider: "none",
      status: "pending_payment",
    });

    const result = await finalizeConfirmedSession(session, { paymentProvider: "none" });
    res.status(201).json({ success: true, data: result.session, googleCalendarUrl: result.googleCalendarUrl });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to book session", error: error.message });
  }
};

// ─── GET /api/sessions  (admin: list all sessions) ───────────────────────────
exports.getSessions = async (req, res) => {
  try {
    await releaseExpiredLocks();
    await autoCompletePastSessions();

    const { mentorId, status } = req.query;
    let query = {};
    if (mentorId) query.mentor = mentorId;
    if (status && status !== "all") query.status = status;

    const sessions = await Session.find(query)
      .populate("mentor", "name email college campus photo")
      .sort({ createdAt: -1 });

    res.status(200).json({ success: true, count: sessions.length, data: sessions });
  } catch (error) {
    res.status(500).json({ success: false, message: "Server Error", error: error.message });
  }
};

// ─── GET /api/sessions/:id  ──────────────────────────────────────────────────
exports.getSessionById = async (req, res) => {
  try {
    const session = await Session.findById(req.params.id).populate("mentor", "name college photo");
    if (!session) return res.status(404).json({ success: false, message: "Session not found" });
    res.status(200).json({ success: true, data: session });
  } catch (error) {
    res.status(500).json({ success: false, message: "Server Error", error: error.message });
  }
};

// ─── GET /api/sessions/:id/ics  (download calendar invite) ───────────────────
exports.getSessionIcs = async (req, res) => {
  try {
    const session = await Session.findById(req.params.id).populate("mentor", "name email college");
    if (!session) return res.status(404).json({ success: false, message: "Session not found" });
    const ics = session.icsContent || generateIcsInvite(session, session.mentor || { name: session.mentorName });
    res.setHeader("Content-Type", "text/calendar; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="mentorship-${session._id}.ics"`);
    res.status(200).send(ics);
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ─── GET /api/sessions/status?sessionId=...&lockToken=... (student poll) ─────
exports.getSessionStatus = async (req, res) => {
  try {
    const { sessionId, lockToken } = req.query;
    if (!sessionId || !lockToken) {
      return res.status(400).json({ success: false, message: "sessionId and lockToken are required" });
    }
    const session = await Session.findOne({ _id: sessionId, lockToken }).lean();
    if (!session) return res.status(404).json({ success: false, message: "Session not found" });

    let googleCalendarUrl = "";
    if (session.status === "confirmed" || session.status === "completed") {
      const mentor = await Mentor.findById(session.mentor).lean();
      if (mentor) googleCalendarUrl = buildGoogleCalendarUrl(session, mentor);
    } else {
      // Never expose Meet link or .ics before admin verification/confirmation
      session.meetLink = "";
      session.icsContent = "";
    }

    res.status(200).json({
      success: true,
      data: { session, googleCalendarUrl },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ─── PATCH /api/sessions/:id/status  (admin: approve / reject / complete / cancel)
exports.updateStatus = async (req, res) => {
  try {
    const { status, cancellationReason, rejectionReason, cancelledBy, mentorNoShow, refundStatus, resendEmails } = req.body;
    const session = await Session.findById(req.params.id);
    if (!session) return res.status(404).json({ success: false, message: "Session not found" });

    if (status === "confirmed") {
      session.verifiedAt = session.verifiedAt || new Date();
      const result = await finalizeConfirmedSession(session, {
        paidAt: new Date(),
        paymentProvider: session.paymentProvider || "upi",
        resendEmails: Boolean(resendEmails),
      });
      return res.status(200).json({
        success: true,
        data: result.session,
        googleCalendarUrl: result.googleCalendarUrl,
        emailNotifications: result.session.emailNotifications,
      });
    }

    if (status === "rejected") {
      session.status = "rejected";
      session.paymentStatus = "rejected";
      session.rejectionReason = rejectionReason || "Payment not received / invalid UTR";
      session.lockExpiresAt = null;
      await session.save();
      return res.status(200).json({ success: true, data: session });
    }

    if (status === "cancelled") {
      const slotMs = new Date(session.slot).getTime();
      const hoursUntilSlot = isNaN(slotMs) ? 0 : (slotMs - Date.now()) / (1000 * 60 * 60);
      const isEligible = Boolean(mentorNoShow) || hoursUntilSlot >= 6;

      session.status = "cancelled";
      session.cancelledAt = new Date();
      session.cancelledBy = cancelledBy || "admin";
      session.cancellationReason = cancellationReason || (mentorNoShow ? "Mentor no-show" : "Cancelled by admin");
      session.refundStatus = refundStatus || (session.paymentStatus === "paid" ? (isEligible ? "eligible_full" : "not_eligible") : "none");
      session.refundAmount = isEligible && session.paymentStatus === "paid" ? session.price : 0;

      if (refundStatus === "processed") {
        session.paymentStatus = "refunded";
        session.refundAmount = session.price;
      }

      // Restore future slot back to mentor.slots if applicable
      if (!isNaN(slotMs) && slotMs > Date.now()) {
        const mentor = await Mentor.findById(session.mentor);
        if (mentor && Array.isArray(mentor.slots) && !mentor.slots.includes(session.slot)) {
          mentor.slots.push(session.slot);
          mentor.slots.sort();
          await mentor.save();
        }
      }
    } else {
      if (status) session.status = status;
      if (refundStatus) {
        session.refundStatus = refundStatus;
        if (refundStatus === "processed") {
          session.paymentStatus = "refunded";
          session.refundAmount = session.price;
        }
      }
    }

    await session.save();
    res.status(200).json({ success: true, data: session });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to update session", error: error.message });
  }
};

// ─── POST /api/sessions/send-reminders  (admin or cron trigger) ──────────────
exports.sendReminders = async (req, res) => {
  try {
    const { sessionId } = req.body || {};
    const now = Date.now();
    const query = sessionId ? { _id: sessionId, status: "confirmed" } : { status: "confirmed" };
    const sessions = await Session.find(query).populate("mentor", "name email college");

    const results = [];
    for (const s of sessions) {
      const start = new Date(s.slot).getTime();
      if (isNaN(start) || start < now - 5 * 60 * 1000) continue;
      const minsLeft = (start - now) / (1000 * 60);

      if (sessionId) {
        const r = await sendReminderEmails(s, s.mentor, minsLeft <= 20 ? "in 10 minutes" : "soon");
        if (minsLeft <= 20) s.remindersSent.tenMin = true;
        else s.remindersSent.oneHour = true;
        await s.save();
        results.push({ id: s._id, ...r });
        continue;
      }

      if (minsLeft <= 70 && minsLeft > 20 && !s.remindersSent?.oneHour) {
        const r = await sendReminderEmails(s, s.mentor, "in 1 hour");
        s.remindersSent.oneHour = true;
        await s.save();
        results.push({ id: s._id, window: "1h", ...r });
      } else if (minsLeft <= 20 && minsLeft >= -5 && !s.remindersSent?.tenMin) {
        const r = await sendReminderEmails(s, s.mentor, "in 10 minutes");
        s.remindersSent.tenMin = true;
        await s.save();
        results.push({ id: s._id, window: "10m", ...r });
      }
    }

    res.status(200).json({ success: true, processed: results.length, results });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to send reminders", error: error.message });
  }
};
