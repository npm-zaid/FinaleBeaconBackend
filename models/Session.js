const mongoose = require("mongoose");

const sessionSchema = new mongoose.Schema(
  {
    mentor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Mentor",
      required: [true, "Mentor reference is required"],
    },
    mentorName: { type: String, default: "" },
    mentorEmail: { type: String, default: "" },

    slot: {
      type: String,
      required: [true, "Slot (ISO date-time) is required"],
    },
    duration: {
      type: Number,
      enum: [15, 30],
      required: [true, "Duration (15 or 30 min) is required"],
    },
    price: {
      type: Number,
      required: true,
    },

    // Student details (optional during initial soft-lock, required before payment)
    studentName:  { type: String, default: "", trim: true },
    studentEmail: { type: String, default: "", trim: true, lowercase: true },
    studentPhone: { type: String, default: "", trim: true },

    // Soft hold lock (5-7 mins before checkout completes)
    lockToken: { type: String, default: "" },
    lockExpiresAt: { type: Date, default: null },

    // Payment tracking (UPI / Razorpay / Sandbox)
    paymentProvider: {
      type: String,
      enum: ["upi", "razorpay", "sandbox", "none"],
      default: "upi",
    },
    upiId:            { type: String, default: "" },
    utrNumber:        { type: String, default: "" },
    paymentOrderId:   { type: String, default: "" },
    paymentId:        { type: String, default: "" },
    paymentSignature: { type: String, default: "" },
    paymentStatus: {
      type: String,
      enum: ["pending", "verification_pending", "paid", "failed", "rejected", "refunded"],
      default: "pending",
    },
    paidAt: { type: Date, default: null },
    verifiedAt: { type: Date, default: null },

    // Google Meet & Calendar invite
    meetLink: {
      type: String,
      default: "",
    },
    meetSource: {
      type: String,
      enum: ["google_calendar", "mentor_default", "generated", ""],
      default: "",
    },
    calendarEventId: { type: String, default: "" },
    icsContent:      { type: String, default: "" },

    // Notification & Reminder tracking
    emailNotifications: {
      studentSent: { type: Boolean, default: false },
      mentorSent:  { type: Boolean, default: false },
      provider:    { type: String, default: "none" },
      lastError:   { type: String, default: "" },
    },
    remindersSent: {
      oneHour: { type: Boolean, default: false },
      tenMin:  { type: Boolean, default: false },
    },

    // Cancellation & Refund tracking
    cancelledAt:        { type: Date, default: null },
    cancelledBy:        { type: String, enum: ["student", "mentor", "admin", ""], default: "" },
    cancellationReason: { type: String, default: "" },
    rejectionReason:    { type: String, default: "" },
    refundStatus: {
      type: String,
      enum: ["none", "eligible_full", "processed", "not_eligible"],
      default: "none",
    },
    refundAmount: { type: Number, default: 0 },

    status: {
      type: String,
      enum: [
        "pending_payment",
        "pending_verification",
        "confirmed",
        "completed",
        "cancelled",
        "rejected",
        "expired",
        "failed",
      ],
      default: "pending_payment",
    },
  },
  { timestamps: true }
);

sessionSchema.index({ mentor: 1, slot: 1, status: 1 });
sessionSchema.index({ paymentOrderId: 1 });
sessionSchema.index({ lockExpiresAt: 1 });

module.exports = mongoose.model("Session", sessionSchema);
