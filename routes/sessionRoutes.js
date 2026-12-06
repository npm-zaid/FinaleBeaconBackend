const express = require("express");
const router = express.Router();
const protectAdmin = require("../middleware/auth");
const {
  getAvailability,
  lockSlot,
  createCheckout,
  verifyPayment,
  handleWebhook,
  releaseLock,
  bookSession,
  getSessions,
  getSessionById,
  getSessionStatus,
  getSessionIcs,
  updateStatus,
  sendReminders,
} = require("../controllers/sessionController");

// Public discovery, locking, checkout, payment verification, webhook & calendar download
router.route("/availability").get(getAvailability);
router.route("/status").get(getSessionStatus);
router.route("/lock").post(lockSlot);
router.route("/checkout").post(createCheckout);
router.route("/verify-payment").post(verifyPayment);
router.route("/webhook").post(handleWebhook);
router.route("/release-lock").post(releaseLock);
router.route("/:id/ics").get(getSessionIcs);

// Backwards-compatible direct book
router.route("/").post(bookSession);

// Admin-protected session controls & reminders
router.route("/send-reminders").post(protectAdmin, sendReminders);
router.route("/").get(protectAdmin, getSessions);
router.route("/:id").get(protectAdmin, getSessionById);
router.route("/:id/status").patch(protectAdmin, updateStatus);

module.exports = router;
