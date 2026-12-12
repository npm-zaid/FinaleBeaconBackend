require("dotenv").config();
const dns = require("dns");
dns.setDefaultResultOrder("ipv4first");
dns.setServers(["8.8.8.8", "8.8.4.4"]);
const express = require("express");
const cors = require("cors");
const path = require("path");
const connectDB = require("./config/db");

// Connect to MongoDB
connectDB();

const app = express();

// ---------- Middleware ----------
app.use(cors());
app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(express.urlencoded({ extended: true }));

// Serve uploaded files statically
app.use("/uploads", express.static(path.join(__dirname, "uploads")));

// ---------- Routes ----------
app.use("/api", require("./routes/apiList"));
app.use("/api/enquiries", require("./routes/enquiryRoutes"));
app.use("/api/colleges", require("./routes/publicCollegeRoutes"));
app.use("/api/admin", require("./routes/adminRoutes"));
app.use("/api/admin/colleges", require("./routes/collegeRoutes"));
app.use("/api/partners", require("./routes/partnerRoutes"));
app.use("/api/internships", require("./routes/internshipRoutes"));
app.use("/api/consultations", require("./routes/consultationRoutes"));
app.use("/api/notifications", require("./routes/notificationRoutes"));
app.use("/api/referrals", require("./routes/referralRoutes"));
app.use("/api/webinars", require("./routes/webinarRoutes"));
app.use("/api/mentors",  require("./routes/mentorRoutes"));
app.use("/api/sessions", require("./routes/sessionRoutes"));

// Health-check route
app.get("/", (_req, res) => {
  res.json({
    success: true,
    message: "Student Enquiry API is running 🚀",
  });
});

// JSON Error Handler (ensures Multer / Cloudinary / runtime errors return CORS-safe JSON)
app.use((err, _req, res, _next) => {
  const status = err.code === "LIMIT_FILE_SIZE" ? 413 : err.statusCode || err.http_code || 500;
  res.status(status).json({
    success: false,
    message: err.message || "Server error",
  });
});

// ---------- Start Server ----------
const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`🚀 Server running on http://localhost:${PORT}`);
});
